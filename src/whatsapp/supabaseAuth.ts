import {
  BufferJSON,
  initAuthCreds,
  type AuthenticationState,
  type SignalKeyStore,
} from "@whiskeysockets/baileys";
import type { SupabaseClient } from "@supabase/supabase-js";

type StoredAuthState = {
  creds: unknown;
  keys: Record<string, unknown>;
};

type SessionRow = {
  empresa_id: string;
  auth_state: StoredAuthState | null;
};

const TABLE = "whatsapp_sessions";

function encode(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer)) as unknown;
}

function decode<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver) as T;
}

function keyId(type: string, id: string): string {
  return `${type}:${id}`;
}

/**
 * Persiste credenciais e Signal keys na tabela whatsapp_sessions.
 * O cache é isolado por empresa_id; nenhuma chave de uma empresa é
 * consultada ou escrita usando o identificador de outra.
 */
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
    .select("empresa_id, auth_state")
    .eq("empresa_id", empresaId)
    .maybeSingle<SessionRow>();

  if (error) throw new Error(`Falha ao carregar sessão WhatsApp: ${error.message}`);

  const stored = data?.auth_state;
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
    for (const [key, value] of Object.entries(stored.keys)) {
      keyCache.set(key, value);
    }
  }

  let writeChain: Promise<void> = Promise.resolve();

  const persist = (): Promise<void> => {
    const snapshot: StoredAuthState = {
      creds: encode(creds),
      keys: Object.fromEntries(keyCache.entries()),
    };

    // Serializa gravações por sessão para impedir que atualizações concorrentes
    // sobrescrevam umas às outras com snapshots antigos.
    const currentWrite = writeChain.catch(() => undefined).then(async () => {
      const { error: upsertError } = await client.from(TABLE).upsert(
        {
          empresa_id: empresaId,
          auth_state: snapshot,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "empresa_id" },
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
      const result: Partial<import("@whiskeysockets/baileys").SignalDataTypeMap> = {};

      for (const id of ids) {
        const value = keyCache.get(keyId(String(type), id));
        if (value !== undefined) {
          (result as Record<string, unknown>)[id] = decode(value);
        }
      }

      return result;
    },
    set: async (data) => {
      for (const [type, entries] of Object.entries(data)) {
        if (!entries) continue;

        for (const [id, value] of Object.entries(entries)) {
          const compositeKey = keyId(type, id);
          if (value === null || value === undefined) {
            keyCache.delete(compositeKey);
          } else {
            keyCache.set(compositeKey, encode(value));
          }
        }
      }

      await persist();
    },
  };

  return {
    state: { creds, keys },
    saveCreds: persist,
    clear: async () => {
      await writeChain;
      const { error: deleteError } = await client
        .from(TABLE)
        .delete()
        .eq("empresa_id", empresaId);

      if (deleteError) {
        throw new Error(`Falha ao remover sessão WhatsApp: ${deleteError.message}`);
      }

      keyCache.clear();
    },
  };
}
