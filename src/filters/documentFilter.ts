import pdfParse from "pdf-parse";

export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;

const BANK_KEYWORDS = [
  "IBAN", "AO06", "MONTANTE", "KZ", "AKZ", "AOA", "OPERACAO", "TRANSACAO",
  "EMIS", "MULTICAIXA", "EXPRESS", "BENEFICIARIO", "TELEMOVEL",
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

  // Do not discard low-text PDFs here: the forensic structure signal must be
  // able to persist a specific veto for rasterized/image-only documents.
  if (extractedText.trim().length < 20) {
    return { accepted: true, reason: "PDF recebido; camada de texto insuficiente será avaliada pelo motor forense.", text: extractedText, keywordCount };
  }
  if (keywordCount < 3) {
    return { accepted: false, reason: "Conteúdo bancário insuficiente.", text: extractedText, keywordCount };
  }

  return { accepted: true, reason: "Documento bancário/EMIS identificado.", text: extractedText, keywordCount };
}
