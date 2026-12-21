-- Separate identities printed in the bank PDF from the WhatsApp contact.
ALTER TABLE public.receipts
  ADD COLUMN IF NOT EXISTS beneficiary_name TEXT,
  ADD COLUMN IF NOT EXISTS receipt_payer_name TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_sender_name TEXT;

COMMENT ON COLUMN public.receipts.beneficiary_name IS 'Beneficiary/recipient name extracted from the bank document.';
COMMENT ON COLUMN public.receipts.receipt_payer_name IS 'Payer/orderer name explicitly extracted from the bank document; NULL when not printed.';
COMMENT ON COLUMN public.receipts.whatsapp_sender_name IS 'WhatsApp profile name that submitted the document; not a bank identity.';
