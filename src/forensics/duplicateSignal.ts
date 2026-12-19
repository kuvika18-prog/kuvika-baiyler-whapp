import type { Signal, SignalResult } from "./types.js";

export const duplicateSignal: Signal = {
  id: "global_duplicate",
  async run(ctx): Promise<SignalResult> {
    const { data: hashMatches, error: hashError } = await ctx.supabase.from("receipts")
      .select("id").eq("file_sha256", ctx.sha256).limit(1);
    if (hashError) throw new Error(`Falha na verificação global SHA-256: ${hashError.message}`);
    if (hashMatches?.length) {
      return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: "Comprovativo já utilizado anteriormente (SHA-256 já registado).",
        categoria: "duplicidade" };
    }

    if (ctx.parsed.reference) {
      const { data, error } = await ctx.supabase.from("receipts").select("id")
        .eq("bank_code", ctx.parsed.bankCode).eq("reference", ctx.parsed.reference).limit(1);
      if (error) throw new Error(`Falha na verificação global de referência: ${error.message}`);
      if (data?.length) {
        return { id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "Comprovativo já utilizado anteriormente (banco e número de transacção já registados).",
          categoria: "duplicidade" };
      }
    }
    return { id: this.id, passou: true, peso: 0.95, scoreRisco: 0,
      evidencia: "Hash e combinação banco/referência não encontrados no histórico global.",
      categoria: "duplicidade" };
  },
};
