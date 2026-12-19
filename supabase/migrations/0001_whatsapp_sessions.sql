-- Baileys authentication state is isolated per company and is never exposed to browser roles.
create table if not exists public.whatsapp_auth_state (
  company_id uuid primary key references public.companies(id) on delete cascade,
  auth_state jsonb not null default '{"creds":{},"keys":{}}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.whatsapp_auth_state enable row level security;
revoke all on table public.whatsapp_auth_state from anon, authenticated;
grant all on table public.whatsapp_auth_state to service_role;

drop policy if exists "deny client access to whatsapp auth state" on public.whatsapp_auth_state;
create policy "deny client access to whatsapp auth state"
  on public.whatsapp_auth_state for all to anon, authenticated
  using (false) with check (false);

comment on table public.whatsapp_auth_state is
  'Server-only Baileys credentials and Signal keys, isolated by company UUID. Never expose to browser clients.';
