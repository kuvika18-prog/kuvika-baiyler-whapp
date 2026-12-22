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
  companyId: string,
): Promise<void> {
  const { data, error } = await supabase.from("receipt_categories")
    .select("id,name,pgc_root_code,retention_enabled")
    .eq("company_id", companyId).eq("is_active", true)
    .order("sort_order", { ascending: true }).limit(30);
  if (error) throw new Error("Não foi possível carregar as categorias da empresa: " + error.message);
  const categories = data ?? [];
  if (!categories.length) {
    await sendHumanizedWhatsAppMessage(socket, jid, "Pode classificar este comprovativo no painel Kuvika. Ainda não existem categorias activas configuradas para a empresa.");
    return;
  }

  const groups = Array.from({ length: Math.ceil(categories.length / 10) }, (_, index) => categories.slice(index * 10, index * 10 + 10));
  for (let index = 0; index < groups.length; index += 1) {
    const rows = groups[index]!.map((category) => ({
      title: String(category.name).slice(0, 24),
      description: "PGC " + category.pgc_root_code + (category.retention_enabled ? " · retenção configurada" : ""),
      rowId: "kuvika:receipt-category:" + receiptId + ":" + category.id,
    }));
    await delay(1_000);
    await socket.sendMessage(jid, {
      listMessage: {
        title: "Classificar comprovativo",
        description: "Escolha a natureza do comprovativo " + receiptId.slice(0, 8) + " · lista " + (index + 1) + "/" + groups.length + ".",
        buttonText: "Escolher categoria",
        listType: 1,
        sections: [{ title: "Categorias da empresa", rows }],
      },
    } as any);
  }
}
