-- Kuvika Hybrid Risk Engine. The production source of truth is public.receipts.
create table if not exists public.bank_profiles (
  bank_code text primary key,
  bank_name text not null,
  producer_esperado text,
  regex_transacao text,
  prefixo_iban text,
  ativo boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint bank_profiles_code_check check (
    bank_code in ('BAI','BFA','ATL','BIC','SOL','MULTICAIXA_EXPRESS')
  )
);

insert into public.bank_profiles
  (bank_code, bank_name, producer_esperado, regex_transacao, prefixo_iban, ativo)
values
  ('BAI','Banco Angolano de Investimentos',null,'^[A-Z0-9-]{5,40}$','AO060040',true),
  ('BFA','Banco de Fomento Angola',null,'^[A-Z0-9-]{5,40}$','AO060006',true),
  ('ATL','Banco Millennium Atlântico',null,'^[A-Z0-9-]{5,40}$','AO060055',true),
  ('BIC','Banco BIC',null,'^[A-Z0-9-]{5,40}$','AO060051',true),
  ('SOL','Banco Sol',null,'^[A-Z0-9-]{5,40}$','AO060044',true),
  ('MULTICAIXA_EXPRESS','Multicaixa Express / EMIS',null,'^[A-Z0-9-]{5,40}$',null,true)
on conflict (bank_code) do update set
  bank_name = excluded.bank_name,
  regex_transacao = excluded.regex_transacao,
  prefixo_iban = excluded.prefixo_iban,
  ativo = excluded.ativo,
  updated_at = now();

alter table public.bank_profiles enable row level security;
revoke all on table public.bank_profiles from public, anon, authenticated;
grant select on table public.bank_profiles to service_role;

alter table public.receipts
  add column if not exists score_autenticidade integer,
  add column if not exists sinais_auditoria jsonb not null default '[]'::jsonb,
  add column if not exists template_banco text,
  add column if not exists feedback_humano text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'receipts_score_autenticidade_check'
      and conrelid = 'public.receipts'::regclass
  ) then
    alter table public.receipts
      add constraint receipts_score_autenticidade_check
      check (score_autenticidade is null or score_autenticidade between 0 and 100);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'receipts_feedback_humano_check'
      and conrelid = 'public.receipts'::regclass
  ) then
    alter table public.receipts
      add constraint receipts_feedback_humano_check
      check (feedback_humano is null or feedback_humano in ('confirmado_real','confirmado_fraude'));
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'receipts_sinais_auditoria_array_check'
      and conrelid = 'public.receipts'::regclass
  ) then
    alter table public.receipts
      add constraint receipts_sinais_auditoria_array_check
      check (jsonb_typeof(sinais_auditoria) = 'array');
  end if;
end $$;

comment on column public.receipts.score_autenticidade is
  'Score técnico documental de 0 a 100; não representa confirmação de crédito bancário.';
comment on column public.receipts.sinais_auditoria is
  'Sinais executados pelo Hybrid Risk Engine: id, passou, peso, scoreRisco, evidencia e veto.';
comment on column public.receipts.feedback_humano is
  'Calibração: confirmado_real ou confirmado_fraude. Não altera automaticamente a decisão do motor.';

-- Compatibility read view for integrations that call the entity comprovativos.
-- The canonical writable table remains public.receipts to preserve the live queue.
create or replace view public.comprovativos
with (security_invoker = true) as
select
  id,
  company_id,
  bank_code as banco,
  reference as numero_transacao,
  file_sha256 as file_hash,
  score_autenticidade,
  sinais_auditoria,
  template_banco,
  feedback_humano,
  status,
  fraud_score,
  created_at
from public.receipts;

revoke all on public.comprovativos from public, anon, authenticated;
grant select on public.comprovativos to service_role;
