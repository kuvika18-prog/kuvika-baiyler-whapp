import type { Signal, SignalResult } from "./types.js";

const BYTE_RANGE = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/;

export const binarySignatureSignal: Signal = {
  id: "binary_signature",
  async run(ctx): Promise<SignalResult> {
    const raw = ctx.buffer.toString("latin1");
    const match = BYTE_RANGE.exec(raw);
    ctx.assinaturaIntegra = false;

    if (!match) {
      if (raw.includes("/ByteRange")) {
        return {
          id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
          evidencia: "Estrutura /ByteRange inválida ou incompleta numa assinatura digital declarada.",
          categoria: "assinatura",
        };
      }
      return {
        id: this.id, passou: false, peso: 1, scoreRisco: 0.01,
        evidencia: "O PDF não declara assinatura digital /ByteRange; a assinatura criptográfica bancária não pode ser confirmada.",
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
      return {
        id: this.id, passou: false, peso: 1, scoreRisco: 1, veto: true,
        evidencia: "Modificação binária detetada após assinatura digital do banco",
        categoria: "assinatura",
      };
    }

    // A valid ByteRange does not validate the CMS signature or its issuer.
    // Keep the result non-passing until a cryptographic verifier checks both.
    return {
      id: this.id, passou: false, peso: 1, scoreRisco: 0.01,
      evidencia: "ByteRange estruturalmente íntegro; CMS e cadeia de confiança bancária ainda não foram verificados criptograficamente.",
      categoria: "assinatura",
    };
  },
};
