import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import WebSocket from "ws";
import { z } from "zod";

const envSchema = z.object({
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const missing = parsedEnv.error.issues.map((issue) => issue.path.join("."));
  throw new Error(`Configuração Supabase inválida. Verifique: ${missing.join(", ")}`);
}

export const supabaseEnv = parsedEnv.data;

/**
 * Cliente exclusivamente servidor. Nunca exponha esta chave no frontend,
 * em logs, no GitHub ou em variáveis VITE_*.
 */
export const supabase: SupabaseClient = createClient(
  supabaseEnv.SUPABASE_URL,
  supabaseEnv.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Application-Name": "kuvika-baileys-engine" },
    },
    realtime: { transport: WebSocket },
    //
    },
  },
);
