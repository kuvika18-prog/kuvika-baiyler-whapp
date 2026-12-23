export type DocumentClassification = "PAYMENT_PROOF" | "NON_FINANCIAL_DOCUMENT" | "INCONCLUSIVE_DOCUMENT";
export interface DocumentMetadata {
  isPdf?: boolean;
  pageCount?: number | null;
  encrypted?: boolean;
  corrupted?: boolean;
  extractionError?: string | null;
  fileSizeBytes?: number | null;
}
export interface DocumentClassificationResult {
  classification: DocumentClassification;
  reason: string;
  evidence: {
    bankAnchor: boolean;
    multicaixaAnchor: boolean;
    hasAngolaIban: boolean;
    hasAmount: boolean;
    hasDateTime: boolean;
    hasOperationReference: boolean;
    hasMulticaixaDestination: boolean;
    commercialDocumentMarker: boolean;
  };
}
function normalize(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();
}
const BANK_ANCHORS = [
  /\bBAI\b|BANCO ANGOLANO DE INVESTIMENTOS/,
  /\bBFA\b|BANCO DE FOMENTO ANGOLA/,
  /BANCO MILLENNIUM ATLANTICO|BANCO ATLANTICO|\bATLANTICO\b/,
  /\bBIC\b|BANCO BIC/,
  /BANCO SOL/,
  /STANDARD BANK/,
  /\bBNI\b|BANCO DE NEGOCIOS INTERNACIONAIS/,
  /BANCO KEVE|\bKEVE\b/,
  /\bEMIS\b|MULTICAIXA|\bMCX\b/,
];
const COMMERCIAL_MARKERS = [
  /FATURA\s+PROFORMA/,
  /\bPROFORMA\b/,
  /\bORCAMENTO\b/,
  /\bCOTACAO\b/,
  /\bCONTRATO\b/,
  /\bCATALOGO\b/,
  /NOTA\s+DE\s+ENCOMENDA/,
  /\bCURRICULUM\b/,
];

/** Pure and deterministic: it has no PDF, database, quota or channel dependencies. */
export function classifyDocument(extractedText: string, metadata: DocumentMetadata = {}): DocumentClassificationResult {
  const text = normalize(extractedText ?? "");
  const commercialDocumentMarker = COMMERCIAL_MARKERS.some((pattern) => pattern.test(text));
  const multicaixaAnchor = /\bEMIS\b|MULTICAIXA|\bMCX\b/.test(text);
  const bankAnchor = BANK_ANCHORS.some((pattern) => pattern.test(text));
  const hasAngolaIban = /\bAO06(?:[\s.-]?\d){21}\b/.test(text);
  const hasAmount = /\b(MONTANTE|VALOR\s+(?:DA\s+)?TRANSFERENCIA|VALOR\s+PAGO|TOTAL\s+TRANSFERIDO)\b[^\r\n]{0,35}\d[\d.,\s]*(?:KZ|AKZ|AOA)?/.test(text)
    || /\b\d[\d.,\s]*\s?(?:KZ|AKZ|AOA)\b/.test(text);
  const hasDateTime = /\bDATA\b[^\r\n]{0,30}\b\d{2}[/-]\d{2}[/-]\d{4}\s+\d{2}:\d{2}(?::\d{2})?\b/.test(text)
    || /\b\d{4}-\d{2}-\d{2}[ T]+\d{2}:\d{2}(?::\d{2})?\b/.test(text);
  const hasOperationReference = /\b(?:N(?:UMERO|[ºO.]?)\s*(?:(?:DA|DE)\s*)?(?:OPERACAO|TRANSACAO)|ID\s*(?:(?:DA|DE)\s*)?(?:OPERACAO|TRANSACAO)|REFERENCIA|TRANSACAO|CODIGO\s*(?:(?:DA|DE)\s*)?OPERACAO)\b\s*[:#-]?\s*[A-Z0-9-]{5,}/.test(text)
    || /\b(?:TRX|TXN)[- ]?[A-Z0-9-]{6,}/.test(text);
  const hasMulticaixaDestination = multicaixaAnchor
    && /\b(?:TELEMOVEL|TELEFONE|DESTINATARIO|BENEFICIARIO)\b[^\r\n]{0,35}9\d(?:[\s.-]?\d){7}\b/.test(text);
  const evidence = {
    bankAnchor, multicaixaAnchor, hasAngolaIban, hasAmount, hasDateTime,
    hasOperationReference, hasMulticaixaDestination, commercialDocumentMarker,
  };

  if (metadata.isPdf === false || metadata.corrupted || metadata.encrypted || metadata.extractionError) {
    return { classification: "INCONCLUSIVE_DOCUMENT", reason: metadata.encrypted
      ? "PDF protegido por palavra-passe."
      : metadata.corrupted || metadata.extractionError
        ? "PDF corrompido ou impossível de extrair."
        : "O ficheiro não é um PDF válido.", evidence };
  }
  if (metadata.fileSizeBytes === 0) return { classification: "INCONCLUSIVE_DOCUMENT", reason: "Ficheiro vazio.", evidence };
  if (text.trim().length < 20) return { classification: "INCONCLUSIVE_DOCUMENT", reason: "PDF sem camada de texto suficiente; pode ser digitalização ou imagem.", evidence };

  const coreTransactionFields = hasAmount && hasDateTime && hasOperationReference;
  // Multicaixa Express can identify the destination by an Angolan mobile number instead of an IBAN.
  const destinationEvidence = hasAngolaIban || hasMulticaixaDestination;
  if (commercialDocumentMarker) {
    return { classification: "NON_FINANCIAL_DOCUMENT", reason: "Documento comercial/administrativo, não identificado como comprovativo de liquidação.", evidence };
  }
  if (!bankAnchor) {
    return { classification: "NON_FINANCIAL_DOCUMENT", reason: "Não foram encontradas âncoras de instituição financeira ou rede de pagamento.", evidence };
  }
  if (coreTransactionFields && destinationEvidence) {
    return { classification: "PAYMENT_PROOF", reason: "Instituição financeira e estrutura mínima de liquidação identificadas.", evidence };
  }
  return { classification: "INCONCLUSIVE_DOCUMENT", reason: "Há referências bancárias, mas faltam dados estruturais suficientes para confirmar um comprovativo.", evidence };
}
