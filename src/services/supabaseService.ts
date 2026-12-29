import { supabase } from "../config/supabase.js";
import type { AuditResult, ReceiptContext } from "../types/receipt.js";

const BUCKET = "kuvika-receipts";

function isOrganizationPayer(value: string | null): boolean {
  if (!value) return false;
  return /\\b(?:LDA|S\\.?\\s*A\\.?|LIMITADA|EMPRESA|INSTITUTO|MINIST[ÉE]RIO|ASSOCIA[CÇ][AÃ]O|COOPERATIVA|FUNDA[CÇ][AÃ]O|GRUPO|COM[ÉE]RCIO|SERVI[CÇ]OS)\\b/i.test(value);
}

function addBusinessDays(value: string, days: number): string {
  const date = new Date(value);
  let added = 0;
  while (added < days) {
    date.setUTCDate(date.getUTCDate() + 1);
    const weekday = date.getUTCDay();
    if (weekday !== 0 && weekday !== 6) added += 1;
  }
  return date.toISOString();
}

function compensationDecision(audit: AuditResult) {
  if (audit.status !== "aprovado") {
    return { status: "unknown" as const, from: null, until: null };
  }
  const source = audit.parsed.sourceBankCode ?? null;
  const destination = audit.parsed.destinationBankCode ?? audit.parsed.bankCode ?? null;
  if (audit.parsed.paymentMethod === "multicaixa_express" || source === "MCX" || destination === "MCX") {
    return { status: "not_applicable" as const, from: null, until: null };
  }
  if (!source || !destination || source === "OUTRO" || destination === "OUTRO") {
    return { status: "unknown" as const, from: null, until: null };
  }
  if (source === destination) {
    return { status: "not_applicable" as const, from: null, until: null };
  }
  const base = audit.parsed.transactionAt ?? audit.certificate.checked_at;
  return {
    status: "pending_compensation" as const,
    from: addBusinessDays(base, 1),
    until: addBusinessDays(base, 2),
  };
}

export async function persistReceipt(
  buffer: Buffer,
  context: ReceiptContext,
  audit: AuditResult,
  keywordCount: number,
): Promise<{ id: string; duplicate: boolean; duplicateReference: string | null }> {
  const { data: existing, error: lookupError } = await supabase.from("receipts")
    .select("id,status,metadata_analysis")
    .eq("company_id", context.empresaId)
    .eq("whatsapp_message_id", context.messageId)
    .maybeSingle();
  if (lookupError) throw new Error(`Falha ao verificar idempotência do comprovativo: ${lookupError.message}`);
  if (existing?.id) {
    const existingMetadata = existing.metadata_analysis && typeof existing.metadata_analysis === "object"
      ? existing.metadata_analysis as Record<string, unknown> : {};
    return {
      id: String(existing.id),
      duplicate: existing.status === "duplicate",
      duplicateReference: typeof existingMetadata.duplicate_reference === "string"
        ? existingMetadata.duplicate_reference : null,
    };
  }

  const reference = audit.parsed.reference?.trim() || null;
  let duplicateMatch: { id: string; reference: string | null; reason: "sha256" | "bank_reference" } | null = null;
  if (audit.sha256) {
    const { data: duplicateByHash, error: hashLookupError } = await supabase.from("receipts")
      .select("id,reference")
      .eq("company_id", context.empresaId)
      .eq("file_sha256", audit.sha256)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (hashLookupError) throw new Error(`Falha ao verificar duplicidade documental: ${hashLookupError.message}`);
    if (duplicateByHash?.id) {
      duplicateMatch = { id: String(duplicateByHash.id), reference: duplicateByHash.reference ?? null, reason: "sha256" };
    }
  }

  if (!duplicateMatch && reference) {
    const { data: duplicateByReference, error: referenceLookupError } = await supabase.from("receipts")
      .select("id,reference")
      .eq("company_id", context.empresaId)
      .eq("bank_code", audit.parsed.bankCode)
      .eq("reference", reference)
      .maybeSingle();
    if (referenceLookupError) throw new Error(`Falha ao verificar referência bancária duplicada: ${referenceLookupError.message}`);
    if (duplicateByReference?.id) {
      duplicateMatch = { id: String(duplicateByReference.id), reference: duplicateByReference.reference ?? reference, reason: "bank_reference" };
    }
  }
  const isDuplicate = duplicateMatch !== null;
  const duplicateReference = duplicateMatch?.reference ?? reference;

  const safeMessageId = context.messageId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
  const path = `${context.empresaId}/whatsapp/${safeMessageId}.pdf`;
  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(path, buffer, {
    contentType: "application/pdf", upsert: false, cacheControl: "3600",
  });
  if (uploadError && !/already exists|duplicate/i.test(uploadError.message)) {
    throw new Error(`Falha no upload do comprovativo: ${uploadError.message}`);
  }

  const isForBankVerification = audit.status === "verificacao_bancaria";
  const dbStatus = isDuplicate ? "duplicate"
    : audit.status === "aprovado" ? "confirmado"
      : audit.status === "fraude" ? "fraude" : audit.status === "rejeitado" ? "rejeitado"
        : isForBankVerification ? "em_analise" : "suspeito";
  const compensation = compensationDecision(audit);
  const { data, error } = await supabase.from("receipts").insert({
    company_id: context.empresaId,
    source: "whatsapp",
    customer_name: audit.parsed.receiptPayerName ?? (context.pushName ? `${context.pushName} (via WhatsApp)` : null),
    customer_phone: context.remoteJid,
    bank_code: audit.parsed.bankCode,
    source_bank_code: audit.parsed.sourceBankCode ?? null,
    destination_bank_code: audit.parsed.destinationBankCode ?? null,
    compensation_status: compensation.status,
    estimated_settlement_from: compensation.from,
    estimated_settlement_until: compensation.until,
    payment_method: audit.parsed.paymentMethod,
    reference: isDuplicate ? null : audit.parsed.reference,
    amount: audit.parsed.amount,
    currency_code: "AOA",
    transaction_at: audit.parsed.transactionAt,
    received_at: context.receivedAt,
    verified_at: !isDuplicate && audit.status === "aprovado" ? audit.certificate.checked_at : null,
    status: dbStatus,
    reconciliation_status: !isDuplicate && (audit.status === "aprovado" || isForBankVerification) ? "awaiting_statement" : "por_conciliar",
    file_path: path,
    file_name: context.fileName.slice(0, 255),
    mime_type: "application/pdf",
    file_sha256: audit.sha256,
    fraud_score: audit.score,
    score_autenticidade: audit.score,
    sinais_auditoria: audit.certificate.signals,
    template_banco: audit.parsed.bankCode,
    feedback_humano: null,
    auto_approved: !isDuplicate && audit.status === "aprovado",
    metadata_analysis: {
      ...(isDuplicate ? {
        duplicate_detected: true,
        duplicate_reference: duplicateReference,
        duplicate_of_receipt_id: duplicateMatch?.id ?? null,
        duplicate_reason: duplicateMatch?.reason ?? "unknown",
      } : {}),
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
        compensation_status: compensation.status,
        compensation_estimate: compensation.from && compensation.until
          ? { from: compensation.from, until: compensation.until, calendar_note: "Estimativa de 1 a 2 dias úteis; feriados e horários bancários não considerados." }
          : null,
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
    originator_name: audit.parsed.receiptPayerName ?? audit.parsed.originatorName,
    originator_phone: audit.parsed.originatorPhone,
    categoria_pagamento: null,
    aguardando_classificacao: !isDuplicate && audit.status === "aprovado",
    is_organizacao: isOrganizationPayer(audit.parsed.receiptPayerName ?? audit.parsed.originatorName ?? context.pushName),
  }).select("id").single();

  if (error) {
    if (/duplicate key|unique constraint/i.test(error.message)) {
      const { data: duplicateByReference, error: duplicateLookupError } = reference
        ? await supabase.from("receipts").select("id,reference")
            .eq("company_id", context.empresaId)
            .eq("bank_code", audit.parsed.bankCode)
            .eq("reference", reference)
            .maybeSingle()
        : { data: null, error: null };
      if (duplicateLookupError) {
        console.error("[KUVIKA-RECEIPT] Falha ao resolver conflito de referência duplicada", duplicateLookupError);
      }
      if (duplicateByReference?.id) {
        const { error: cleanupError } = await supabase.storage.from(BUCKET).remove([path]);
        if (cleanupError) console.error("[KUVIKA-STORAGE] Falha ao remover cópia de comprovativo duplicado", cleanupError);
        return { id: String(duplicateByReference.id), duplicate: true, duplicateReference: duplicateByReference.reference ?? reference };
      }
    }
    const { error: cleanupError } = await supabase.storage.from(BUCKET).remove([path]);
    if (cleanupError) console.error("[KUVIKA-STORAGE] Falha ao compensar upload após erro de DB", cleanupError);
    throw new Error(`Falha ao registar comprovativo no Supabase: ${error.message}`);
  }

  if (!isDuplicate && audit.status === "aprovado") {
    const { error: previousPendingError } = await supabase.from("receipts")
      .update({ aguardando_classificacao: false })
      .eq("company_id", context.empresaId)
      .eq("whatsapp_remote_jid", context.remoteJid)
      .eq("aguardando_classificacao", true)
      .neq("id", data.id);
    if (previousPendingError) {
      console.error("[KUVIKA-RECEIPT] Não foi possível encerrar a classificação pendente anterior", {
        empresaId: context.empresaId, receiptId: data.id, error: previousPendingError,
      });
    }
  }

  const eventType = isDuplicate ? "receipt_duplicate"
    : audit.status === "aprovado" ? "receipt_approved"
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
    description: isDuplicate
      ? "Novo PDF analisado pelo motor forense e identificado como duplicado; o documento original foi preservado sem criar um segundo pagamento."
      : audit.status === "aprovado"
        ? compensation.status === "pending_compensation"
        ? "Autenticidade documental confirmada. Transferência interbancária aguarda compensação estimada; conciliação com extracto permanece independente."
        : "Comprovativo confirmado após validação documental; conciliação com extracto permanece independente."
      : isForBankVerification
        ? "Verificações forenses estruturais concluídas com 100/100. A confirmação bancária do movimento ainda está pendente; nenhum pagamento foi marcado como confirmado."
        : audit.status === "fraude"
          ? "Comprovativo bloqueado por veto de segurança."
          : audit.status === "rejeitado"
            ? audit.certificate.warnings.includes("Comprovativo emitido há mais de 48 horas")
              ? "Comprovativo rejeitado automaticamente: Comprovativo emitido há mais de 48 horas."
              : `Comprovativo rejeitado automaticamente: score forense ${audit.score}/100, abaixo do mínimo de 100/100.`
            : "Comprovativo recebido e encaminhado para revisão técnica.",
    metadata: {
      receipt_id: data.id, score: audit.score, status: isDuplicate ? "duplicate" : audit.status,
      forensic_status: audit.status, compensation_status: compensation.status,
      ...(isDuplicate ? {
        source: "whatsapp",
        whatsapp_message_id: context.messageId,
        duplicate_reference: duplicateReference,
        duplicate_of_receipt_id: duplicateMatch?.id ?? null,
        duplicate_reason: duplicateMatch?.reason ?? "unknown",
      } : {}),
    },
  });
  if (activityError) {
    console.error("[KUVIKA-AUDIT-LOG] Não foi possível registar a actividade do comprovativo", {
      empresaId: context.empresaId, receiptId: data.id, error: activityError,
    });
  }
  return { id: String(data.id), duplicate: isDuplicate, duplicateReference: isDuplicate ? duplicateReference : null };
}
