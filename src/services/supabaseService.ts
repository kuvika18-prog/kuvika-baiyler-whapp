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

  const isForBankVerification = audit.status === "verificacao_bancaria";
  const dbStatus = audit.status === "aprovado" ? "confirmado"
    : audit.status === "fraude" ? "fraude" : audit.status === "rejeitado" ? "rejeitado"
      : isForBankVerification ? "em_analise" : "suspeito";
  const { data, error } = await supabase.from("receipts").insert({
    company_id: context.empresaId,
    source: "whatsapp",
    customer_name: audit.parsed.receiptPayerName ?? (context.pushName ? `${context.pushName} (via WhatsApp)` : null),
    customer_phone: context.remoteJid,
    bank_code: audit.parsed.bankCode,
    payment_method: audit.parsed.paymentMethod,
    reference: audit.parsed.reference,
    amount: audit.parsed.amount,
    currency_code: "AOA",
    transaction_at: audit.parsed.transactionAt,
    received_at: context.receivedAt,
    // Registar o instante da decisão automática; received_at é apenas o instante de recepção.
    verified_at: audit.status === "aprovado" ? audit.certificate.checked_at : null,
    status: dbStatus,
    reconciliation_status: audit.status === "aprovado" || isForBankVerification ? "awaiting_statement" : "por_conciliar",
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
      receipt_payer_name: audit.parsed.receiptPayerName,
      whatsapp_sender_name: context.pushName,
      automatic_decision: {
        status: audit.status,
        risk: audit.certificate.score === null ? null : 100 - audit.certificate.score,
        veto_reason: audit.certificate.signals.find((signal) => signal.veto === true)?.evidencia ?? null,
        decided_at: audit.certificate.checked_at,
        bank_confirmation_required: isForBankVerification,
        decision_reason: audit.certificate.warnings.find((warning) => warning === "Comprovativo emitido há mais de 48 horas") ?? null,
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
    receipt_payer_name: audit.parsed.receiptPayerName,
    whatsapp_sender_name: context.pushName,
    originator_name: audit.parsed.receiptPayerName,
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
      : audit.status === "rejeitado" ? "receipt_rejected"
      : isForBankVerification ? "receipt_verification_pending"
        : audit.status === "revisao_manual" || audit.status === "talao_antigo"
          ? "receipt_review_required" : "receipt_received";
  const { error: activityError } = await supabase.from("audit_logs").insert({
    company_id: context.empresaId,
    event_type: eventType,
    entity_type: "receipt",
    entity_id: data.id,
    description: audit.status === "aprovado"
      ? "Comprovativo confirmado após validação de confiança; conciliação do extrato permanece pendente."
      : isForBankVerification
        ? "Verificações forenses estruturais concluídas com 100/100. A confirmação bancária do movimento ainda está pendente; nenhum pagamento foi marcado como confirmado."
        : audit.status === "fraude"
          ? "Comprovativo bloqueado por veto de segurança."
          : audit.status === "rejeitado"
            ? audit.certificate.warnings.includes("Comprovativo emitido há mais de 48 horas")
              ? "Comprovativo rejeitado automaticamente: Comprovativo emitido há mais de 48 horas."
              : `Comprovativo rejeitado automaticamente: score forense ${audit.score}/100, abaixo do mínimo de 100/100.`
            : "Comprovativo recebido e encaminhado para revisão técnica." ,
    metadata: { receipt_id: data.id, score: audit.score, status: audit.status },
  });
  if (activityError) {
    console.error("[KUVIKA-AUDIT-LOG] Não foi possível registar a actividade do comprovativo", {
      empresaId: context.empresaId, receiptId: data.id, error: activityError,
    });
  }
  return String(data.id);
}
