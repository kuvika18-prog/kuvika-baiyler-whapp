import { supabase } from "../config/supabase.js";
import type { AuditResult, ReceiptContext } from "../types/receipt.js";

const BUCKET = "kuvika-receipts";

export async function persistReceipt(buffer: Buffer, context: ReceiptContext, audit: AuditResult, keywordCount: number): Promise<string> {
  const { data: existing, error: lookupError } = await supabase.from("receipts")
    .select("id")
    .eq("company_id", context.empresaId)
    .eq("whatsapp_message_id", context.messageId)
    .maybeSingle();
  if (lookupError) throw new Error(`Falha ao verificar idempotência do comprovativo: ${lookupError.message}`);
  if (existing?.id) return String(existing.id);

  const safeMessageId = context.messageId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
  const path = `${context.empresaId}/whatsapp/${safeMessageId}.pdf`;
  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, buffer, {
    contentType: "application/pdf", upsert: false, cacheControl: "3600",
  });
  if (uploadError && !/already exists|duplicate/i.test(uploadError.message)) {
    throw new Error(`Falha no upload do comprovativo: ${uploadError.message}`);
  }

  // Persist the automatic forensic decision using the status vocabulary
  // consumed by the dashboard. "em_analise" is reserved for pending review.
  const dbStatus = audit.status === "aprovado" ? "confirmado"
    : audit.status === "fraude" ? "fraude" : "suspeito";
  const { data, error } = await supabase.from("receipts").insert({
    company_id: context.empresaId,
    source: "whatsapp",
    customer_name: audit.parsed.originatorName ?? context.pushName,
    // Keep the WhatsApp sender separate from the payer phone extracted from the PDF.
    customer_phone: context.remoteJid,
    bank_code: audit.parsed.bankCode,
    payment_method: audit.parsed.paymentMethod,
    reference: audit.parsed.reference,
    amount: audit.parsed.amount,
    currency_code: "AOA",
    transaction_at: audit.parsed.transactionAt,
    received_at: context.receivedAt,
    status: dbStatus,
    reconciliation_status: audit.status === "aprovado" ? "awaiting_statement" : "por_conciliar",
    file_path: path,
    file_name: context.fileName.slice(0, 255),
    mime_type: "application/pdf",
    file_sha256: audit.sha256,
    fraud_score: audit.score,
    score_autenticidade: audit.score,
    sinais_auditoria: audit.certificate.signals,
    template_banco: audit.parsed.bankCode,
    feedback_humano: null,
    auto_approved: audit.status === "aprovado",
    metadata_analysis: {
      producer: audit.metadata.producer,
      creator: audit.metadata.creator,
      author: audit.metadata.author,
      creation_date: audit.metadata.creationDate?.toISOString() ?? null,
      modification_date: audit.metadata.modificationDate?.toISOString() ?? null,
      keyword_count: keywordCount,
      extracted_reference: audit.parsed.reference,
      destination_phone: audit.parsed.destinationPhone,
      beneficiary_name: audit.parsed.beneficiaryName,
      automatic_decision: {
        status: audit.status,
        risk: audit.certificate.score === null ? null : 100 - audit.certificate.score,
        veto_reason: audit.certificate.signals.find((signal) => signal.veto === true)?.evidencia ?? null,
        decided_at: audit.certificate.checked_at,
      },
    },
    parser_name: "kuvika-angola-bank-parser-v3",
    certificado_auditoria: audit.certificate,
    whatsapp_message_id: context.messageId,
    whatsapp_remote_jid: context.remoteJid,
    sender_push_name: context.pushName,
    file_size_bytes: buffer.length,
    destination_iban: audit.parsed.destinationIban,
    destination_phone: audit.parsed.destinationPhone,
    beneficiary_name: audit.parsed.beneficiaryName,
    originator_name: audit.parsed.originatorName,
    originator_phone: audit.parsed.originatorPhone,
  }).select("id").single();

  if (error) {
    if (/duplicate key|unique constraint/i.test(error.message)) {
      const { data: duplicate } = await supabase.from("receipts").select("id")
        .eq("company_id", context.empresaId).eq("whatsapp_message_id", context.messageId).maybeSingle();
      if (duplicate?.id) return String(duplicate.id);
    } else {
      const { error: cleanupError } = await supabase.storage.from(BUCKET).remove([path]);
      if (cleanupError) console.error("[KUVIKA-STORAGE] Falha ao compensar upload após erro de DB", cleanupError);
    }
    throw new Error(`Falha ao registar comprovativo no Supabase: ${error.message}`);
  }

  const eventType = audit.status === "aprovado" ? "receipt_approved"
    : audit.status === "fraude" ? "receipt_fraud_detected"
    : audit.status === "revisao_manual" || audit.status === "talao_antigo"
      ? "receipt_review_required" : "receipt_received";
  const { error: activityError } = await supabase.from("audit_logs").insert({
    company_id: context.empresaId,
    event_type: eventType,
    entity_type: "receipt",
    entity_id: data.id,
    description: audit.status === "aprovado"
      ? "Comprovativo aprovado automaticamente na análise forense; a entrada do dinheiro continua sujeita à conciliação bancária."
      : audit.status === "fraude"
        ? "Comprovativo retido pelas verificações automáticas de segurança."
        : audit.status === "talao_antigo"
          ? "Documento íntegro, mas com mais de 48 horas; requer revisão."
          : "Comprovativo recebido e encaminhado para revisão manual.",
    metadata: { receipt_id: data.id, score: audit.score, status: audit.status },
  });
  if (activityError) {
    console.error("[KUVIKA-AUDIT-LOG] Não foi possível registar a actividade do comprovativo", {
      empresaId: context.empresaId, receiptId: data.id, error: activityError,
    });
  }
  return String(data.id);
}
