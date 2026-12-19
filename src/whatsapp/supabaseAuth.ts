import {
  BufferJSON,
  initAuthCreds,
  type AuthenticationState,
  type SignalKeyStore,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptAuthState, encryptAuthState } from "./authEncryption.js";

type StoredAuthState = {
  creds: unknown;
  keys: Record<string, unknown>;
};

type SessionRow = {
  company_id: string;
  auth_state: StoredAuthState | null;
  auth_state_encrypted: { version: 1; iv: string; tag: string; ciphertext: string } | null;
};

const TABLE = "whatsapp_auth_state";

function encode(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer)) as unknown;
}

function decode<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as T;
}

function keyId(type: string, id: string): string {
  return `${type}:${id}`;
}

/** Persist Baileys credentials and Signal keys, isolated by company UUID. */
export async function useSupabaseAuthState(
  client: SupabaseClient,
  empresaId: string,
): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clear: () => Promise<void>;
}> {
  if (!empresaId.trim()) throw new Error("empresaId é obrigatório.");

  const { data, error } = await client
    .from(TABLE)
    .select("company_id, auth_state, auth_state_encrypted")
    .eq("company_id", empresaId)
    .maybeSingle<SessionRow>();

  if (error) throw new Error(`Falha ao carregar sessão WhatsApp: ${error.message}`);

  const stored = data?.auth_state_encrypted
    ? decryptAuthState(data.auth_state_encrypted) as StoredAuthState
    : data?.auth_state;
  const storedCreds = stored?.creds;
  const hasStoredCreds =
    storedCreds !== null &&
    typeof storedCreds === "object" &&
    Object.keys(storedCreds).length > 0;
  const creds = hasStoredCreds
    ? decode<ReturnType<typeof initAuthCreds>>(storedCreds)
    : initAuthCreds();

  const keyCache = new Map<string, unknown>();
  if (stored?.keys && typeof stored.keys === "object") {
    for (const [key, value] of Object.entries(stored.keys)) keyCache.set(key, value);
  }

  let writeChain: Promise<void> = Promise.resolve();

  const persist = (): Promise<void> => {
    const snapshot: StoredAuthState = {
      creds: encode(creds),
      keys: Object.fromEntries(keyCache.entries()),
    };

    const currentWrite = writeChain.catch(() => undefined).then(async () => {
      const { error: upsertError } = await client.from(TABLE).upsert(
        {
          company_id: empresaId,
          auth_state: null,
          auth_state_encrypted: encryptAuthState(snapshot),
          auth_state_key_version: 1,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "company_id" },
      );

      if (upsertError) {
        throw new Error(`Falha ao persistir sessão WhatsApp: ${upsertError.message}`);
      }
    });
    writeChain = currentWrite;
    return currentWrite;
  };

  const keys: SignalKeyStore = {
    get: async <T extends keyof import("@whiskeysockets/baileys").SignalDataTypeMap>(
      type: T,
      ids: string[],
    ) => {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        const value = keyCache.get(keyId(String(type), id));
        if (value !== undefined) result[id] = decode<SignalDataTypeMap[T]>(value);
      }
      return result;
    },
    set: async (data) => {
      for (const [type, entries] of Object.entries(data)) {
        if (!entries) continue;
        for (const [id, value] of Object.entries(entries)) {
          const compositeKey = keyId(type, id);
          if (value === null || value === undefined) keyCache.delete(compositeKey);
          else keyCache.set(compositeKey, encode(value));
        }
      }
      await persist();
    },
  };

  if (data?.auth_state && !data.auth_state_encrypted) {
    // Transparently migrate legacy plaintext rows on first load after the key is configured.
    await persist();
  }

  return {
    state: { creds, keys },
    saveCreds: persist,
    clear: async () => {
      await writeChain;
      const { error: deleteError } = await client
        .from(TABLE)
        .delete()
        .eq("company_id", empresaId);

      if (deleteError) {
        throw new Error(`Falha ao remover sessão WhatsApp: ${deleteError.message}`);
      }
      keyCache.clear();
    },
  };
}
