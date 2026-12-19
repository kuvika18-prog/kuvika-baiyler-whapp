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
  return data ? { role: String(data.role ?? "") } : null;
}

async function requireWhatsAppManager(userId: string, companyId: string): Promise<boolean> {
  const membership = await authorizeCompany(userId, companyId);
  return membership?.role === "owner" || membership?.role === "manager";
}

router.use(authenticate);

router.get("/whatsapp/:companyId/status", async (req: AuthenticatedRequest, res) => {
  const companyId = String(req.params.companyId);
  try {
    const membership = await authorizeCompany(req.authUserId!, companyId);
    if (!membership) {
      return res.status(403).json({ error: "A conta autenticada não tem uma associação ativa a esta empresa." });
    }
    const snapshot = await sessionManager.getStatus(companyId);
    // QR and pairing codes are bearer credentials: only the company owner may view them.
    if (!["owner", "manager"].includes(membership.role)) {
      snapshot.qrCodeDataUrl = null;
      snapshot.pairingCode = null;
    }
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

export const whatsappApi = router;
