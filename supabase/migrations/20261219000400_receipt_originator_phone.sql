alter table public.receipts
  add column if not exists originator_phone text;

comment on column public.receipts.originator_phone is
  'Telefone do pagador extraído do comprovativo; distinto do número WhatsApp que enviou o PDF.';
