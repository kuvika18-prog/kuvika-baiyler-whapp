import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

type EncryptedPayload = { version: 1; iv: string; tag: string; ciphertext: string };

function encryptionKey(): Buffer {
  const raw = process.env.WHATSAPP_AUTH_ENCRYPTION_KEY;
  if (!raw) throw new Error("WHATSAPP_AUTH_ENCRYPTION_KEY é obrigatório para proteger as credenciais Baileys.");
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("WHATSAPP_AUTH_ENCRYPTION_KEY deve ser uma chave base64 de 32 bytes.");
  return key;
}

export function encryptAuthState(value: unknown): EncryptedPayload {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

export function decryptAuthState(value: EncryptedPayload): unknown {
  if (value.version !== 1) throw new Error("Versão de cifragem de credenciais Baileys não suportada.");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(value.iv, "base64"));
  decipher.setAuthTag(Buffer.from(value.tag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(value.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
  return JSON.parse(plaintext) as unknown;
}
