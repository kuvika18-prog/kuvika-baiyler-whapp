import type { Signal, SignalResult } from "./types.js";

const BYTE_RANGE = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/;

export const binarySignatureSignal: Signal = {
  id: "binary_signature",
  async run(ctx): Promise<SignalResult> {
    const raw = ctx.buffer.toString("latin1");
    const match = BYTE_RANGE.exec(raw);
    if (!match) {
      ctx.assinaturaIntegra = false;
      if (raw.includes("/ByteRange")) {
        return {
          id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "Estrutura /ByteRange inválida ou incompleta numa assinatura digital declarada.",
          categoria: "assinatura",
        };
      }
      return {
        id: this.id, passou: true, peso: 0.9, scoreRisco: 0,
        evidencia: "O PDF não declara /ByteRange; não foi possível validar uma assinatura digital embutida.",
        categoria: "assinatura",
      };
    }

    const [, aRaw, bRaw, cRaw, dRaw] = match;
    const a = Number(aRaw);
    const b = Number(bRaw);
    const c = Number(cRaw);
    const d = Number(dRaw);
    const validBounds = [a, b, c, d].every(Number.isSafeInteger) &&
      a >= 0 && b >= 0 && c >= 0 && d >= 0 &&
      b <= ctx.buffer.length && c <= ctx.buffer.length &&
      d <= ctx.buffer.length && c + d <= ctx.buffer.length;

    if (!validBounds || a !== 0 || c + d !== ctx.buffer.length) {
      ctx.assinaturaIntegra = false;
      return {
        id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: "Modificação binária detetada após assinatura digital do banco",
        categoria: "assinatura",
      };
    }

    ctx.assinaturaIntegra = true;
    return {
      id: this.id, passou: true, peso: 0.9, scoreRisco: 0,
      evidencia: "ByteRange começa em zero e termina exactamente no fim do ficheiro; cobertura binária consistente.",
      categoria: "assinatura",
    };
  },
};
