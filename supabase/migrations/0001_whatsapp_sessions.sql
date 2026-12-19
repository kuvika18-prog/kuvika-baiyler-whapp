-- Kuvika Baileys Engine: persistent, tenant-isolated WhatsApp auth state.
-- Execute in the external Supabase SQL Editor before starting the Railway service.

create table if not exists public.whatsapp_sessions (
  empresa_id uuid primary key,
  auth_state jsonb not null default '{"creds":{},"keys":{}}'::jsonb,
  status text not null default 'desconectado'
    check (status in ('conectado', 'desconectado', 'aguardando_qr', 'conectando', 'erro')),
  phone_number text,
  qr_code text,
  pairing_code text,
  pairing_code_expires_at timestamptz,
  last_activity_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists whatsapp_sessions_status_idx
  on public.whatsapp_sessions (status);

alter table public.whatsapp_sessions enable row level security;

-- Baileys credentials and Signal keys must never be readable by browser users.
revoke all on table public.whatsapp_sessions from anon, authenticated;
grant all on table public.whatsapp_sessions to service_role;

drop policy if exists "deny client access to whatsapp session secrets"
  on public.whatsapp_sessions;

create policy "deny client access to whatsapp session secrets"
  on public.whatsapp_sessions
  for all
  to anon, authenticated
  using (false)
  with check (false);

comment on table public.whatsapp_sessions is
  'Kuvika server-only Baileys auth state. Never expose auth_state or qr_code to browser clients.';
comment on column public.whatsapp_sessions.pairing_code is
  'Temporary WhatsApp pairing code. Returned only by authenticated backend endpoints.';
comment on column public.whatsapp_sessions.auth_state is
  'Encrypted-at-rest Supabase JSON storage for Baileys creds and Signal keys; server service role only.';
