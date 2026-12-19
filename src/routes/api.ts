import { Router, type Request, type Response, type NextFunction } from "express";
import { supabase } from "../config/supabase.js";
import { sessionManager } from "../whatsapp/sessionManager.js";

const router = Router();
type AuthenticatedRequest = Request & { authUserId?: string };

async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const header = req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return res.status(401).json({ error: "Autenticação necessária." });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return res.status(401).json({ error: "Sessão inválida ou expirada." });
  req.authUserId = data.user.id;
  next();
}

async function authorizeCompany(userId: string, companyId: string): Promise<boolean> {
  const { data, error } = await supabase.from("company_members")
    .select("company_id").eq("user_id", userId).eq("company_id", companyId).eq("link_status", "ativo").limit(1).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

router.use(authenticate);

router.get("/whatsapp/:companyId/status", async (req: AuthenticatedRequest, res) => {
  try {
    const companyId = String(req.params.companyId);
    if (!await authorizeCompany(req.authUserId!, companyId)) return res.status(403).json({ error: "Não tem autorização para esta empresa." });
    return res.json(sessionManager.getStatus(companyId));
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "Falha ao consultar sessão." });
  }
});

router.post("/whatsapp/:companyId/connect", async (req: AuthenticatedRequest, res) => {
  try {
    const companyId = String(req.params.companyId);
    if (!await authorizeCompany(req.authUserId!, companyId)) return res.status(403).json({ error: "Não tem autorização para esta empresa." });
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
    return res.status(400).json({ error: error instanceof Error ? error.message : "Não foi possível iniciar a ligação." });
  }
});

router.post("/whatsapp/:companyId/disconnect", async (req: AuthenticatedRequest, res) => {
  try {
    const companyId = String(req.params.companyId);
    if (!await authorizeCompany(req.authUserId!, companyId)) return res.status(403).json({ error: "Não tem autorização para esta empresa." });
    await sessionManager.disconnect(companyId, req.body?.clearCredentials === true);
    return res.status(200).json({ status: "desconectado" });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "Falha ao desligar a sessão." });
  }
});

export const whatsappApi = router;
