alter table public.bank_accounts
  add column if not exists account_type text not null default 'iban',
  add column if not exists phone_number text;

alter table public.bank_accounts
  alter column iban drop not null;

update public.bank_accounts
set account_type = 'iban'
where account_type is null;

alter table public.bank_accounts
  drop constraint if exists bank_accounts_account_type_check,
  drop constraint if exists bank_accounts_account_value_check,
  drop constraint if exists bank_accounts_bank_code_check;

alter table public.bank_accounts
  add constraint bank_accounts_account_type_check
    check (account_type in ('iban', 'multicaixa_phone')),
  add constraint bank_accounts_account_value_check
    check (
      (account_type = 'iban' and iban is not null and phone_number is null)
      or
      (account_type = 'multicaixa_phone' and iban is null and phone_number ~ '^9[0-9]{8}$')
    ),
  add constraint bank_accounts_bank_code_check
    check (bank_code = any (array['BAI','BFA','ATL','BIC','OUTRO','MCX']));

create unique index if not exists bank_accounts_company_multicaixa_phone_uq
  on public.bank_accounts (company_id, phone_number)
  where account_type = 'multicaixa_phone' and is_active = true;

create index if not exists bank_accounts_company_type_active_idx
  on public.bank_accounts (company_id, account_type, is_active);

alter table public.receipts
  add column if not exists destination_phone text,
  add column if not exists beneficiary_name text;

comment on column public.bank_accounts.account_type is
  'Tipo de conta de recebimento: IBAN bancário ou número Multicaixa Express.';
comment on column public.bank_accounts.phone_number is
  'Número Multicaixa Express beneficiário normalizado para os 9 dígitos nacionais angolanos.';
comment on column public.receipts.destination_phone is
  'Telefone beneficiário extraído do comprovativo Multicaixa Express; distinto do telefone do ordenante e do remetente WhatsApp.';
comment on column public.receipts.beneficiary_name is
  'Nome do beneficiário extraído do comprovativo.';

-- The backend worker only needs read access to verify the company's authorised destination accounts.
grant select on table public.bank_accounts to service_role;
