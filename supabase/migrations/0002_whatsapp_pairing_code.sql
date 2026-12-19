-- Add the transient pairing-code fields required by the authenticated WhatsApp API.
alter table public.whatsapp_sessions
  add column if not exists pairing_code text,
  add column if not exists pairing_code_expires_at timestamptz;

comment on column public.whatsapp_sessions.pairing_code is
  'Temporary WhatsApp pairing code. Returned only by authenticated backend endpoints.';
