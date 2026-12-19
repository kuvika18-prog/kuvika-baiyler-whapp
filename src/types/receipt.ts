export interface ReceiptContext {
  empresaId: string;
  remoteJid: string;
  messageId: string;
  pushName: string | null;
  fileName: string;
  receivedAt: string;
}

export interface ParsedAngolaReceipt {
  bankCode: string;
  bankName: string;
  amount: number | null;
  reference: string | null;
  destinationIban: string | null;
  destinationPhone: string | null;
  beneficiaryName: string | null;
  originatorName: string | null;
  originatorPhone: string | null;
  transactionAt: string | null;
  paymentMethod: "transferencia" | "multicaixa_express" | "deposito" | "outro";
}

export interface PdfMetadata {
  producer: string | null;
  creator: string | null;
  author: string | null;
  creationDate: Date | null;
  modificationDate: Date | null;
}

export type AuditStatus = "aprovado" | "fraude" | "suspeito";

export interface AuditCertificate {
  version: "1.0";
  score: number;
  status: AuditStatus;
  checked_at: string;
  findings: string[];
  warnings: string[];
  bank: string;
  extracted: {
    amount: number | null;
    reference: string | null;
    destination_iban: string | null;
    destination_phone: string | null;
    beneficiary_name: string | null;
    originator_name: string | null;
    originator_phone: string | null;
    transaction_at: string | null;
  };
}

export interface AuditResult {
  status: AuditStatus;
  score: number;
  certificate: AuditCertificate;
  metadata: PdfMetadata;
  parsed: ParsedAngolaReceipt;
  sha256: string;
}
