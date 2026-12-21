import type { WASocket } from "@whiskeysockets/baileys";
import type { AuditResult, ReceiptContext } from "../types/receipt.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function cleanName(value: string | null): string {
  const cleaned = (value ?? "").replace(/[^A-Za-zÀ-ÿ' -]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Cliente";
  const parts = cleaned.split(" ");
  return parts.length > 2 ? parts[0] + " " + parts[parts.length - 1] : parts.join(" ");
}

function formatAmount(amount: number | null): string {
  return amount === null ? "não identificado" : amount.toLocaleString("pt-PT");
}

export async function sendHumanizedWhatsAppMessage(socket: WASocket, jid: string, text: string): Promise<void> {
  const typingMs = Math.min(6_000, Math.max(2_000, text.length * 45));
  try {
    await socket.sendPresenceUpdate("composing", jid);
    await delay(typingMs);
    await socket.sendMessage(jid, { text });
  } finally {
    await socket.sendPresenceUpdate("paused", jid).catch(() => undefined);
  }
}

export async function sendReceiptReply(socket: WASocket, context: ReceiptContext, audit: AuditResult): Promise<void> {
  const cliente = cleanName(audit.parsed.originatorName ?? context.pushName);
  const valor = formatAmount(audit.parsed.amount);
  const referencia = audit.parsed.reference ?? "não identificada";
  const expired = audit.certificate.warnings.includes("Comprovativo emitido há mais de 48 horas");
  let message: string;
  if (audit.status === "aprovado") {
    message = [
      "✅ *Comprovativo validado com sucesso!*",
      "",
      "Olá, *" + cliente + "*! Recebemos e validámos o teu comprovativo no valor de *" + valor + " Kz* (Ref: `" + referencia + "`).",
      "",
      "O teu pagamento foi registado e o teu atendimento já está a ser processado. Obrigado pela preferência!",
    ].join("\n");
  } else if (expired) {
    message = [
      "⚠️ *Comprovativo fora do prazo de aceitação (48h).*",
      "",
      "Olá! O comprovativo enviado foi emitido há mais de 48 horas e não pôde ser validado por este canal.",
      "",
      "Caso este pagamento seja referente a um pedido recente, por favor envie o comprovativo atualizado ou entre em contacto com o nosso atendimento.",
    ].join("\n");
  } else {
    message = [
      "⚠️ *Não foi possível validar o comprovativo enviado.*",
      "",
      "Olá! O ficheiro enviado não pôde ser aceite pelo nosso sistema de validação documental.",
      "",
      "Por favor, envie o *comprovativo original em PDF* exportado diretamente da aplicação *Multicaixa Express* ou do seu *Internet Banking* (sem edições ou capturas de ecrã).",
    ].join("\n");
  }
  await socket.readMessages([{ remoteJid: context.remoteJid, id: context.messageId, fromMe: false }]);
  await delay(12_000);
  await sendHumanizedWhatsAppMessage(socket, context.remoteJid, message);
}
