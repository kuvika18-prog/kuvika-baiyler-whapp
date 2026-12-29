import type { WASocket } from "@whiskeysockets/baileys";
import { supabase } from "../config/supabase.js";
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

function formatEstimate(from: string, until: string): string {
  const fmt = (value: string) => new Date(value).toLocaleString("pt-AO", {
    timeZone: "Africa/Luanda", dateStyle: "short", timeStyle: "short",
  });
  return fmt(from) + " até " + fmt(until);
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

export async function sendReceiptReply(
  socket: WASocket,
  context: ReceiptContext,
  audit: AuditResult,
  compensation?: { status: string; from: string | null; until: string | null },
): Promise<void> {
  const cliente = cleanName(audit.parsed.originatorName ?? context.pushName);
  const valor = formatAmount(audit.parsed.amount);
  const referencia = audit.parsed.reference ?? "não identificada";
  const expired = audit.certificate.warnings.includes("Comprovativo emitido há mais de 48 horas");
  let message: string;
  if (audit.status === "aprovado" && compensation?.status === "pending_compensation") {
    message = [
      "✅ *Documento autêntico — Aguardando compensação interbancária*",
      "",
      "Olá, *" + cliente + "*! O PDF foi aprovado na auditoria documental no valor de *" + valor + " Kz* (Ref: `" + referencia + "`).",
      "Os bancos identificados são diferentes. A liquidação é estimada entre *" +
        (compensation.from && compensation.until ? formatEstimate(compensation.from, compensation.until) : "24 e 48 horas úteis") + "*.",
      "",
      "Esta previsão é indicativa e não substitui a confirmação no extracto bancário.",
    ].join("\n");
  } else if (audit.status === "aprovado") {
    message = [
      "✅ *Comprovativo válido e confirmado documentalmente!*",
      "",
      "Olá, *" + cliente + "*! Recebemos e validámos o teu comprovativo no valor de *" + valor + " Kz* (Ref: `" + referencia + "`).",
      "",
      "O pagamento foi registado. A conciliação com o extracto bancário continua a ser uma etapa separada.",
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

export async function sendReceiptCategoryPrompt(
  socket: WASocket,
  jid: string,
  receiptId: string,
  _companyId: string,
): Promise<void> {
  const rows = [
    { title: "Produto", description: "Compra de mercadoria ou artigo", rowId: "kuvika:payment-nature:" + receiptId + ":produto" },
    { title: "Serviço", description: "Prestação de serviços", rowId: "kuvika:payment-nature:" + receiptId + ":servico" },
    { title: "Outro", description: "Pagamento diverso ou adiantamento", rowId: "kuvika:payment-nature:" + receiptId + ":outro" },
  ];
  let listSent = false;
  try {
    await socket.sendMessage(jid, {
      listMessage: {
        title: "Natureza do pagamento",
        description: "Seleccione a natureza do pagamento do comprovativo " + receiptId.slice(0, 8) + ".",
        buttonText: "Seleccionar natureza",
        listType: 1,
        sections: [{ title: "Tipo de operação", rows }],
      },
    } as any);
    listSent = true;
  } catch (error) {
    console.warn("[KUVIKA-WHATSAPP] Lista interactiva indisponível; a enviar opções numéricas", { receiptId, error });
  }

  // Send this short companion message even when the interactive list succeeds:
  // some linked/MD clients silently hide listMessage without throwing.
  await sendHumanizedWhatsAppMessage(
    socket,
    jid,
    listSent
      ? "Se a lista não aparecer, responda: 1 — Produto; 2 — Serviço; 3 — Outro. Tem 15 minutos para escolher."
      : "Qual é a natureza deste pagamento?\n1 — Produto\n2 — Serviço\n3 — Outro\nResponda apenas com 1, 2 ou 3. Tem 15 minutos para escolher.",
  );
}
