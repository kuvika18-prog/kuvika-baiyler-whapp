import pdfParse from "pdf-parse";
import { classifyDocument, type DocumentClassificationResult } from "./classifyDocument.js";

export { classifyDocument } from "./classifyDocument.js";
export type { DocumentClassification, DocumentMetadata, DocumentClassificationResult } from "./classifyDocument.js";
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;

export interface DocumentFilterResult extends DocumentClassificationResult {
  text: string;
  keywordCount: number;
}

/**
 * Preserve the historical WhatsApp intake threshold: a readable PDF with
 * several independent bank/payment anchors reaches forensics even when some
 * transaction fields are absent. The forensic engine, not intake triage,
 * decides whether it is valid, fraudulent or needs review.
 */
export function shouldRouteToForensics(result: DocumentFilterResult): boolean {
  if (result.classification === "PAYMENT_PROOF") return true;
  if (result.classification !== "INCONCLUSIVE_DOCUMENT") return false;
  return result.text.trim().length >= 20
    && result.keywordCount >= 3
    && (result.evidence.bankAnchor || result.evidence.multicaixaAnchor)
    && !result.evidence.commercialDocumentMarker;
}
function normalizeForMatching(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}
const BANK_KEYWORDS = ["IBAN", "AO06", "MONTANTE", "KZ", "AKZ", "AOA", "OPERACAO", "TRANSACAO", "EMIS",
  "MULTICAIXA", "EXPRESS", "BENEFICIARIO", "TELEMOVEL", "TELEFONE", "TRANSFERENCIA", "ORDENANTE",
  "COMPROVATIVO", "PAGAMENTO", "REFERENCIA", "BAI", "BFA", "ATLANTICO", "BIC", "BANCO SOL", "STANDARD BANK", "BNI", "KEVE"];

export async function filterBankPdf(buffer: Buffer): Promise<DocumentFilterResult> {
  const empty = (result: DocumentClassificationResult, reason = result.reason): DocumentFilterResult =>
    ({ ...result, reason, text: "", keywordCount: 0 });
  if (!buffer.length) return empty(classifyDocument("", { isPdf: true, fileSizeBytes: 0 }));
  if (buffer.length > MAX_RECEIPT_BYTES) return empty(classifyDocument("", {
    isPdf: true, extractionError: "PDF exceeds 3 MB processing limit", fileSizeBytes: buffer.length,
  }), "Documento acima do limite de 3 MB.");
  if (buffer.subarray(0, 5).toString("ascii") !== "%PDF-") return empty(classifyDocument("", {
    isPdf: false, corrupted: true, fileSizeBytes: buffer.length,
  }), "Assinatura PDF inválida.");

  try {
    const parsed = await pdfParse(buffer);
    const text = parsed.text ?? "";
    const result = classifyDocument(text, { isPdf: true, pageCount: parsed.numpages, fileSizeBytes: buffer.length });
    const normalized = normalizeForMatching(text);
    const keywordCount = BANK_KEYWORDS.reduce((count, keyword) => count + (normalized.includes(keyword) ? 1 : 0), 0);
    return { ...result, text, keywordCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF extraction failed";
    const encrypted = /password|encrypted|encryption/i.test(message);
    return empty(classifyDocument("", {
      isPdf: true, encrypted, corrupted: !encrypted, extractionError: message, fileSizeBytes: buffer.length,
    }));
  }
}
