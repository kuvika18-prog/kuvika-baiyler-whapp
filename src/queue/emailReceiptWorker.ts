import { createHash, randomUUID } from "node:crypto";
import { supabase } from "../config/supabase.js";
import { filterBankPdf } from "../filters/documentFilter.js";
import { parseAngolaBankReceipt } from "../parsers/angolaBankParser.js";
import { auditReceipt } from "../parsers/fraudDetector.js";
import type { AuditResult, ParsedAngolaReceipt } from "../types/receipt.js";

const BUCKET = "kuvika-receipts";
const WORKER_ID = `email-receipt-worker-${process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? "local"}-${randomUUID()}`;
const POLL_INTERVAL_MS = 1_500;
const MAX_BATCH_SIZE = 3;

type EmailReceiptJob = {
  id: string;
  company_id: string;
  email_id: string;
  attachment_id: string;
  sender_email: string | null;
  email_subject: string | null;
  file_name: string;
  received_at: string;
  storage_path: string;
  attempts: number;
};

type PersistedReceipt = {
  receipt_id: string;
  final_status: string;
  quota_exceeded: boolean;
  duplicate: boolean;
};

let timer: NodeJS.Timeout | null = null;
let running = false;

function mapAttachmentStatus(status: string): "approved" | "rejected" | "duplicate" | "quota_exceeded" | "review_required" {
  if (status === "confirmado" || status === "aprovado" || status === "approved") return "approved";
  if (status === "duplicate") return "duplicate";
  if (status === "quota_exceeded") return "quota_exceeded";
  if (status === "em_analise" || status === "suspeito" || status === "pendente") return "review_required";
  return "rejected";
}

function emptyMetadataAudit(buffer: Buffer, parsed: ParsedAngolaReceipt, reason: string): AuditResult {
  const now = new Date().toISOString();
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return {
    status: "rejeitado",
    score: 0,
    sha256,
    parsed,
    metadata: {
      producer: null,
      creator: null,
      author: null,
      creationDate: null,
      modificationDate: null,
    },
    certificate: {
      version: "2.0",
      score: 0,
      status: "rejeitado",
      checked_at: now,
      findings: [],
      warnings: [reason],
      signals: [],
      bank: parsed.bankName,
      extracted: {
        amount: parsed.amount,
        reference: parsed.reference,
        destination_iban: parsed.destinationIban,
        destination_phone: parsed.destinationPhone,
        beneficiary_name: parsed.beneficiaryName,
        originator_name: parsed.originatorName,
        originator_phone: parsed.originatorPhone,
        transaction_at: parsed.transactionAt,
      },
    },
  };
}

function normalizeParsed(parsed: ParsedAngolaReceipt): Record<string, string | number | null> {
  return {
    bank_code: parsed.bankCode,
    source_bank_code: parsed.sourceBankCode,
    destination_bank_code: parsed.destinationBankCode,
    payment_method: parsed.paymentMethod,
    reference: parsed.reference,
    amount: parsed.amount,
    transaction_at: parsed.transactionAt,
    destination_iban: parsed.destinationIban,
    destination_phone: parsed.destinationPhone,
    beneficiary_name: parsed.beneficiaryName,
    receipt_payer_name: parsed.receiptPayerName,
    originator_name: parsed.originatorName,
    originator_phone: parsed.originatorPhone,
  };
}

async function markAttachment(
  job: EmailReceiptJob,
  status: string,
  receiptId: string | null,
  errorMessage: string | null,
): Promise<void> {
  const { error } = await supabase.from("inbound_email_attachments").update({
    processing_status: status,
    receipt_id: receiptId,
    attempts: job.attempts,
    last_error: errorMessage?.slice(0, 1000) ?? null,
    updated_at: new Date().toISOString(),
  }).eq("company_id", job.company_id)
    .eq("email_id", job.email_id)
    .eq("attachment_id", job.attachment_id);

  if (error) throw new Error(`Could not update inbound attachment state: ${error.message}`);
}

async function processEmailJob(job: EmailReceiptJob): Promise<void> {
  const { data: file, error: downloadError } = await supabase.storage
    .from(BUCKET)
    .download(job.storage_path);
  if (downloadError || !file) {
    throw new Error(`Could not download persisted PDF: ${downloadError?.message ?? "file missing"}`);
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  if (buffer.length === 0) throw new Error("PDF file is empty.");
  if (buffer.length > 3 * 1024 * 1024) throw new Error("PDF exceeds the 3 MB processing limit.");

  const filtered = await filterBankPdf(buffer);
  if (filtered.reason === "Assinatura PDF inválida.") {
    throw new Error("PDF is corrupted or has an invalid PDF signature.");
  }
  if (filtered.reason === "Documento acima do limite de 3 MB.") {
    throw new Error("PDF exceeds the 3 MB processing limit.");
  }

  const extractedText = filtered.text ?? "";
  const parsed = parseAngolaBankReceipt(extractedText);
  let audit: AuditResult;

  if (filtered.accepted) {
    audit = await auditReceipt(buffer, extractedText, job.company_id, parsed);
  } else {
    // A readable PDF without sufficient bank-document content is persisted as
    // a rejected receipt so the company receives an auditable in-app record.
    audit = emptyMetadataAudit(buffer, parsed, filtered.reason);
  }

  const { data, error } = await supabase.rpc("persist_email_receipt", {
    p_company_id: job.company_id,
    p_email_id: job.email_id,
    p_attachment_id: job.attachment_id,
    p_sender_email: job.sender_email,
    p_email_subject: job.email_subject,
    p_file_path: job.storage_path,
    p_file_name: job.file_name,
    p_file_size_bytes: buffer.length,
    p_received_at: job.received_at,
    p_parsed: normalizeParsed(parsed),
    p_audit: audit,
    p_keyword_count: filtered.keywordCount,
  });

  if (error) throw new Error(`Atomic email receipt persistence failed: ${error.message}`);

  const persisted = (Array.isArray(data) ? data[0] : data) as PersistedReceipt | undefined;
  if (!persisted?.receipt_id || !persisted.final_status) {
    throw new Error("persist_email_receipt returned an incomplete result.");
  }

  await markAttachment(
    job,
    mapAttachmentStatus(persisted.final_status),
    persisted.receipt_id,
    null,
  );

  console.info("[KUVIKA-EMAIL] Receipt processed", {
    companyId: job.company_id,
    emailId: job.email_id,
    attachmentId: job.attachment_id,
    receiptId: persisted.receipt_id,
    status: persisted.final_status,
    duplicate: persisted.duplicate,
    quotaExceeded: persisted.quota_exceeded,
  });
}

async function claimOne(): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_email_receipt_processing_job", {
    p_worker_id: WORKER_ID,
    p_lease_seconds: 240,
  });
  if (error) throw new Error(`Could not claim email receipt job: ${error.message}`);

  const job = Array.isArray(data) ? data[0] as EmailReceiptJob | undefined : undefined;
  if (!job) return false;

  try {
    await markAttachment(job, "processing", null, null);
    await processEmailJob(job);

    const { data: completed, error: completeError } = await supabase.rpc(
      "complete_email_receipt_processing_job",
      { p_job_id: job.id, p_worker_id: WORKER_ID },
    );
    if (completeError || completed !== true) {
      throw new Error(`Could not complete email receipt job: ${completeError?.message ?? "lease lost"}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown email receipt processing failure.";
    try {
      await markAttachment(job, "failed", null, message);
    } catch (markError) {
      console.error("[KUVIKA-EMAIL] Could not persist failed attachment status", {
        jobId: job.id,
        error: markError,
      });
    }

    const { error: failError } = await supabase.rpc("fail_email_receipt_processing_job", {
      p_job_id: job.id,
      p_worker_id: WORKER_ID,
      p_error: message,
    });
    if (failError) {
      console.error("[KUVIKA-EMAIL] Could not schedule email receipt retry", {
        jobId: job.id,
        error: failError,
      });
    }
    console.error("[KUVIKA-EMAIL] Attachment processing failed", {
      companyId: job.company_id,
      emailId: job.email_id,
      attachmentId: job.attachment_id,
      attempts: job.attempts,
      error: message,
    });
  }

  return true;
}

async function poll(): Promise<void> {
  if (running) return;
  running = true;
  try {
    let processed = 0;
    while (processed < MAX_BATCH_SIZE) {
      const claimed = await claimOne();
      if (!claimed) break;
      processed += 1;
    }
  } catch (error) {
    console.error("[KUVIKA-EMAIL] Email worker poll failed; it will retry", error);
  } finally {
    running = false;
  }
}

export function startEmailReceiptWorker(): void {
  if (process.env.EMAIL_RECEIPT_WORKER_ENABLED !== "true") {
    console.info("[KUVIKA-EMAIL] Email receipt worker is disabled; set EMAIL_RECEIPT_WORKER_ENABLED=true after the database migration is deployed.");
    return;
  }
  if (timer) return;
  timer = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
  timer.unref?.();
  void poll();
  console.info("[KUVIKA-EMAIL] Inbound email receipt worker started", { workerId: WORKER_ID });
}

export function stopEmailReceiptWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
