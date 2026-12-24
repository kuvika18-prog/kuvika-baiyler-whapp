import * as baileys from "@whiskeysockets/baileys";
import {
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type WASocket,
  type ConnectionState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { supabase } from "../config/supabase.js";
import { useSupabaseAuthState } from "./supabaseAuth.js";
import { handleIncomingMessages } from "./messageHandler.js";
import { registerReceiptSocket, unregisterReceiptSocket } from "../queue/receiptQueue.js";
import { acquireSessionLease, renewSessionLease, releaseSessionLease } from "./sessionLease.js";

const makeWASocket = baileys.default;

export type WhatsAppSessionStatus =
  | "conectado"
  | "desconectado"
  | "aguardando_qr"
  | "conectando"
  | "erro";

export interface SessionSnapshot {
  empresaId: string;
  status: WhatsAppSessionStatus;
  phoneNumber: string | null;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  lastActivityAt: string | null;
  lastError: string | null;
}

type ManagedSession = {
  socket: WASocket;
  auth: Awaited<ReturnType<typeof useSupabaseAuthState>>;
  status: WhatsAppSessionStatus;
  phoneNumber: string | null;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  lastActivityAt: string | null;
  lastError: string | null;
  connectionReady: boolean;
  registered: boolean;
  intentionalClose: boolean;
  restarting: boolean;
  restartPromise: Promise<void> | null;
  pendingCredsSave: Promise<void>;
  fencingToken: number;
  leaseTimer: NodeJS.Timeout;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
};

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class SessionManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly startLocks = new Map<string, Promise<SessionSnapshot>>();

  async restoreSessions(): Promise<void> {
    const { data, error } = await supabase
      .from("whatsapp_auth_state")
      .select("company_id")
      .limit(500);
    if (error) throw new Error(`Falha ao localizar sessões WhatsApp persistidas: ${error.message}`);

    for (const row of data ?? []) {
      // A voluntary disconnect is persistent across worker restarts/deploys.
      const { data: connectionState, error: connectionStateError } = await supabase
        .from("whatsapp_connections")
        .select("requested_action")
        .eq("company_id", row.company_id)
        .maybeSingle();
      if (connectionStateError) throw new Error(`Falha ao consultar intenção WhatsApp de ${row.company_id}: ${connectionStateError.message}`);
      if (connectionState?.requested_action === "disconnect") {
        logger.info({ companyId: row.company_id }, "Restauro automático ignorado: desconexão manual solicitada");
        continue;
      }
      try {
        await this.connect(row.company_id, false);
        logger.info({ companyId: row.company_id }, "Sessão WhatsApp restaurada");
      } catch (restoreError) {
        const message = restoreError instanceof Error ? restoreError.message : String(restoreError);
        if (message.includes("sob gestão de outra instância")) {
          // During a rolling deploy, the previous replica may still hold its 60s lease.
          // Retry within the lease window instead of permanently abandoning restoration.
          let restored = false;
          for (let attempt = 1; attempt <= 18; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5_000));
            try {
              await this.connect(row.company_id, false);
              logger.info({ companyId: row.company_id, attempt }, "Sessão WhatsApp restaurada após aguardar lease anterior");
              restored = true;
              break;
            } catch (retryError) {
              const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
              if (!retryMessage.includes("sob gestão de outra instância")) {
                logger.error({ companyId: row.company_id, err: retryError }, "Falha ao restaurar sessão WhatsApp após retry");
                break;
              }
            }
          }
          if (!restored) {
            logger.error({ companyId: row.company_id, err: restoreError, errorMessage: message }, "Falha ao restaurar sessão WhatsApp após aguardar lease");
            await this.persistRestoreFailure(row.company_id, message);
          }
        } else {
          logger.error({ companyId: row.company_id, err: restoreError, errorMessage: message }, "Falha ao restaurar sessão WhatsApp");
          await this.persistRestoreFailure(row.company_id, message);
        }
      }
    }
  }

  private async persistRestoreFailure(empresaId: string, reason: string): Promise<void> {
    const safeReason = reason.replaceAll("\\r", " ").replaceAll("\\n", " ").slice(0, 400);
    const { error } = await supabase.from("whatsapp_connections").upsert({
      company_id: empresaId,
      status: "erro",
      qr_code_data: null,
      pairing_code: null,
      last_error: safeReason || "Falha ao restaurar a sessão WhatsApp.",
      last_activity_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }, { onConflict: "company_id" });
    if (error) {
      logger.error({ empresaId, error }, "Falha ao guardar diagnóstico da restauração WhatsApp");
    }
  }

  async connect(empresaId: string, explicitRequest = true, requestedAction: "connect_qr" | "connect_pairing_code" | "reconnect" = "connect_qr"): Promise<SessionSnapshot> {
    this.assertEmpresaId(empresaId);

    if (explicitRequest) {
      await supabase.from("whatsapp_connections").upsert({
        company_id: empresaId,
        requested_action: requestedAction,
        action_requested_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: "company_id" }).throwOnError();
    } else {
      const { data: intent, error: intentError } = await supabase.from("whatsapp_connections")
        .select("requested_action")
        .eq("company_id", empresaId)
        .maybeSingle();
      if (intentError) throw new Error(`Falha ao consultar intenção WhatsApp: ${intentError.message}`);
      if (intent?.requested_action === "disconnect") return this.getStatus(empresaId);
    }

    const existing = this.sessions.get(empresaId);
    if (existing && !existing.intentionalClose &&
        existing.status !== "desconectado" && existing.status !== "erro") {
      return this.snapshot(empresaId, existing);
    }

    const inFlight = this.startLocks.get(empresaId);
    if (inFlight) return inFlight;

    const startPromise = this.startSession(empresaId, !explicitRequest);
    this.startLocks.set(empresaId, startPromise);
    try {
      return await startPromise;
    } finally {
      if (this.startLocks.get(empresaId) === startPromise) this.startLocks.delete(empresaId);
    }
  }

  private async startSession(empresaId: string, preserveIntent = false): Promise<SessionSnapshot> {
    // Explicit intent is recorded by connect(); automatic recovery preserves it.

    // Nunca deixar dois sockets vivos para a mesma empresa.
    const previous = this.sessions.get(empresaId);
    if (previous) {
      unregisterReceiptSocket(empresaId, previous.socket);
      clearInterval(previous.leaseTimer);
      if (previous.reconnectTimer) clearTimeout(previous.reconnectTimer);
      previous.intentionalClose = true;
      this.sessions.delete(empresaId);
      try { previous.socket.end(undefined); } catch (error) {
        logger.warn({ empresaId, error }, "Erro ao fechar socket WhatsApp anterior");
      }
      await previous.pendingCredsSave.catch(() => undefined);
    }

    const fencingToken = await acquireSessionLease(empresaId);
    if (preserveIntent) {
      const { data: intent, error: intentError } = await supabase.from("whatsapp_connections")
        .select("requested_action")
        .eq("company_id", empresaId)
        .maybeSingle();
      if (intentError) {
        await releaseSessionLease(empresaId, fencingToken);
        throw new Error(`Falha ao confirmar intenção WhatsApp: ${intentError.message}`);
      }
      if (intent?.requested_action === "disconnect") {
        await releaseSessionLease(empresaId, fencingToken);
        return this.getStatus(empresaId);
      }
    }
    const auth = await useSupabaseAuthState(supabase, empresaId);
    let version: [number, number, number];
    try {
      // Na versão 7.2.x, o endpoint usado por fetchLatestBaileysVersion pode
      // devolver uma revisão desatualizada. Preferir a revisão publicada pelo
      // próprio WhatsApp Web e manter o helper Baileys como fallback.
      ({ version } = await fetchLatestWaWebVersion());
    } catch (versionError) {
      logger.warn({ empresaId, versionError }, "Falha ao obter revisão WhatsApp Web; a usar fallback Baileys");
      ({ version } = await fetchLatestBaileysVersion());
    }
    logger.info({ empresaId, waVersion: version.join(".") }, "Versão WhatsApp Web selecionada");

    const socket = makeWASocket({
      version,
      auth: auth.state,
      browser: Browsers.ubuntu("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      logger: logger.child({ empresaId }),
      shouldIgnoreJid: (jid: string) => jid === "status@broadcast" || jid.endsWith("@g.us"),
    });

    const managed: ManagedSession = {
      socket,
      auth,
      status: "conectando",
      phoneNumber: null,
      qrCodeDataUrl: null,
      pairingCode: null,
      lastActivityAt: new Date().toISOString(),
      lastError: null,
      connectionReady: false,
      registered: auth.state.creds.registered === true,
      intentionalClose: false,
      restarting: false,
      restartPromise: null,
      pendingCredsSave: Promise.resolve(),
      fencingToken,
      reconnectTimer: null,
      reconnectAttempts: 0,
      leaseTimer: setInterval(() => {
        void renewSessionLease(empresaId, fencingToken).then((owned) => {
          if (owned || this.sessions.get(empresaId) !== managed) return;
          unregisterReceiptSocket(empresaId, managed.socket);
          clearInterval(managed.leaseTimer);
          managed.intentionalClose = true;
          this.sessions.delete(empresaId);
          try { managed.socket.end(undefined); } catch { /* ownership already lost */ }
          logger.error({ empresaId, fencingToken }, "Ownership distribuído da sessão foi perdido; socket encerrado");
        }).catch((error: unknown) => {
          // Fail closed: without confirmation of the lease, this process must not keep the socket.
          if (this.sessions.get(empresaId) === managed) {
            unregisterReceiptSocket(empresaId, managed.socket);
            clearInterval(managed.leaseTimer);
            managed.intentionalClose = true;
            this.sessions.delete(empresaId);
            try { managed.socket.end(undefined); } catch { /* socket already closed */ }
          }
          logger.error({ empresaId, fencingToken, error }, "Ownership não pôde ser confirmado; socket encerrado por segurança");
        });
      }, 20_000),
    };
    managed.leaseTimer.unref?.();
    this.sessions.set(empresaId, managed);

    socket.ev.on("creds.update", () => {
      const save = auth.saveCreds();
      managed.pendingCredsSave = save;
      void save.catch((error: unknown) => {
        managed.lastError = error instanceof Error ? error.message : "Erro ao guardar credenciais.";
        logger.error({ empresaId, err: managed.lastError }, "Falha ao persistir credenciais Baileys");
      });
    });

    socket.ev.on("messages.upsert", ({ messages, type }) => {
      // Eventos de sockets antigos não podem contaminar a sessão actual.
      if (this.sessions.get(empresaId) !== managed || managed.intentionalClose) return;
      managed.lastActivityAt = new Date().toISOString();
      void handleIncomingMessages(empresaId, socket, messages, type).catch((error: unknown) => {
        logger.error({ empresaId, error }, "Falha ao tratar mensagens WhatsApp recebidas");
      });
    });

    socket.ev.on("connection.update", (update: Partial<ConnectionState>) => {
      // Ignorar eventos atrasados de sockets substituídos ou fechados intencionalmente.
      if (this.sessions.get(empresaId) !== managed || managed.intentionalClose) return;
      managed.lastActivityAt = new Date().toISOString();

      if (update.connection === "connecting" || update.qr) managed.connectionReady = true;

      if (update.qr) {
        managed.status = "aguardando_qr";
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        void QRCode.toDataURL(update.qr, { errorCorrectionLevel: "M", margin: 1 })
          .then(async (dataUrl) => {
            if (this.sessions.get(empresaId) !== managed) return;
            managed.qrCodeDataUrl = dataUrl;
            await this.persistStatus(empresaId, managed);
          })
          .catch((error: unknown) => {
            managed.lastError = error instanceof Error ? error.message : "Falha ao gerar QR Code.";
            logger.error({ empresaId, error }, "Falha ao gerar/persistir QR Code");
          });
      }

      if (update.connection === "open") {
        registerReceiptSocket(empresaId, socket);
        managed.status = "conectado";
        managed.phoneNumber = socket.user?.id?.split(":")[0] ?? null;
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        managed.lastError = null;
        managed.reconnectAttempts = 0;
        if (managed.reconnectTimer) clearTimeout(managed.reconnectTimer);
        managed.reconnectTimer = null;
        managed.registered = true;
        void auth.saveCreds().then(() => this.persistStatus(empresaId, managed)).catch((error: unknown) => {
          logger.error({ empresaId, error }, "Falha ao finalizar persistência da sessão conectada");
        });
        return;
      }

      if (update.connection === "close") {
        unregisterReceiptSocket(empresaId, socket);
        const disconnectError = update.lastDisconnect?.error as
          | { message?: string; output?: { statusCode?: number; payload?: { message?: string } } }
          | undefined;
        const statusCode = disconnectError?.output?.statusCode;
        const reason = [
          disconnectError?.message ?? "Ligação encerrada pelo WhatsApp.",
          statusCode ? `HTTP ${statusCode}` : null,
          disconnectError?.output?.payload?.message ?? null,
        ].filter(Boolean).join(" — ");

        // 515 é um pedido do WhatsApp para recriar o socket, não logout.
        // Preservar credenciais e reconectar imediatamente com o estado já gravado.
        if (statusCode === DisconnectReason.restartRequired) {
          if (!managed.restarting) {
            managed.restarting = true;
            managed.lastError = null;
            managed.status = "conectando";
            managed.qrCodeDataUrl = null;
            managed.pairingCode = null;
            managed.restartPromise = this.restartAfter515(empresaId, managed);
            void managed.restartPromise.catch((error: unknown) => {
              logger.error({ empresaId, error }, "Falha na reconexão automática após HTTP 515");
              if (this.sessions.get(empresaId) === managed) {
                managed.status = "erro";
                managed.lastError = error instanceof Error ? error.message : "Falha ao reiniciar sessão WhatsApp.";
                void this.persistStatus(empresaId, managed).catch(() => undefined);
              }
            });
          }
          return;
        }

        managed.status = "desconectado";
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        managed.lastError = reason;
        logger.warn({ empresaId, statusCode, disconnectMessage: reason }, "Ligação WhatsApp encerrada");

        // Só remover credenciais quando o WhatsApp rejeitar a autenticação.
        if (statusCode === DisconnectReason.loggedOut || statusCode === 403) {
          void managed.pendingCredsSave
            .catch(() => undefined)
            .then(() => auth.clear())
            .catch((error: unknown) => logger.error({ empresaId, error }, "Falha ao limpar credenciais rejeitadas"));
        }
        void this.persistStatus(empresaId, managed).catch((error: unknown) => {
          logger.error({ empresaId, error }, "Falha ao persistir encerramento da sessão");
        });

        // A perda transitória de rede/servidor não deve exigir novo QR.
        // Só logout/revogação explícita (loggedOut/403) limpa credenciais e
        // deixa a sessão à espera de novo emparelhamento.
        if (statusCode !== DisconnectReason.loggedOut && statusCode !== 403) {
          this.scheduleReconnect(empresaId, managed);
        }
        return;
      }

      void this.persistStatus(empresaId, managed).catch((error: unknown) => {
        logger.error({ empresaId, error }, "Falha ao atualizar estado da sessão");
      });
    });

    return this.snapshot(empresaId, managed);
  }

  private async restartAfter515(empresaId: string, managed: ManagedSession): Promise<void> {
    // O EventEmitter do Baileys não aguarda listeners async: esperar explicitamente
    // a gravação em curso e forçar uma última gravação antes de recarregar do Supabase.
    await managed.pendingCredsSave.catch((error: unknown) => {
      logger.warn({ empresaId, error }, "Uma gravação de credenciais falhou antes do 515; será tentada novamente");
    });
    await managed.auth.saveCreds();

    if (this.sessions.get(empresaId) !== managed) return;
    unregisterReceiptSocket(empresaId, managed.socket);
    clearInterval(managed.leaseTimer);
    managed.intentionalClose = true;
    this.sessions.delete(empresaId);
    try { managed.socket.end(undefined); } catch { /* socket já encerrado pelo 515 */ }

    const inFlight = this.startLocks.get(empresaId);
    if (inFlight) await inFlight.catch(() => undefined);
    const restart = this.startSession(empresaId, true);
    this.startLocks.set(empresaId, restart);
    try {
      await restart;
    } finally {
      if (this.startLocks.get(empresaId) === restart) this.startLocks.delete(empresaId);
    }
  }

  private scheduleReconnect(empresaId: string, managed: ManagedSession): void {
    if (managed.intentionalClose || this.sessions.get(empresaId) !== managed) return;
    if (managed.reconnectTimer) clearTimeout(managed.reconnectTimer);
    managed.reconnectAttempts += 1;
    const delayMs = Math.min(60_000, 2_000 * 2 ** Math.min(managed.reconnectAttempts - 1, 5));
    // Keep the session marked disconnected so connect() starts a fresh socket.
    managed.status = "desconectado";
    managed.reconnectTimer = setTimeout(() => {
      managed.reconnectTimer = null;
      if (managed.intentionalClose || this.sessions.get(empresaId) !== managed) return;
      void this.connect(empresaId, false).then(() => {
        logger.info({ empresaId, attempt: managed.reconnectAttempts }, "Reconexão WhatsApp automática iniciada");
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.error({ empresaId, attempt: managed.reconnectAttempts, error: message }, "Reconexão WhatsApp automática falhou");
        if (this.sessions.get(empresaId) === managed && !managed.intentionalClose) {
          managed.status = "erro";
          managed.lastError = message.slice(0, 400);
          void this.persistStatus(empresaId, managed).catch(() => undefined);
          this.scheduleReconnect(empresaId, managed);
        }
      });
    }, delayMs);
    managed.reconnectTimer.unref?.();
    logger.warn({ empresaId, attempt: managed.reconnectAttempts, retryInMs: delayMs }, "Sessão WhatsApp será reconectada automaticamente");
  }

  private waitForConnectionReady(managed: ManagedSession, timeoutMs: number): Promise<void> {
    if (managed.connectionReady) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        managed.socket.ev.off("connection.update", onUpdate);
      };
      const onUpdate = (update: Partial<ConnectionState>) => {
        if (update.connection === "connecting" || update.qr) {
          managed.connectionReady = true;
          cleanup();
          resolve();
        } else if (update.connection === "close") {
          cleanup();
          reject(update.lastDisconnect?.error instanceof Error
            ? update.lastDisconnect.error
            : new Error("A ligação ao WhatsApp foi encerrada antes do emparelhamento."));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("O WhatsApp não abriu o canal de ligação a tempo. Tente novamente."));
      }, timeoutMs);
      managed.socket.ev.on("connection.update", onUpdate);
      if (managed.connectionReady) { cleanup(); resolve(); }
    });
  }

  async requestPairingCode(empresaId: string, phoneNumber: string): Promise<SessionSnapshot> {
    this.assertEmpresaId(empresaId);
    const normalized = phoneNumber.replace(/\D/g, "");
    if (!/^\d{9,15}$/.test(normalized)) {
      throw new Error("Número inválido. Use indicativo internacional e apenas dígitos.");
    }

    await this.connect(empresaId, true, "connect_pairing_code");
    let managed = this.sessions.get(empresaId);
    if (!managed) throw new Error("A sessão WhatsApp não foi inicializada.");
    if (managed.restarting && managed.restartPromise) {
      await managed.restartPromise;
      managed = this.sessions.get(empresaId);
      if (!managed) throw new Error("A sessão foi reiniciada. Tente solicitar o código novamente.");
    }
    if (managed.registered || managed.auth.state.creds.registered) {
      throw new Error("Esta sessão já está registada. Desligue-a antes de pedir um novo código.");
    }
    if (managed.status === "conectado") throw new Error("Esta empresa já tem uma sessão WhatsApp ligada.");

    await this.waitForConnectionReady(managed, 15_000);
    await delay(1_800);
    // Confirmar que o socket não foi trocado durante a espera.
    if (this.sessions.get(empresaId) !== managed) {
      managed = this.sessions.get(empresaId);
      if (!managed) throw new Error("A sessão foi reiniciada. Tente solicitar o código novamente.");
      if (managed.registered || managed.auth.state.creds.registered) {
        throw new Error("Esta sessão já está registada.");
      }
      await this.waitForConnectionReady(managed, 15_000);
    }

    const rawCode = await managed.socket.requestPairingCode(normalized);
    const compactCode = rawCode.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    if (compactCode.length !== 8) throw new Error("O WhatsApp devolveu um código de emparelhamento inválido.");
    managed.pairingCode = `${compactCode.slice(0, 4)}-${compactCode.slice(4)}`;
    managed.qrCodeDataUrl = null;
    managed.status = "aguardando_qr";
    managed.lastActivityAt = new Date().toISOString();
    await this.persistStatus(empresaId, managed);
    return this.snapshot(empresaId, managed);
  }

  async sendTextMessage(empresaId: string, phoneNumber: string, message: string): Promise<void> {
    this.assertEmpresaId(empresaId);
    const normalizedPhone = phoneNumber.replace(/\D/g, "");
    if (!/^\d{9,15}$/.test(normalizedPhone)) {
      throw new Error("Número destinatário inválido. Use indicativo internacional e apenas dígitos.");
    }
    const text = message.trim();
    if (!text || text.length > 1500) {
      throw new Error("A mensagem deve conter entre 1 e 1500 caracteres.");
    }
    const managed = this.sessions.get(empresaId);
    if (!managed || managed.status !== "conectado") {
      throw new Error("O WhatsApp desta empresa não está conectado.");
    }
    await managed.socket.sendMessage(`${normalizedPhone}@s.whatsapp.net`, { text });
    managed.lastActivityAt = new Date().toISOString();
  }

  async disconnect(empresaId: string, clearCredentials = false): Promise<void> {
    this.assertEmpresaId(empresaId);
    const managed = this.sessions.get(empresaId);
    const fencingToken = managed?.fencingToken ?? await acquireSessionLease(empresaId);
    try {
      if (managed) {
        unregisterReceiptSocket(empresaId, managed.socket);
        clearInterval(managed.leaseTimer);
        if (managed.reconnectTimer) clearTimeout(managed.reconnectTimer);
        managed.intentionalClose = true;
        this.sessions.delete(empresaId);
        try { managed.socket.end(undefined); } catch { /* já encerrado */ }
        await managed.pendingCredsSave.catch((error: unknown) => {
          logger.warn({ empresaId, error }, "Falha numa gravação pendente durante desligamento manual");
        });
        if (clearCredentials) await managed.auth.clear();
      } else if (clearCredentials) {
        const auth = await useSupabaseAuthState(supabase, empresaId);
        await auth.clear();
      }

      await supabase.from("whatsapp_connections").upsert({
        company_id: empresaId,
        requested_action: "disconnect",
        action_requested_at: new Date().toISOString(),
        status: "desconectado",
        qr_code_data: null,
        pairing_code: null,
        last_error: null,
        last_activity_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }, { onConflict: "company_id" }).throwOnError();
    } finally {
      await releaseSessionLease(empresaId, fencingToken);
    }
  }

  async shutdown(): Promise<void> {
    // Um deploy/restart não é uma desconexão pedida pelo proprietário.
    // Guardar as credenciais, libertar o lease e deixar a sessão pronta para
    // restoreSessions() no processo seguinte.
    const entries = [...this.sessions.entries()];
    await Promise.allSettled(entries.map(async ([companyId, managed]) => {
      unregisterReceiptSocket(companyId, managed.socket);
      clearInterval(managed.leaseTimer);
      if (managed.reconnectTimer) clearTimeout(managed.reconnectTimer);
      managed.intentionalClose = true;
      this.sessions.delete(companyId);
      try {
        await managed.pendingCredsSave.catch((error: unknown) => {
          logger.warn({ companyId, error }, "Falha numa gravação pendente antes do reinício");
        });
        await managed.auth.saveCreds().catch((error: unknown) => {
          logger.warn({ companyId, error }, "Falha ao guardar credenciais antes do reinício");
        });
        await supabase.from("whatsapp_connections").upsert({
          company_id: companyId,
          status: "conectando",
          qr_code_data: null,
          pairing_code: null,
          last_error: "Motor em reinício; a sessão será restaurada automaticamente.",
          last_activity_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }, { onConflict: "company_id" }).throwOnError();
      } finally {
        try { managed.socket.end(undefined); } catch { /* socket já encerrado */ }
        await releaseSessionLease(companyId, managed.fencingToken);
      }
    }));
  }

  async getStatus(empresaId: string): Promise<SessionSnapshot> {
    this.assertEmpresaId(empresaId);
    const managed = this.sessions.get(empresaId);
    if (managed) return this.snapshot(empresaId, managed);

    // Another Railway replica may own this tenant's socket. Read the shared status row.
    const { data, error } = await supabase.from("whatsapp_connections")
      .select("status, phone_number, qr_code_data, pairing_code, last_activity_at, last_error")
      .eq("company_id", empresaId)
      .maybeSingle();
    if (error) throw new Error(`Falha ao consultar estado partilhado da sessão: ${error.message}`);
    const status = data?.status;
    const allowed: WhatsAppSessionStatus[] = ["conectado", "desconectado", "aguardando_qr", "conectando", "erro"];
    return {
      empresaId,
      status: allowed.includes(status as WhatsAppSessionStatus) ? status as WhatsAppSessionStatus : "desconectado",
      phoneNumber: data?.phone_number ?? null,
      qrCodeDataUrl: data?.qr_code_data ?? null,
      pairingCode: data?.pairing_code ?? null,
      lastActivityAt: data?.last_activity_at ?? null,
      lastError: data?.last_error ?? null,
    };
  }

  private snapshot(empresaId: string, managed: ManagedSession): SessionSnapshot {
    return {
      empresaId,
      status: managed.status === "conectando" ? "aguardando_qr" : managed.status,
      phoneNumber: managed.phoneNumber,
      qrCodeDataUrl: managed.qrCodeDataUrl,
      pairingCode: managed.pairingCode,
      lastActivityAt: managed.lastActivityAt,
      lastError: managed.lastError,
    };
  }

  private async persistStatus(empresaId: string, managed: ManagedSession): Promise<void> {
    if (this.sessions.get(empresaId) !== managed) return;
    const stillOwner = await renewSessionLease(empresaId, managed.fencingToken);
    if (!stillOwner) return;
    await supabase.from("whatsapp_connections").upsert({
      company_id: empresaId,
      status: managed.status === "conectando" ? "aguardando_qr" : managed.status,
      phone_number: managed.phoneNumber,
      qr_code_data: managed.qrCodeDataUrl,
      pairing_code: managed.pairingCode,
      last_activity_at: managed.lastActivityAt,
      last_connected_at: managed.status === "conectado" ? managed.lastActivityAt : undefined,
      last_error: managed.lastError,
      updated_at: new Date().toISOString(),
    }, { onConflict: "company_id" }).throwOnError();
  }

  private assertEmpresaId(empresaId: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(empresaId)) {
      throw new Error("empresa_id inválido: é necessário um UUID.");
    }
  }
}

export const sessionManager = new SessionManager();
