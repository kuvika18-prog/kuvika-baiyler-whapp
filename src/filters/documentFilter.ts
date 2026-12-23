import pdfParse from "pdf-parse";

export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;
export type DocumentClassification = "PAYMENT_PROOF" | "NON_FINANCIAL_DOCUMENT" | "INCONCLUSIVE_DOCUMENT";
export interface DocumentMetadata {
  isPdf?: boolean; pageCount?: number | null; encrypted?: boolean; corrupted?: boolean;
  extractionError?: string | null; fileSizeBytes?: number | null;
}
export interface DocumentClassificationResult {
  classification: DocumentClassification;
  reason: string;
  evidence: {
    bankAnchor: boolean; multicaixaAnchor: boolean; hasAngolaIban: boolean; hasAmount: boolean;
    hasDateTime: boolean; hasOperationReference: boolean; hasMulticaixaDestination: boolean;
    commercialDocumentMarker: boolean;
  };
}
export interface DocumentFilterResult extends DocumentClassificationResult {
  text: string;
  keywordCount: number;
}
function normalizeForMatching(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}
const BANK_ANCHORS = [
  /\bBAI\b|BANCO ANGOLANO DE INVESTIMENTOS/, /\bBFA\b|BANCO DE FOMENTO ANGOLA/,
  /BANCO MILLENNIUM ATLANTICO|BANCO ATLANTICO|\bATLANTICO\b/, /\bBIC\b|BANCO BIC/,
  /BANCO SOL|\bSOL\b/, /STANDARD BANK/, /\bBNI\b|BANCO DE NEGOCIOS INTERNACIONAIS/,
  /BANCO KEVE|\bKEVE\b/, /\bEMIS\b|MULTICAIXA|\bMCX\b/,
];
const COMMERCIAL_MARKERS = [
  /FATURA\s+PROFORMA/, /\bPROFORMA\b/, /\bORCAMENTO\b/, /\bCOTACAO\b/,
  /\bCONTRATO\b/, /\bCATALOGO\b/, /NOTA\s+DE\s+ENCOMENDA/, /\bCURRICULUM\b|\bCV\b/,
];

/** Pure, deterministic classifier shared by all document-ingestion channels. */
export function classifyDocument(textInput: string, metadata: DocumentMetadata = {}): DocumentClassificationResult {
  const text = normalizeForMatching(textInput ?? "");
  const commercialDocumentMarker = COMMERCIAL_MARKERS.some((pattern) => pattern.test(text));
  const multicaixaAnchor = /\bEMIS\b|MULTICAIXA|\bMCX\b/.test(text);
  const bankAnchor = BANK_ANCHORS.some((pattern) => pattern.test(text));
  const hasAngolaIban = /\bAO06(?:[\s.-]?\d){21}\b/.test(text);
  const hasAmount = /\b(MONTANTE|VALOR\s+(?:DA\s+)?TRANSFERENCIA|VALOR\s+PAGO|TOTAL\s+TRANSFERIDO)\b[^\r\n]{0,35}\d[\d.,\s]*(?:KZ|AKZ|AOA)?/.test(text)
    || /\b\d[\d.,\s]*\s?(?:KZ|AKZ|AOA)\b/.test(text);
  const hasDateTime = /\bDATA\b[^\r\n]{0,30}\b\d{2}[/-]\d{2}[/-]\d{4}\b/.test(text)
    || /\b\d{4}-\d{2}-\d{2}\b/.test(text) || /\bDATA\s*(?:E|\/)\s*HORA\b/.test(text);
  const hasOperationReference = /\b(?:N(?:UMERO|[ºO.]?)\s*(?:DA\s*)?(?:OPERACAO|TRANSACAO)|ID\s*(?:DA\s*)?(?:OPERACAO|TRANSACAO)|REFERENCIA|CODIGO\s*(?:DA\s*)?OPERACAO)\b\s*[:#-]?\s*[A-Z0-9-]{5,}/.test(text)
    || /\b(?:TRX|TXN)[- ]?[A-Z0-9-]{6,}/.test(text);
  const hasMulticaixaDestination = multicaixaAnchor
    && /\b(?:TELEMOVEL|TELEFONE|DESTINATARIO|BENEFICIARIO)\b[^\r\n]{0,35}9\d(?:[\s.-]?\d){7}\b/.test(text);
  const evidence = { bankAnchor, multicaixaAnchor, hasAngolaIban, hasAmount, hasDateTime, hasOperationReference, hasMulticaixaDestination, commercialDocumentMarker };

  if (metadata.isPdf === false || metadata.corrupted || metadata.encrypted || metadata.extractionError) {
    return { classification: "INCONCLUSIVE_DOCUMENT", reason: metadata.encrypted ? "PDF protegido por palavra-passe."
      : metadata.corrupted || metadata.extractionError ? "PDF corrompido ou impossível de extrair." : "O ficheiro não é um PDF válido.", evidence };
  }
  if (metadata.fileSizeBytes === 0) return { classification: "INCONCLUSIVE_DOCUMENT", reason: "Ficheiro vazio.", evidence };
  if (text.trim().length < 20) return { classification: "INCONCLUSIVE_DOCUMENT", reason: "PDF sem camada de texto suficiente; pode ser digitalização ou imagem.", evidence };

  const coreTransactionFields = hasAmount && hasDateTime && hasOperationReference;
  // Multicaixa Express may identify the destination by Angolan mobile number rather than IBAN.
  const destinationEvidence = hasAngolaIban || hasMulticaixaDestination;
  if (bankAnchor && coreTransactionFields && destinationEvidence && !commercialDocumentMarker) {
    return { classification: "PAYMENT_PROOF", reason: "Instituição financeira e estrutura mínima de liquidação identificadas.", evidence };
  }
  if (!bankAnchor || (commercialDocumentMarker && !coreTransactionFields)) {
    return { classification: "NON_FINANCIAL_DOCUMENT", reason: commercialDocumentMarker
      ? "Documento comercial/administrativo, não identificado como comprovativo de liquidação."
      : "Não foram encontradas âncoras de instituição financeira ou rede de pagamento.", evidence };
  }
  return { classification: "INCONCLUSIVE_DOCUMENT", reason: "Há referências bancárias, mas faltam dados estruturais suficientes para confirmar um comprovativo.", evidence };
}

const BANK_KEYWORDS = ["IBAN", "AO06", "MONTANTE", "KZ", "AKZ", "AOA", "OPERACAO", "TRANSACAO", "EMIS",
  "MULTICAIXA", "EXPRESS", "BENEFICIARIO", "TELEMOVEL", "TELEFONE", "TRANSFERENCIA", "ORDENANTE",
  "COMPROVATIVO", "PAGAMENTO", "REFERENCIA", "BAI", "BFA", "ATLANTICO", "BIC", "SOL", "KEVE", "BNI"];

export async function filterBankPdf(buffer: Buffer): Promise<DocumentFilterResult> {
  const empty = (classification: DocumentClassificationResult, reason = classification.reason): DocumentFilterResult =>
    ({ ...classification, reason, text: "", keywordCount: 0 });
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
