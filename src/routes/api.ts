import { Router, type Request, type Response, type NextFunction } from "express";
import pino from "pino";
import { supabase } from "../config/supabase.js";
import { sessionManager } from "../whatsapp/sessionManager.js";

const router = Router();
const logger = pino({ level: process.env.LOG_LEVEL ?? "info" });
type AuthenticatedRequest = Request & { authUserId?: string };

function errorDetails(error: unknown) {
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; code?: unknown; details?: unknown; hint?: unknown };
    return {
      message: typeof value.message === "string" ? value.message : "Erro desconhecido",
      code: typeof value.code === "string" ? value.code : undefined,
      details: typeof value.details === "string" ? value.details : undefined,
      hint: typeof value.hint === "string" ? value.hint : undefined,
    };
  }
  return { message: error instanceof Error ? error.message : "Erro desconhecido" };
}

async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const header = req.header("authorization");
    const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return res.status(401).json({ error: "Autenticação necessária." });

    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) {
      logger.warn({ error: error ? errorDetails(error) : undefined }, "Token recusado no motor WhatsApp");
      return res.status(401).json({ error: "Sessão inválida ou expirada. Entre novamente." });
    }

    req.authUserId = data.user.id;
    return next();
  } catch (error) {
    logger.error({ error: errorDetails(error) }, "Falha ao validar autenticação no motor WhatsApp");
    return res.status(503).json({ error: "Não foi possível validar a sessão de autenticação. Tente novamente." });
  }
}

async function authorizeCompany(userId: string, companyId: string): Promise<{ role: string } | null> {
  // A propriedade registada em companies é uma relação directa e verificável.
  // Verificá-la primeiro evita bloquear o proprietário quando falta o espelho
  // de associação em company_members ou existe um vínculo secundário.
  const { data: ownedCompany, error: ownerError } = await supabase
    .from("companies")
    .select("id")
    .eq("id", companyId)
    .eq("owner_user_id", userId)
    .maybeSingle();

  if (ownerError) {
    logger.error(
      { error: errorDetails(ownerError), userId, companyId },
      "Falha ao validar propriedade da empresa",
    );
    throw new Error("Não foi possível validar a propriedade da empresa no Supabase.");
  }
  if (ownedCompany) return { role: "owner" };

  const { data, error } = await supabase
    .from("company_members")
    .select("company_id, role")
    .eq("user_id", userId)
    .eq("company_id", companyId)
    .eq("link_status", "ativo")
    .limit(1)
    .maybeSingle();

  if (error) {
    logger.error(
      { error: errorDetails(error), userId, companyId },
      "Falha ao validar associação do utilizador à empresa",
    );
    throw new Error("Não foi possível validar o acesso à empresa no Supabase.");
  }
  if (data) return { role: String(data.role ?? "") };

  // The new accountant_clients ledger is the canonical relationship for
  // transferred accountants. Keep company_members as a compatibility path
  // for older tenants while denying revoked links immediately.
  const { data: accountantLink, error: accountantLinkError } = await supabase
    .from("accountant_clients")
    .select("accountant_user_id, status")
    .eq("accountant_user_id", userId)
    .eq("company_id", companyId)
    .eq("status", "active")
    .maybeSingle();
  if (accountantLinkError) {
    logger.error(
      { error: errorDetails(accountantLinkError), userId, companyId },
      "Falha ao consultar vínculo contabilístico",
    );
    throw new Error("Não foi possível consultar o vínculo do contabilista no Supabase.");
  }
  if (!accountantLink) return null;

  // Read the profile separately instead of relying on PostgREST's embedded
  // relationship cache. This avoids PGRST200/schema-cache failures while
  // preserving the active-profile check and the accountant/company boundary.
  const { data: accountantProfile, error: accountantProfileError } = await supabase
    .from("profiles")
    .select("is_active")
    .eq("id", accountantLink.accountant_user_id)
    .maybeSingle();
  if (accountantProfileError) {
    logger.error(
      { error: errorDetails(accountantProfileError), userId, companyId },
      "Falha ao validar estado do perfil contabilístico",
    );
    throw new Error("Não foi possível validar o estado do contabilista no Supabase.");
  }
  return accountantProfile?.is_active === true ? { role: "accountant" } : null;
}

async function requireWhatsAppManager(userId: string, companyId: string): Promise<boolean> {
  // WhatsApp administration is a company-management permission, not an
  // accountant-client relationship. Never query accountant_clients here.
  const { data: ownedCompany, error: ownerError } = await supabase
    .from("companies")
    .select("id")
    .eq("id", companyId)
    .eq("owner_user_id", userId)
    .maybeSingle();
  if (ownerError) {
    logger.error({ error: errorDetails(ownerError), userId, companyId }, "Falha ao validar proprietário para gestão WhatsApp");
    throw new Error("Não foi possível validar o acesso de gestão WhatsApp.");
  }
  if (ownedCompany) return true;

  const { data: membership, error: membershipError } = await supabase
    .from("company_members")
    .select("role")
    .eq("user_id", userId)
    .eq("company_id", companyId)
    .eq("link_status", "ativo")
    .in("role", ["owner", "manager"])
    .limit(1)
    .maybeSingle();
  if (membershipError) {
    logger.error({ error: errorDetails(membershipError), userId, companyId }, "Falha ao validar membro gestor para WhatsApp");
    throw new Error("Não foi possível validar o acesso de gestão WhatsApp.");
  }
  return Boolean(membership);
}


function internalTokenMatches(candidate: string, expected: string): boolean {
  if (!candidate || candidate.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < candidate.length; index += 1) {
    difference |= candidate.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

// Private server-to-server endpoint used by the verified Kursinha webhook.
// It is intentionally registered before the user JWT middleware.
router.post("/internal/whatsapp/send", async (req: Request, res: Response) => {
  const expectedToken = process.env.KUVIKA_INTERNAL_API_TOKEN ?? "";
  const suppliedToken = req.header("x-kuvika-internal-token") ?? "";
  if (!expectedToken) return res.status(503).json({ error: "Internal messaging is not configured." });
  if (!internalTokenMatches(suppliedToken, expectedToken)) {
    return res.status(401).json({ error: "Unauthorized." });
  }

  const companyId = typeof req.body?.companyId === "string" ? req.body.companyId : "";
  const phoneNumber = typeof req.body?.phoneNumber === "string" ? req.body.phoneNumber.trim() : "";
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const normalizedPhone = phoneNumber.replace(/[\s().-]/g, "");

  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(companyId)
      || !/^\+?[1-9]\d{8,14}$/.test(normalizedPhone)
      || !message || message.length > 1000) {
    return res.status(400).json({ error: "Invalid messaging request." });
  }

  try {
    await sessionManager.sendTextMessage(companyId, normalizedPhone, message);
    return res.status(202).json({ sent: true });
  } catch (error) {
    logger.warn({ error: errorDetails(error), companyId }, "Falha ao enviar notificação transaccional WhatsApp");
    return res.status(503).json({ sent: false, error: "WhatsApp session unavailable." });
  }
});

router.use(authenticate);

// Accountant requests use the active company membership and never expose session credentials.
router.post("/accountant/whatsapp/:companyId/message", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  const phoneNumber = typeof req.body?.phoneNumber === "string" ? req.body.phoneNumber : "";
  const message = typeof req.body?.message === "string" ? req.body.message : "";
  const requestId = typeof req.body?.requestId === "string" ? req.body.requestId : "";
  try {
    const membership = await authorizeCompany(req.authUserId!, companyId);
    if (!membership || !["accountant", "owner", "manager"].includes(membership.role)) {
      return res.status(403).json({ error: "A conta não tem uma associação ativa autorizada a esta empresa." });
    }
    if (!requestId || !/^\+?[0-9\s().-]{9,24}$/.test(phoneNumber) || message.trim().length < 1 || message.length > 1500) {
      return res.status(400).json({ error: "É necessário um pedido registado, um número internacional válido e uma mensagem até 1500 caracteres." });
    }
    const { data: request, error: requestError } = await supabase
      .from("solicitacoes_contabilista")
      .select("id,company_id,contabilista_id,mensagem,canal_solicitacao,enviado_em,status")
      .eq("id", requestId)
      .eq("company_id", companyId)
      .eq("contabilista_id", req.authUserId!)
      .maybeSingle();
    if (requestError) throw requestError;
    if (!request || request.status !== "pendente" || request.canal_solicitacao !== "whatsapp" || request.enviado_em) {
      return res.status(409).json({ error: "O pedido não existe, já foi enviado ou não está autorizado para envio WhatsApp." });
    }
    if (!message.startsWith(request.mensagem)) {
      return res.status(400).json({ error: "A mensagem enviada não corresponde ao pedido registado." });
    }
    const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    const { count: recentCount, error: rateError } = await supabase
      .from("solicitacoes_contabilista")
      .select("id", { count: "exact", head: true })
      .eq("contabilista_id", req.authUserId!)
      .gte("created_at", since);
    if (rateError) throw rateError;
    if ((recentCount ?? 0) > 5) throw new Error("Limite de pedidos WhatsApp atingido. Aguarde antes de enviar outro.");

    const sentAt = new Date().toISOString();
    const { data: claimed, error: claimError } = await supabase.from("solicitacoes_contabilista")
      .update({ enviado_em: sentAt })
      .eq("id", requestId)
      .is("enviado_em", null)
      .select("id")
      .maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) return res.status(409).json({ error: "Este pedido já está a ser enviado ou já foi processado." });

    try {
      await sessionManager.sendTextMessage(companyId, phoneNumber, message);
    } catch (sendError) {
      const reason = sendError instanceof Error ? sendError.message : "Falha ao enviar WhatsApp.";
      const { error: releaseError } = await supabase.from("solicitacoes_contabilista")
        .update({ enviado_em: null, canal_solicitacao: "painel", resposta: reason })
        .eq("id", requestId);
      if (releaseError) logger.error({ error: errorDetails(releaseError), requestId }, "Falha ao libertar pedido WhatsApp após erro de envio");
      throw sendError;
    }
    return res.status(202).json({ sent: true, sentAt });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Não foi possível enviar a solicitação WhatsApp.";
    if (requestId && req.authUserId) {
      const { error: recordError } = await supabase.from("solicitacoes_contabilista")
        .update({ enviado_em: null, canal_solicitacao: "painel", resposta: reason })
        .eq("id", requestId)
        .eq("company_id", companyId)
        .eq("contabilista_id", req.authUserId)
        .is("enviado_em", null);
      if (recordError) logger.error({ error: errorDetails(recordError), requestId }, "Falha ao registar erro do pedido WhatsApp");
    }
    logger.error({ error: errorDetails(error), companyId, userId: req.authUserId }, "Falha ao enviar solicitação WhatsApp do contabilista");
    return res.status(400).json({ error: reason });
  }
});

// Super Admin controls for tenant sessions; QR/pairing credentials remain private to the company.
router.post("/admin/whatsapp/:companyId/:action", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  const action = String(req.params.action);
  try {
    const { data: actor, error: actorError } = await supabase
      .from("profiles")
      .select("role,is_active")
      .eq("id", req.authUserId!)
      .maybeSingle();
    if (actorError) throw actorError;
    if (actor?.role !== "super_admin" || actor.is_active !== true) {
      return res.status(403).json({ error: "Apenas um Super Admin ativo pode gerir sessões globais." });
    }

    if (action === "reconnect") {
      const snapshot = await sessionManager.connect(companyId, true, "reconnect");
      return res.status(202).json(snapshot);
    }
    if (action === "reset") {
      await sessionManager.disconnect(companyId, true);
      return res.status(200).json({ empresaId: companyId, status: "desconectado" });
    }
    return res.status(400).json({ error: "Ação administrativa inválida." });
  } catch (error) {
    logger.error({ error: errorDetails(error), companyId, action, userId: req.authUserId }, "Falha no controlo administrativo WhatsApp");
    return res.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível executar o comando WhatsApp." });
  }
});

router.get("/whatsapp/:companyId/status", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  try {
    if (!await requireWhatsAppManager(req.authUserId!, companyId)) {
      return res.status(403).json({ error: "A conta autenticada não tem permissões de gestão WhatsApp nesta empresa." });
    }
    const snapshot = await sessionManager.getStatus(companyId);
    return res.json(snapshot);
  } catch (error) {
    logger.error({ error: errorDetails(error), companyId, userId: req.authUserId }, "Falha ao consultar sessão WhatsApp");
    return res.status(503).json({ error: error instanceof Error ? error.message : "Falha ao consultar sessão WhatsApp." });
  }
});

router.post("/whatsapp/pairing-code", async (req: AuthenticatedRequest, res) => {
  const empresaId = typeof req.body?.empresaId === "string" ? req.body.empresaId : "";
  const phoneNumber = typeof req.body?.phoneNumber === "string" ? req.body.phoneNumber : "";
  try {
    if (!empresaId) return res.status(400).json({ error: "empresaId é obrigatório." });
    if (!await requireWhatsAppManager(req.authUserId!, empresaId)) {
      return res.status(403).json({ error: "A conta autenticada não tem uma associação ativa a esta empresa." });
    }
    const snapshot = await sessionManager.requestPairingCode(empresaId, phoneNumber);
    return res.status(200).json(snapshot);
  } catch (error) {
    logger.error({ error: errorDetails(error), empresaId, userId: req.authUserId }, "Falha ao solicitar código de emparelhamento WhatsApp");
    return res.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível gerar o código de emparelhamento." });
  }
});

router.post("/whatsapp/:companyId/connect", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  try {
    if (!await requireWhatsAppManager(req.authUserId!, companyId)) {
      return res.status(403).json({ error: "A conta autenticada não tem uma associação ativa a esta empresa." });
    }
    if (req.body?.method === "qr") {
      const snapshot = await sessionManager.connect(companyId);
      return res.status(202).json(snapshot);
    }
    if (req.body?.method === "pairing_code") {
      const phoneNumber = typeof req.body?.phoneNumber === "string" ? req.body.phoneNumber : "";
      const snapshot = await sessionManager.requestPairingCode(companyId, phoneNumber);
      return res.status(200).json(snapshot);
    }
    return res.status(400).json({ error: "Método de ligação inválido." });
  } catch (error) {
    logger.error({ error: errorDetails(error), companyId, userId: req.authUserId }, "Falha ao iniciar ligação WhatsApp");
    return res.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível iniciar a ligação." });
  }
});

router.post("/whatsapp/:companyId/disconnect", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  try {
    if (!await requireWhatsAppManager(req.authUserId!, companyId)) {
      return res.status(403).json({ error: "A conta autenticada não tem uma associação ativa a esta empresa." });
    }
    await sessionManager.disconnect(companyId, req.body?.clearCredentials === true);
    return res.status(200).json({ status: "desconectado" });
  } catch (error) {
    logger.error({ error: errorDetails(error), companyId, userId: req.authUserId }, "Falha ao desligar sessão WhatsApp");
    return res.status(503).json({ error: error instanceof Error ? error.message : "Falha ao desligar a sessão." });
  }
});


router.post("/webhooks/bank-alert", async (req: AuthenticatedRequest, res) => {
  const allowedPackages = ["com.sibsint.mcxwallet"];
  const sourcePackage = typeof req.body?.source_package === "string" ? req.body.source_package : "";
  const eventType = typeof req.body?.event_type === "string" ? req.body.event_type.toLowerCase() : "";
  const deviceTimestamp = Number(req.body?.device_timestamp);
  const notificationKey = typeof req.body?.notification_key === "string" ? req.body.notification_key.slice(0, 160) : "";
  const amountRaw = typeof req.body?.amount_text === "string" ? req.body.amount_text : null;
  const amountText = amountRaw && /^[0-9.,]{1,24}$/.test(amountRaw) ? amountRaw : null;
  const validEvents = new Set(["recebeu", "recebimento", "transferência", "transferencia", "crédito", "credito", "pagamento recebido", "transferência recebida", "transferencia recebida"]);

  if (!allowedPackages.includes(sourcePackage)) {
    return res.status(403).json({ error: "Origem de notificação não autorizada." });
  }
  if (!validEvents.has(eventType) || !Number.isFinite(deviceTimestamp) || deviceTimestamp <= 0 || !notificationKey) {
    return res.status(400).json({ error: "Alerta bancário inválido." });
  }

  try {
    const { data: memberships, error: membershipError } = await supabase
      .from("company_members")
      .select("company_id, role")
      .eq("user_id", req.authUserId!)
      .eq("link_status", "ativo")
      .in("role", ["owner", "manager"]);
    if (membershipError) throw membershipError;
    if (!memberships?.length) return res.status(403).json({ error: "Não existe empresa autorizada associada a esta conta." });
    if (memberships.length !== 1) return res.status(409).json({ error: "Esta conta gere várias empresas; seleccione a empresa no Kuvika antes de activar alertas." });
    const companyId = memberships[0]?.company_id;
    if (typeof companyId !== "string" || !companyId) return res.status(403).json({ error: "Empresa autorizada não identificada." });

    const { createHash } = await import("node:crypto");
    const notificationKeyHash = createHash("sha256").update(notificationKey).digest("hex");
    const { error } = await supabase.from("bank_alert_events").insert({
      company_id: companyId,
      user_id: req.authUserId!,
      source_package: sourcePackage,
      event_type: eventType,
      amount_text: amountText,
      device_timestamp: Math.trunc(deviceTimestamp),
      notification_key_hash: notificationKeyHash,
    });
    if (error && !/duplicate key|unique constraint/i.test(error.message)) throw error;
    return res.status(202).json({ accepted: true, duplicate: Boolean(error) });
  } catch (error) {
    logger.error({ error: errorDetails(error), userId: req.authUserId }, "Falha ao receber alerta bancário móvel");
    return res.status(503).json({ error: "Não foi possível registar o alerta bancário." });
  }
});

export const whatsappApi = router;
