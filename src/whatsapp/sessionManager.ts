import * as baileys from "@whiskeysockets/baileys";
import {
  DisconnectReason,
  Browsers,
  type WASocket,
  type ConnectionState,
} from "@whiskeysockets/baileys";
import pino from "pino";
import QRCode from "qrcode";
import { supabase } from "../config/supabase.js";
import { useSupabaseAuthState } from "./supabaseAuth.js";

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
  status: WhatsAppSessionStatus;
  phoneNumber: string | null;
  qrCodeDataUrl: string | null;
  pairingCode: string | null;
  lastActivityAt: string | null;
  lastError: string | null;
  starting: boolean;
  connectionReady: boolean;
};

const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });

/**
 * NodeNext/ESM can expose Baileys' CommonJS-compatible default export as a
 * nested module object. Resolve the callable export explicitly instead of
 * assuming that namespace.default itself is the socket factory.
 */
type MakeWASocket = typeof import("@whiskeysockets/baileys").default;
const baileysExports = baileys as unknown as {
  makeWASocket?: unknown;
  default?: unknown;
};
const nestedDefault = baileysExports.default as
  | { default?: unknown; makeWASocket?: unknown }
  | undefined;
const makeWASocketCandidate =
  baileysExports.makeWASocket ??
  nestedDefault?.default ??
  nestedDefault?.makeWASocket ??
  baileysExports.default;
if (typeof makeWASocketCandidate !== "function") {
  throw new Error("Não foi possível resolver a função makeWASocket exportada pelo pacote Baileys.");
}
const makeWASocket = makeWASocketCandidate as MakeWASocket;

/**
 * Uma instância Baileys por empresa. A chave do Map é o UUID imutável
 * empresa_id, nunca o número de telefone nem um identificador vindo do chat.
 */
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
      try {
        await this.connect(row.company_id);
        logger.info({ companyId: row.company_id }, "Sessão WhatsApp restaurada");
      } catch (restoreError) {
        logger.error({ companyId: row.company_id, error: restoreError }, "Falha ao restaurar sessão WhatsApp");
      }
    }
  }

  async connect(empresaId: string): Promise<SessionSnapshot> {
    this.assertEmpresaId(empresaId);

    const existing = this.sessions.get(empresaId);
    if (existing && existing.status !== "desconectado" && existing.status !== "erro") {
      return this.snapshot(empresaId, existing);
    }

    const inFlight = this.startLocks.get(empresaId);
    if (inFlight) return inFlight;

    const startPromise = this.startSession(empresaId);
    this.startLocks.set(empresaId, startPromise);

    try {
      return await startPromise;
    } finally {
      this.startLocks.delete(empresaId);
    }
  }

  private async startSession(empresaId: string): Promise<SessionSnapshot> {
    const auth = await useSupabaseAuthState(supabase, empresaId);

    const socket = makeWASocket({
      auth: auth.state,
      // WhatsApp has rejected the default WEB/desktop identity in some
      // handshake flows. Use a valid Chrome browser identity for pairing.
      browser: Browsers.macOS("Chrome"),
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      logger: logger.child({ empresaId }),
      shouldIgnoreJid: (jid: string) =>
        jid === "status@broadcast" || jid.endsWith("@g.us"),
    });

    const managed: ManagedSession = {
      socket,
      status: "conectando",
      phoneNumber: null,
      qrCodeDataUrl: null,
      pairingCode: null,
      lastActivityAt: new Date().toISOString(),
      lastError: null,
      starting: true,
      connectionReady: false,
    };

    this.sessions.set(empresaId, managed);

    socket.ev.on("creds.update", () => {
      void auth.saveCreds().catch((error: unknown) => {
        managed.lastError = error instanceof Error ? error.message : "Erro ao guardar credenciais.";
        logger.error({ empresaId, err: managed.lastError }, "Falha ao persistir credenciais Baileys");
      });
    });

    socket.ev.on("connection.update", (update: Partial<ConnectionState>) => {
      managed.lastActivityAt = new Date().toISOString();

      if (update.connection === "connecting" || update.qr) {
        managed.connectionReady = true;
      }

      if (update.qr) {
        managed.status = "aguardando_qr";
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        void QRCode.toDataURL(update.qr, { errorCorrectionLevel: "M", margin: 1 })
          .then((dataUrl) => {
            if (this.sessions.get(empresaId) === managed) {
              managed.qrCodeDataUrl = dataUrl;
              void this.persistStatus(empresaId, managed).catch((error: unknown) => {
                logger.error({ empresaId, error }, "Falha ao persistir QR Code");
              });
            }
          })
          .catch((error: unknown) => {
            managed.lastError = error instanceof Error ? error.message : "Falha ao gerar QR Code.";
          });
      }

      if (update.connection === "open") {
        managed.status = "conectado";
        managed.phoneNumber = socket.user?.id?.split(":")[0] ?? null;
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        managed.lastError = null;
        managed.starting = false;
      }

      if (update.connection === "close") {
        managed.status = "desconectado";
        managed.qrCodeDataUrl = null;
        managed.pairingCode = null;
        managed.starting = false;

        const disconnectError = update.lastDisconnect?.error as
          | { message?: string; output?: { statusCode?: number; payload?: { message?: string } } }
          | undefined;
        const statusCode = disconnectError?.output?.statusCode;
        managed.lastError = [
          disconnectError?.message ?? "Ligação encerrada pelo WhatsApp.",
          statusCode ? `HTTP ${statusCode}` : null,
          disconnectError?.output?.payload?.message ?? null,
        ].filter(Boolean).join(" — ");
        logger.warn(
          { empresaId, statusCode, disconnectMessage: managed.lastError },
          "Ligação WhatsApp encerrada",
        );

        if (statusCode === DisconnectReason.loggedOut) {
          void auth.clear().catch((error: unknown) => {
            logger.error({ empresaId, error }, "Falha ao limpar sessão terminada");
          });
        }
      }

      void this.persistStatus(empresaId, managed).catch((error: unknown) => {
        logger.error({ empresaId, error }, "Falha ao atualizar estado da sessão");
      });
    });

    return this.snapshot(empresaId, managed);
  }

  private waitForConnectionReady(
    empresaId: string,
    managed: ManagedSession,
    timeoutMs: number,
  ): Promise<void> {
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
          const error = update.lastDisconnect?.error;
          reject(error instanceof Error ? error : new Error("A ligação ao WhatsApp foi encerrada antes do emparelhamento."));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("O WhatsApp não abriu o canal de ligação a tempo. Tente novamente."));
      }, timeoutMs);

      managed.socket.ev.on("connection.update", onUpdate);
      if (managed.connectionReady) {
        cleanup();
        resolve();
      }
    });
  }

  async requestPairingCode(empresaId: string, phoneNumber: string): Promise<SessionSnapshot> {
    this.assertEmpresaId(empresaId);
    const normalized = phoneNumber.replace(/\D/g, "");
    if (!/^\d{9,15}$/.test(normalized)) {
      throw new Error("Número inválido. Use indicativo internacional e apenas dígitos.");
    }
    await this.connect(empresaId);
    const managed = this.sessions.get(empresaId);
    if (!managed) throw new Error("A sessão WhatsApp não foi inicializada.");
    if (managed.status === "conectado") throw new Error("Esta empresa já tem uma sessão WhatsApp ligada.");

    // Baileys creates the socket before its WebSocket transport is ready.
    // Calling requestPairingCode immediately can fail with 428 "Connection Closed".
    // Wait until Baileys emits its connecting/QR update before sending the pairing IQ.
    await this.waitForConnectionReady(empresaId, managed, 15_000);
    const code = await managed.socket.requestPairingCode(normalized);
    managed.pairingCode = code.replace(/(.{4})/g, "$1-").replace(/-$/, "");
    managed.qrCodeDataUrl = null;
    managed.status = "aguardando_qr";
    managed.lastActivityAt = new Date().toISOString();
    await this.persistStatus(empresaId, managed);
    return this.snapshot(empresaId, managed);
  }

  async disconnect(empresaId: string, clearCredentials = false): Promise<void> {
    this.assertEmpresaId(empresaId);
    const managed = this.sessions.get(empresaId);
    if (!managed) return;

    managed.socket.end(undefined);
    this.sessions.delete(empresaId);

    if (clearCredentials) {
      const auth = await useSupabaseAuthState(supabase, empresaId);
      await auth.clear();
    }

    await supabase
      .from("whatsapp_connections")
      .upsert(
        {
          company_id: empresaId,
          status: "desconectado",
          qr_code_data: null,
          pairing_code: null,
          last_activity_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "company_id" },
      )
      .throwOnError();
  }

  getStatus(empresaId: string): SessionSnapshot {
    this.assertEmpresaId(empresaId);
    const managed = this.sessions.get(empresaId);

    if (!managed) {
      return {
        empresaId,
        status: "desconectado",
        phoneNumber: null,
        qrCodeDataUrl: null,
        pairingCode: null,
        lastActivityAt: null,
        lastError: null,
      };
    }

    return this.snapshot(empresaId, managed);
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
    await supabase
      .from("whatsapp_connections")
      .upsert(
        {
          company_id: empresaId,
          status: managed.status === "conectando" ? "aguardando_qr" : managed.status,
          phone_number: managed.phoneNumber,
          qr_code_data: managed.qrCodeDataUrl,
          pairing_code: managed.pairingCode,
          last_activity_at: managed.lastActivityAt,
          last_connected_at: managed.status === "conectado" ? managed.lastActivityAt : undefined,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "company_id" },
      )
      .throwOnError();
  }

  private assertEmpresaId(empresaId: string): void {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(empresaId)) {
      throw new Error("empresa_id inválido: é necessário um UUID.");
    }
  }
}

export const sessionManager = new SessionManager();
