import { randomUUID } from "node:crypto";
import { supabase } from "../config/supabase.js";

const OWNER_ID = `kuvika-${process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? "local"}-${randomUUID()}`;
const LEASE_TTL_SECONDS = 60;

export async function acquireSessionLease(companyId: string): Promise<number> {
  const { data, error } = await supabase.rpc("acquire_whatsapp_session_lease", {
    p_company_id: companyId,
    p_owner_id: OWNER_ID,
    p_ttl_seconds: LEASE_TTL_SECONDS,
  });
  if (error) throw new Error(`Falha ao adquirir ownership da sessão WhatsApp: ${error.message}`);
  if (data === null || data === undefined) {
    throw new Error("Esta empresa já tem uma sessão WhatsApp sob gestão de outra instância.");
  }
  return Number(data);
}

export async function renewSessionLease(companyId: string, fencingToken: number): Promise<boolean> {
  const { data, error } = await supabase.rpc("renew_whatsapp_session_lease", {
    p_company_id: companyId,
    p_owner_id: OWNER_ID,
    p_fencing_token: fencingToken,
    p_ttl_seconds: LEASE_TTL_SECONDS,
  });
  if (error) throw new Error(`Falha ao renovar ownership da sessão WhatsApp: ${error.message}`);
  return data === true;
}

export async function releaseSessionLease(companyId: string, fencingToken: number): Promise<void> {
  const { error } = await supabase.rpc("release_whatsapp_session_lease", {
    p_company_id: companyId,
    p_owner_id: OWNER_ID,
    p_fencing_token: fencingToken,
  });
  if (error) throw new Error(`Falha ao libertar ownership da sessão WhatsApp: ${error.message}`);
}
