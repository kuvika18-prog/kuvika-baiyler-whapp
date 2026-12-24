import { createHash, randomUUID } from "node:crypto";
import { supabase } from "../config/supabase.js";
import { filterBankPdf } from "../filters/documentFilter.js";
import { parseAngolaBankReceipt } from "../parsers/angolaBankParser.js";
import { auditReceipt } from "../parsers/fraudDetector.js";
import type { ParsedAngolaReceipt } from "../types/receipt.js";

const BUCKET = "kuvika-receipts";
const WORKER_ID = `email-receipt-worker-${process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? "local"}-${randomUUID()}`;
const POLL_INTERVAL_MS = 1_500;
const MAX_BATCH_SIZE = 3;

type EmailReceiptJob = {
  id: string; company_id: string; email_id: string; attachment_id: string;
  sender_email: string | null; email_subject: string | null; file_name: string;
  received_at: string; storage_path: string; attempts: number;
};
type PersistedReceipt = { receipt_id: string; final_status: string; quota_exceeded: boolean; duplicate: boolean };

let timer: NodeJS.Timeout | null = null;
let running = false;

function mapAttachmentStatus(status: string): "approved" | "rejected" | "duplicate" | "quota_exceeded" | "review_required" {
  if (["confirmado", "aprovado", "approved"].includes(status)) return "approved";
  if (status === "duplicate") return "duplicate";
  if (status === "quota_exceeded") return "quota_exceeded";
  if (["em_analise", "suspeito", "pendente"].includes(status)) return "review_required";
  return "rejected";
}

function normalizeParsed(parsed: ParsedAngolaReceipt): Record<string, string | number | null> {
  return {
    bank_code: parsed.bankCode, source_bank_code: parsed.sourceBankCode,
    destination_bank_code: parsed.destinationBankCode, payment_method: parsed.paymentMethod,
    reference: parsed.reference, amount: parsed.amount, transaction_at: parsed.transactionAt,
    destination_iban: parsed.destinationIban, destination_phone: parsed.destinationPhone,
    beneficiary_name: parsed.beneficiaryName, receipt_payer_name: parsed.receiptPayerName,
    originator_name: parsed.originatorName, originator_phone: parsed.originatorPhone,
  };
}

async function markAttachment(job: EmailReceiptJob, status: string, receiptId: string | null, errorMessage: string | null): Promise<void> {
  const { error } = await supabase.from("inbound_email_attachments").update({
    processing_status: status, receipt_id: receiptId, attempts: job.attempts,
    last_error: errorMessage?.slice(0, 1000) ?? null, updated_at: new Date().toISOString(),
  }).eq("company_id", job.company_id).eq("email_id", job.email_id).eq("attachment_id", job.attachment_id);
  if (error) throw new Error(`Could not update inbound attachment state: ${error.message}`);
}

async function processEmailJob(job: EmailReceiptJob): Promise<void> {
  const { data: file, error: downloadError } = await supabase.storage.from(BUCKET).download(job.storage_path);
  if (downloadError || !file) throw new Error(`Could not download persisted PDF: ${downloadError?.message ?? "file missing"}`);
  const buffer = Buffer.from(await file.arrayBuffer());
  const filtered = await filterBankPdf(buffer);

  // The inbound webhook's PAYMENT_PROOF triage is the explicit hand-off to forensics.
  // Do not silently downgrade that hand-off merely because this second pass finds
  // incomplete transaction fields: the forensic engine must record the evidence and
  // decide whether the document is valid, suspicious, rejected or needs review.
  const { data: intake, error: intakeError } = await supabase.from("inbound_email_attachments")
    .select("triage_classification")
    .eq("company_id", job.company_id)
    .eq("email_id", job.email_id)
    .eq("attachment_id", job.attachment_id)
    .maybeSingle();
  if (intakeError) throw new Error(`Could not read inbound triage hand-off: ${intakeError.message}`);
  const wasRoutedToForensics = intake?.triage_classification === "PAYMENT_PROOF";
  const hasReadableText = filtered.text.trim().length >= 20;

  // A clearly non-financial document remains excluded. An unreadable PDF also
  // remains inconclusive. But a readable PDF already routed as PAYMENT_PROOF
  // must reach auditReceipt even when structural fields are incomplete.
  if (filtered.classification === "NON_FINANCIAL_DOCUMENT") {
    await markAttachment(job, "ignored_non_financial", null, null);
    console.info("[KUVIKA-EMAIL] Non-financial PDF ignored without receipt/quota", {
      companyId: job.company_id, emailId: job.email_id, attachmentId: job.attachment_id, reason: filtered.reason,
    });
    return;
  }
  if (filtered.classification === "INCONCLUSIVE_DOCUMENT" && (!wasRoutedToForensics || !hasReadableText)) {
    await markAttachment(job, "inconclusive", null, filtered.reason);
    console.info("[KUVIKA-EMAIL] Inconclusive PDF retained in technical email history without receipt/quota", {
      companyId: job.company_id, emailId: job.email_id, attachmentId: job.attachment_id, reason: filtered.reason,
    });
    return;
  }
  if (filtered.classification === "INCONCLUSIVE_DOCUMENT" && wasRoutedToForensics) {
    console.info("[KUVIKA-EMAIL] Preserving PAYMENT_PROOF hand-off; incomplete structure will be decided by forensic audit", {
      companyId: job.company_id, emailId: job.email_id, attachmentId: job.attachment_id, reason: filtered.reason,
    });
  }

  const extractedText = filtered.text;
  const parsed = parseAngolaBankReceipt(extractedText);
  const audit = await auditReceipt(buffer, extractedText, job.company_id, parsed);
  const { data, error } = await supabase.rpc("persist_email_receipt", {
    p_company_id: job.company_id, p_email_id: job.email_id, p_attachment_id: job.attachment_id,
    p_sender_email: job.sender_email, p_email_subject: job.email_subject,
    p_file_path: job.storage_path, p_file_name: job.file_name, p_file_size_bytes: buffer.length,
    p_received_at: job.received_at, p_parsed: normalizeParsed(parsed), p_audit: audit,
    p_keyword_count: filtered.keywordCount,
  });
  if (error) throw new Error(`Atomic email receipt persistence failed: ${error.message}`);
  const persisted = (Array.isArray(data) ? data[0] : data) as PersistedReceipt | undefined;
  if (!persisted?.receipt_id || !persisted.final_status) throw new Error("persist_email_receipt returned an incomplete result.");

  await markAttachment(job, mapAttachmentStatus(persisted.final_status), persisted.receipt_id, null);
  console.info("[KUVIKA-EMAIL] Payment proof audited", {
    companyId: job.company_id, emailId: job.email_id, attachmentId: job.attachment_id,
    receiptId: persisted.receipt_id, status: persisted.final_status,
    duplicate: persisted.duplicate, quotaExceeded: persisted.quota_exceeded,
  });
}

async function claimOne(): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_email_receipt_processing_job", { p_worker_id: WORKER_ID, p_lease_seconds: 240 });
  if (error) throw new Error(`Could not claim email receipt job: ${error.message}`);
  const job = Array.isArray(data) ? data[0] as EmailReceiptJob | undefined : undefined;
  if (!job) return false;
  try {
    await markAttachment(job, "processing", null, null);
    await processEmailJob(job);
    const { data: completed, error: completeError } = await supabase.rpc("complete_email_receipt_processing_job", {
      p_job_id: job.id, p_worker_id: WORKER_ID,
    });
    if (completeError || completed !== true) throw new Error(`Could not complete email receipt job: ${completeError?.message ?? "lease lost"}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown email receipt processing failure.";
    try { await markAttachment(job, "failed", null, message); }
    catch (markError) { console.error("[KUVIKA-EMAIL] Could not persist failed attachment status", { jobId: job.id, error: markError }); }
    const { error: failError } = await supabase.rpc("fail_email_receipt_processing_job", {
      p_job_id: job.id, p_worker_id: WORKER_ID, p_error: message,
    });
    if (failError) console.error("[KUVIKA-EMAIL] Could not schedule email receipt retry", { jobId: job.id, error: failError });
    console.error("[KUVIKA-EMAIL] Attachment processing failed", {
      companyId: job.company_id, emailId: job.email_id, attachmentId: job.attachment_id, attempts: job.attempts, error: message,
    });
  }
  return true;
}
async function poll(): Promise<void> {
  if (running) return;
  running = true;
  try {
    let processed = 0;
    while (processed < MAX_BATCH_SIZE) { if (!await claimOne()) break; processed += 1; }
  } catch (error) { console.error("[KUVIKA-EMAIL] Email worker poll failed; it will retry", error); }
  finally { running = false; }
}
export function startEmailReceiptWorker(): void {
  if (process.env.EMAIL_RECEIPT_WORKER_ENABLED !== "true") {
    console.info("[KUVIKA-EMAIL] Email receipt worker is disabled; set EMAIL_RECEIPT_WORKER_ENABLED=true only after controlled tests pass.");
    return;
  }
  if (timer) return;
  timer = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
  timer.unref?.(); void poll();
  console.info("[KUVIKA-EMAIL] Inbound email receipt worker started", { workerId: WORKER_ID });
}
export function stopEmailReceiptWorker(): void { if (timer) clearInterval(timer); timer = null; }
