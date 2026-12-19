import type { WASocket } from "@whiskeysockets/baileys";
import type { AuditResult, ReceiptContext } from "../types/receipt.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
function cleanName(value: string | null): string {
  const cleaned = (value ?? "").replace(/[^\p{L}\p{M}' -]/gu, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Cliente";
  return cleaned.split(" ").slice(0, 2).join(" ");
}

export async function sendReceiptReply(socket: WASocket, context: ReceiptContext, audit: AuditResult): Promise<void> {
  const cliente = cleanName(audit.parsed.originatorName ?? context.pushName);
  let message: string;
  if (audit.status === "aprovado") {
    const valor = audit.parsed.amount === null ? "não identificado" : `${audit.parsed.amount.toLocaleString("pt-PT")} Kz`;
    const referencia = audit.parsed.reference ?? "não identificada";
    message = `Olá, ${cliente}. Recebemos o teu comprovativo. O documento passou nas verificações automáticas da Kuvika.\nBanco: ${audit.parsed.bankName}\nValor identificado: ${valor}\nReferência: ${referencia}\nO registo segue para confirmação. Esta mensagem não representa confirmação de crédito bancário.`;
  } else if (audit.status === "fraude") {
    message = `Olá, ${cliente}. Não foi possível aceitar automaticamente este documento. Por segurança, envia por favor o comprovativo oficial emitido pela aplicação ou instituição bancária.`;
  } else {
    message = `Olá, ${cliente}. Recebemos o documento e ele ficou pendente de análise pela equipa Kuvika. Entraremos em contacto após a revisão.`;
  }
  try {
    await socket.sendPresenceUpdate("composing", context.remoteJid);
    await delay(2_000);
    await socket.sendMessage(context.remoteJid, { text: message });
  } finally {
    await socket.sendPresenceUpdate("paused", context.remoteJid).catch(() => undefined);
  }
}
