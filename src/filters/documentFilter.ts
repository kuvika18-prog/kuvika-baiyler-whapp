import pdfParse from "pdf-parse";

export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;

// EMIS wording is intentionally included independently of IBAN markers:
// phone-based Multicaixa Express receipts commonly have no IBAN/AO06 field.
const BANK_KEYWORDS = [
  "IBAN", "AO06", "MONTANTE", "KZ", "AKZ", "AOA", "OPERACAO", "TRANSACAO",
  "EMIS", "MULTICAIXA", "EXPRESS", "BENEFICIARIO", "BENEFICIARIO", "TELEMOVEL",
  "TELEFONE", "TRANSFERENCIA", "ORDENANTE", "COMPROVATIVO", "PAGAMENTO",
  "REFERENCIA", "ID DA TRANSACAO", "NUMERO DA OPERACAO",
  "BAI", "BFA", "ATLANTICO", "BIC", "SOL", "KEVE", "BPC",
] as const;

export interface DocumentFilterResult {
  accepted: boolean;
  reason: string;
  text?: string;
  keywordCount: number;
}

function normalizeForMatching(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}

export async function filterBankPdf(buffer: Buffer): Promise<DocumentFilterResult> {
  if (!buffer.length) return { accepted: false, reason: "Ficheiro vazio.", keywordCount: 0 };
  if (buffer.length > MAX_RECEIPT_BYTES) return { accepted: false, reason: "Documento acima do limite de 3 MB.", keywordCount: 0 };
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") return { accepted: false, reason: "Assinatura PDF inválida.", keywordCount: 0 };

  const parsed = await pdfParse(buffer);
  const extractedText = parsed.text ?? "";
  const normalizedText = normalizeForMatching(extractedText);
  const keywordCount = BANK_KEYWORDS.reduce((count, keyword) => {
    return count + (normalizedText.includes(normalizeForMatching(keyword)) ? 1 : 0);
  }, 0);

  if (keywordCount < 3) {
    return { accepted: false, reason: "Conteúdo bancário insuficiente.", keywordCount };
  }

  return {
    accepted: true,
    reason: "Documento bancário/EMIS identificado.",
    text: extractedText,
    keywordCount,
  };
}
