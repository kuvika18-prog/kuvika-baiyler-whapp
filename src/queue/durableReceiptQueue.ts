import { randomUUID } from "node:crypto";
import type { WASocket } from "@whiskeysockets/baileys";
import { supabase } from "../config/supabase.js";
import { filterBankPdf } from "../filters/documentFilter.js";
import { parseAngolaBankReceipt } from "../parsers/angolaBankParser.js";
import { auditReceipt } from "../parsers/fraudDetector.js";
import { persistReceipt } from "../services/supabaseService.js";
import { sendHumanizedWhatsAppMessage, sendReceiptCategoryPrompt, sendReceiptReply } from "../whatsapp/replyService.js";
import type { ReceiptContext } from "../types/receipt.js";

const BUCKET = "kuvika-receipts";
const WORKER_ID = `receipt-worker-${process.env.RAILWAY_REPLICA_ID ?? process.env.HOSTNAME ?? "local"}-${randomUUID()}`;
const activeSockets = new Map<string, WASocket>();
let workerTimer: NodeJS.Timeout | null = null;
let workerRunning = false;

type ReceiptJob = {
  id: string;
  company_id: string;
  whatsapp_message_id: string;
  remote_jid: string;
  push_name: string | null;
  file_name: string;
  received_at: string;
  storage_path: string;
  attempts: number;
};

export async function enqueueReceipt(buffer: Buffer, context: ReceiptContext, socket: WASocket): Promise<void> {
  if (!buffer.length) throw new Error("O comprovativo recebido está vazio.");
  const safeMessageId = context.messageId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120);
  const storagePath = `${context.empresaId}/whatsapp-inbox/${safeMessageId}.pdf`;

  const { error: uploadError } = await supabase.storage.from(BUCKET).upload(storagePath, buffer, {
    contentType: "application/pdf",
    upsert: true,
    cacheControl: "3600",
  });
  if (uploadError) throw new Error(`Não foi possível guardar o PDF para processamento: ${uploadError.message}`);

  const { data: jobId, error } = await supabase.rpc("enqueue_receipt_processing_job", {
    p_company_id: context.empresaId,
    p_message_id: context.messageId,
    p_remote_jid: context.remoteJid,
    p_push_name: context.pushName,
    p_file_name: context.fileName.slice(0, 255),
    p_received_at: context.receivedAt,
    p_storage_path: storagePath,
  });
  if (error || !jobId) {
    throw new Error(`Não foi possível registar o trabalho documental persistente: ${error?.message ?? "ID ausente"}`);
  }
  // A replay after a completed job must not leave a new orphaned inbox object.
  const { data: existingReceipt } = await supabase.from("receipts").select("id")
    .eq("company_id", context.empresaId).eq("whatsapp_message_id", context.messageId).maybeSingle();
  if (existingReceipt?.id) {
    await supabase.storage.from(BUCKET).remove([storagePath]);
    return;
  }
  activeSockets.set(context.empresaId, socket);
  console.info("[KUVIKA-QUEUE] Comprovativo aceite na fila persistente", {
    empresaId: context.empresaId, messageId: context.messageId, jobId,
  });
}

async function processJob(job: ReceiptJob): Promise<void> {
  const { data: file, error: downloadError } = await supabase.storage.from(BUCKET).download(job.storage_path);
  if (downloadError || !file) throw new Error(`Falha ao recuperar PDF persistido: ${downloadError?.message ?? "ficheiro ausente"}`);
  const buffer = Buffer.from(await file.arrayBuffer());
  const context: ReceiptContext = {
    empresaId: job.company_id,
    remoteJid: job.remote_jid,
    messageId: job.whatsapp_message_id,
    pushName: job.push_name,
    fileName: job.file_name,
    receivedAt: job.received_at,
  };

  const filtered = await filterBankPdf(buffer);
  if (!filtered.accepted || filtered.text === undefined) {
    console.info("[KUVIKA-FILTER] Documento descartado antes da auditoria", {
      empresaId: context.empresaId, messageId: context.messageId,
      reason: filtered.reason, keywordCount: filtered.keywordCount,
    });
    const socket = activeSockets.get(context.empresaId);
    if (socket) {
      await new Promise((resolve) => setTimeout(resolve, 12_000));
      await sendHumanizedWhatsAppMessage(socket, context.remoteJid, [
        "⚠️ *Não foi possível validar o comprovativo enviado.*",
        "",
        "Olá! O ficheiro enviado não pôde ser aceite pelo nosso sistema de validação documental.",
        "",
        "Por favor, envie o *comprovativo original em PDF* exportado diretamente da aplicação *Multicaixa Express* ou do seu *Internet Banking* (sem edições ou capturas de ecrã).",
      ].join("\n"));
    }
    return;
  }

  const parsed = parseAngolaBankReceipt(filtered.text);
  const audit = await auditReceipt(buffer, filtered.text, context.empresaId, parsed);
  const receiptId = await persistReceipt(buffer, context, audit, filtered.keywordCount);
  console.info("[KUVIKA-RECEIPT] Auditoria persistida", {
    empresaId: context.empresaId, receiptId, messageId: context.messageId,
    status: audit.status, score: audit.score,
  });

  const socket = activeSockets.get(context.empresaId);
  if (!socket) {
    throw new Error("Sessão WhatsApp indisponível para enviar a decisão final ao cliente.");
  }
  // Let delivery errors bubble to the durable queue so the job is retried.
  await sendReceiptReply(socket, context, audit);
  const { error: replyStatusError } = await supabase.from("receipts").update({
    whatsapp_reply_status: "sent",
    whatsapp_reply_error: null,
    whatsapp_replied_at: new Date().toISOString(),
  }).eq("id", receiptId).eq("company_id", context.empresaId);
  if (replyStatusError) {
    console.error("[KUVIKA-WHATSAPP] Resposta enviada, mas não foi possível registar o estado de entrega", {
      empresaId: context.empresaId, receiptId, error: replyStatusError,
    });
  }
}

async function claimAndProcessOne(): Promise<boolean> {
  const { data, error } = await supabase.rpc("claim_receipt_processing_job", {
    p_worker_id: WORKER_ID,
    p_lease_seconds: 180,
  });
  if (error) throw new Error(`Falha ao reclamar trabalho documental: ${error.message}`);
  const job = Array.isArray(data) ? data[0] as ReceiptJob | undefined : undefined;
  if (!job) return false;

  try {
    await processJob(job);
    const { error: completeError } = await supabase.rpc("complete_receipt_processing_job", {
      p_job_id: job.id,
      p_worker_id: WORKER_ID,
    });
    if (completeError) throw new Error(`Falha ao concluir trabalho documental: ${completeError.message}`);
    await supabase.storage.from(BUCKET).remove([job.storage_path]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha desconhecida no processamento.";
    const { error: failError } = await supabase.rpc("fail_receipt_processing_job", {
      p_job_id: job.id,
      p_worker_id: WORKER_ID,
      p_error: message,
    });
    if (failError) {
      console.error("[KUVIKA-QUEUE] Falha ao reagendar trabalho documental", { jobId: job.id, failError });
    }
    console.error("[KUVIKA-QUEUE] Trabalho documental falhou e foi encaminhado para retry/DLQ", {
      empresaId: job.company_id, messageId: job.whatsapp_message_id, jobId: job.id,
      attempt: job.attempts, error,
    });
  }
  return true;
}

async function poll(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;
  try {
    let processed = 0;
    while (processed < 3) {
      const found = await claimAndProcessOne();
      if (!found) break;
      processed += 1;
    }
  } catch (error) {
    console.error("[KUVIKA-QUEUE] Worker persistente indisponível; tentará novamente", error);
  } finally {
    workerRunning = false;
  }
}

export function startReceiptWorker(): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => { void poll(); }, 1_000);
  workerTimer.unref?.();
  void poll();
  console.info("[KUVIKA-QUEUE] Worker de comprovativos persistente iniciado", { workerId: WORKER_ID });
}

export function stopReceiptWorker(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}
