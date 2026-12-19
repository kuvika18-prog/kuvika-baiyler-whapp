import type { WAMessage, WASocket } from "@whiskeysockets/baileys";

type UnknownRecord = Record<string, unknown>;

const WRAPPER_KEYS = [
  "ephemeralMessage",
  "documentWithCaptionMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "editedMessage",
] as const;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object"
    ? value as UnknownRecord
    : null;
}

/**
 * Baileys can wrap the actual WhatsApp message in one or more message
 * envelopes. Unwrap a bounded number of levels without trusting payload shape.
 */
function unwrapMessage(message: unknown): UnknownRecord | null {
  let current = asRecord(message);
  for (let depth = 0; current && depth < 8; depth += 1) {
    let next: UnknownRecord | null = null;
    for (const key of WRAPPER_KEYS) {
      const wrapper = asRecord(current[key]);
      const nested = asRecord(wrapper?.message);
      if (nested) {
        next = nested;
        break;
      }
    }
    if (!next) return current;
    current = next;
  }
  return current;
}

function getPdfDocument(message: unknown): UnknownRecord | null {
  const unwrapped = unwrapMessage(message);
  const document = asRecord(unwrapped?.documentMessage);
  if (!document) return null;

  const mimetype = typeof document.mimetype === "string"
    ? document.mimetype.toLowerCase()
    : "";
  const fileName = typeof document.fileName === "string"
    ? document.fileName.toLowerCase()
    : "";

  return mimetype === "application/pdf" || fileName.endsWith(".pdf")
    ? document
    : null;
}

export async function handleIncomingMessages(
  empresaId: string,
  socket: WASocket,
  messages: WAMessage[],
  type: string,
): Promise<void> {
  // "notify" representa novas mensagens entregues em tempo real. Não tratar
  // "append" (histórico/sincronização) como uma nova chegada ao cliente.
  if (type !== "notify") return;

  for (const message of messages) {
    const remoteJid = message.key.remoteJid ?? "desconhecido";
    const fromMe = message.key.fromMe === true;
    const messageTypes = Object.keys(message.message ?? {});
    const pdfDocument = getPdfDocument(message.message);

    console.info(
      `[KUVIKA-DEBUG] Mensagem recebida | Empresa: ${empresaId} | De: ${remoteJid} | FromMe: ${fromMe} | Tipo: ${messageTypes.join(",") || "desconhecido"}`,
    );

    if (!pdfDocument || !message.key.remoteJid || !message.key.id || fromMe) {
      continue;
    }

    const fileName = typeof pdfDocument.fileName === "string"
      ? pdfDocument.fileName
      : "documento.pdf";
    const mimetype = typeof pdfDocument.mimetype === "string"
      ? pdfDocument.mimetype
      : "application/pdf";

    console.info(
      `[KUVIKA-PDF] PDF identificado | Empresa: ${empresaId} | De: ${remoteJid} | Ficheiro: ${fileName} | MIME: ${mimetype} | ID: ${message.key.id}`,
    );

    try {
      await socket.readMessages([message.key]);
      console.info(
        `[KUVIKA-PDF] Confirmação de leitura enviada | Empresa: ${empresaId} | ID: ${message.key.id}`,
      );
    } catch (error) {
      console.error(
        `[KUVIKA-PDF] Falha ao marcar PDF como lido | Empresa: ${empresaId} | ID: ${message.key.id}`,
        error,
      );
    }
  }
}
