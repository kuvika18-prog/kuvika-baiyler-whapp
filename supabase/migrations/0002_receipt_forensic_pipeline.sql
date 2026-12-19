-- KUVIKA receipt forensic pipeline schema.
-- The live schema was applied and verified before this migration was committed.
ALTER TABLE public.receipts ALTER COLUMN amount DROP NOT NULL;
ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS certificado_auditoria JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS whatsapp_message_id TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_remote_jid TEXT,
  ADD COLUMN IF NOT EXISTS sender_push_name TEXT,
  ADD COLUMN IF NOT EXISTS file_size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS destination_iban TEXT,
  ADD COLUMN IF NOT EXISTS originator_name TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS receipts_company_whatsapp_message_unique
  ON public.receipts (company_id, whatsapp_message_id)
  WHERE whatsapp_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS receipts_file_sha256_idx
  ON public.receipts (file_sha256)
  WHERE file_sha256 IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'receipts'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.receipts;
  END IF;
END $$;
