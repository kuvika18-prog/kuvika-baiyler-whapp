import type { WASocket } from "@whiskeysockets/baileys";
import type { AuditResult, ReceiptContext } from "../types/receipt.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function cleanName(value: string | null): string {
  const cleaned = (value ?? "").replace(/[^A-Za-zÀ-ÿ' -]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Cliente";
  const parts = cleaned.split(" ");
  return parts.length > 2 ? `${parts[0]} ${parts[parts.length - 1]}` : parts.join(" ");
}

function formatAmount(amount: number | null): string {
  return amount === null ? "não identificado" : `${amount.toLocaleString("pt-PT")} Kz`;
}

export async function sendReceiptReply(socket: WASocket, context: ReceiptContext, audit: AuditResult): Promise<void> {
  const cliente = cleanName(audit.parsed.originatorName ?? context.pushName);
  const valor = formatAmount(audit.parsed.amount);
  const referencia = audit.parsed.reference ?? "não identificada";
  const vetoReason = audit.certificate.signals.find((signal) => signal.veto === true)?.evidencia
    ?? "O motor forense identificou risco elevado de autenticidade.";

  let message: string;
  if (audit.status === "aprovado") {
    message = `✅ *Comprovativo PDF aprovado — documento autêntico!*

Olá, *${cliente}*! O PDF do comprovativo de *${valor}* (Ref: \`${referencia}\`) passou em todas as verificações forenses e obteve *100/100*. O documento foi considerado íntegro e válido.

Esta aprovação confirma a autenticidade documental; não confirma, por si só, a entrada dos fundos na conta. A conciliação bancária será realizada posteriormente. Obrigado!`;
  } else if (audit.status === "verificacao_bancaria") {
    message = `🟡 *Comprovativo recebido — confirmação bancária pendente*

Olá, *${cliente}*! Recebemos o comprovativo de *${valor}* (Ref: \`${referencia}\`). As verificações estruturais e de duplicidade obtiveram *100/100*.

Isto confirma a integridade estrutural do documento, mas ainda não confirma a entrada do dinheiro. Estamos a aguardar a validação do movimento no extrato bancário. Não é necessário reenviar o comprovativo.`;
  } else if (audit.status === "rejeitado") {
    message = `❌ *Comprovativo rejeitado automaticamente*\n\nOlá, *${cliente}*! O documento de *${valor}* (Ref: \\`${referencia}\\`) obteve *${audit.score}/100* na auditoria forense. Como não atingiu 100/100, não foi aprovado. Envie um novo PDF original, directamente exportado pelo banco.`;
  } else if (audit.status === "fraude") {
    message = `⚠️ *Comprovativo Não Validado*

Olá! O ficheiro enviado não passou na nossa verificação automática de autenticidade ou a conta de destino não corresponde à nossa empresa.

Motivo identificado: *${vetoReason}*

Por favor, envie o *comprovativo oficial em PDF* gerado directamente pela aplicação Multicaixa Express ou pelo seu Internet Banking, ou aguarde o contacto da nossa equipa.`;
  } else {
    message = `⏳ *Comprovativo em Análise*

Olá! Recebemos o seu documento no valor de *${valor}*. A nossa equipa está a validar os dados e a correspondência com o movimento bancário. Enviaremos uma actualização assim que a análise terminar.`;
  }

  try {
    await socket.readMessages([{
      remoteJid: context.remoteJid,
      id: context.messageId,
      fromMe: false,
    }]);
    await socket.sendPresenceUpdate("composing", context.remoteJid);
    await delay(2_000);
    await socket.sendMessage(context.remoteJid, { text: message });
  } finally {
    await socket.sendPresenceUpdate("paused", context.remoteJid).catch(() => undefined);
  }
}
