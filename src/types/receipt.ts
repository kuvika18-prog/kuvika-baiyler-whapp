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
  sourceBankCode: string | null;
  destinationBankCode: string | null;
  amount: number | null;
  reference: string | null;
  destinationIban: string | null;
  destinationPhone: string | null;
  beneficiaryName: string | null;
  receiptPayerName: string | null;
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

export type AuditStatus = "aprovado" | "verificacao_bancaria" | "fraude" | "rejeitado" | "revisao_manual" | "talao_antigo";

export interface AuditSignal {
  id: string;
  passou: boolean;
  peso: number;
  scoreRisco: number;
  evidencia: string;
  veto?: boolean;
  categoria?: "layout" | "estrutura" | "negocio" | "duplicidade" | "assinatura";
}

export interface AuditCertificate {
  version: "2.0";
  score: number;
  status: AuditStatus;
  checked_at: string;
  findings: string[];
  warnings: string[];
  signals: AuditSignal[];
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
