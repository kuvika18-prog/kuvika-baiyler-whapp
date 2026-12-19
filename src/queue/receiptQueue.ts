import PQueue from "p-queue";
import type { WASocket } from "@whiskeysockets/baileys";
import { filterBankPdf } from "../filters/documentFilter.js";
import { parseAngolaBankReceipt } from "../parsers/angolaBankParser.js";
import { auditReceipt } from "../parsers/fraudDetector.js";
import { persistReceipt } from "../services/supabaseService.js";
import { sendReceiptReply } from "../whatsapp/replyService.js";
import type { ReceiptContext } from "../types/receipt.js";

const globalQueue = new PQueue({ concurrency: 3 });
const persistenceQueue = new PQueue({ concurrency: 1 });
const companyQueues = new Map<string, PQueue>();

function companyQueue(empresaId: string): PQueue {
  let queue = companyQueues.get(empresaId);
  if (!queue) {
    queue = new PQueue({ concurrency: 3 });
    companyQueues.set(empresaId, queue);
  }
  return queue;
}

export async function enqueueReceipt(buffer: Buffer, context: ReceiptContext, socket: WASocket): Promise<void> {
  const tenantQueue = companyQueue(context.empresaId);
  await tenantQueue.add(async () => globalQueue.add(async () => {
    let workingBuffer: Buffer | null = buffer;
    try {
      if (!workingBuffer) throw new Error("Buffer do documento indisponível.");
      const filtered = await filterBankPdf(workingBuffer);
      if (!filtered.accepted || filtered.text === undefined) {
        console.info("[KUVIKA-FILTER] Documento descartado antes do Storage", {
          empresaId: context.empresaId, messageId: context.messageId, reason: filtered.reason, keywordCount: filtered.keywordCount,
        });
        return;
      }
      const parsed = parseAngolaBankReceipt(filtered.text);
      const saved = await persistenceQueue.add(async () => {
        const audit = await auditReceipt(workingBuffer as Buffer, filtered.text as string, context.empresaId, parsed);
        const receiptId = await persistReceipt(workingBuffer as Buffer, context, audit, filtered.keywordCount);
        return { audit, receiptId };
      });
      if (!saved) throw new Error("A fila de persistência não devolveu o resultado da auditoria.");
      console.info("[KUVIKA-RECEIPT] Auditoria persistida", {
        empresaId: context.empresaId, receiptId: saved.receiptId, messageId: context.messageId,
        status: saved.audit.status, score: saved.audit.score,
      });
      await sendReceiptReply(socket, context, saved.audit);
    } catch (error) {
      console.error("[KUVIKA-QUEUE] Falha no processamento do comprovativo", {
        empresaId: context.empresaId, messageId: context.messageId, error,
      });
      try {
        await socket.sendMessage(context.remoteJid, {
          text: "Recebemos o documento, mas ocorreu uma falha técnica durante o processamento. A equipa Kuvika irá verificar. Por favor, não envie novamente até receber orientação.",
        });
      } catch (replyError) {
        console.error("[KUVIKA-QUEUE] Falha ao enviar aviso de processamento", {
          empresaId: context.empresaId, messageId: context.messageId, error: replyError,
        });
      }
    } finally {
      workingBuffer = null;
    }
  }));
  if (tenantQueue.size === 0 && tenantQueue.pending === 0) companyQueues.delete(context.empresaId);
}
