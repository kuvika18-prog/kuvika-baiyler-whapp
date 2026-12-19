import type { SupabaseClient } from "@supabase/supabase-js";
import type { ParsedAngolaReceipt, PdfMetadata } from "../types/receipt.js";

export interface AuditContext {
  buffer: Buffer;
  text: string;
  empresaId: string;
  parsed: ParsedAngolaReceipt;
  metadata: PdfMetadata;
  sha256: string;
  supabase: SupabaseClient;
  /** Set by the binary-signature signal and consumed by layout signals. */
  assinaturaIntegra: boolean;
}

export interface SignalResult {
  id: string;
  passou: boolean;
  peso: number;
  /** Normalized risk from 0 to 1. */
  scoreRisco: number;
  evidencia: string;
  veto?: boolean;
  categoria?: "layout" | "estrutura" | "negocio" | "duplicidade" | "assinatura";
}

export interface Signal {
  id: string;
  run(ctx: AuditContext): Promise<SignalResult>;
}
