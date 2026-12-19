-- KUVIKA: multi-tenant session ownership and durable receipt processing.
-- Apply only after configuring WHATSAPP_AUTH_ENCRYPTION_KEY on the backend.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;\ngrant usage on schema private to service_role;

-- Pairing credentials must not be readable directly through the browser Data API.
revoke select on public.whatsapp_connections from authenticated;
grant select (
  id, company_id, phone_number, status, backend_connection_id, last_connected_at,
  messages_received, receipts_processed, updated_at, created_at, connection_method,
  pairing_code_expires_at, last_activity_at, requested_action, action_requested_at,
  requested_phone_number
) on public.whatsapp_connections to authenticated;

alter table public.whatsapp_auth_state
  alter column auth_state drop not null,
  add column if not exists auth_state_encrypted jsonb,
  add column if not exists auth_state_key_version smallint;

create table if not exists private.whatsapp_session_leases (
  company_id uuid primary key references public.companies(id) on delete cascade,
  owner_id text not null,
  fencing_token bigint not null default 1,
  lease_until timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table private.whatsapp_session_leases enable row level security;
revoke all on private.whatsapp_session_leases from public, anon, authenticated;
grant all on private.whatsapp_session_leases to service_role;

create or replace function public.acquire_whatsapp_session_lease(
  p_company_id uuid, p_owner_id text, p_ttl_seconds integer default 60
) returns bigint
language plpgsql security definer set search_path = ''
as $$
declare v_token bigint;
begin
  if p_owner_id is null or length(p_owner_id) < 8 or p_ttl_seconds < 15 or p_ttl_seconds > 180 then
    raise exception 'invalid lease parameters';
  end if;
  insert into private.whatsapp_session_leases(company_id, owner_id, fencing_token, lease_until)
  values (p_company_id, p_owner_id, 1, clock_timestamp() + make_interval(secs => p_ttl_seconds))
  on conflict (company_id) do update
    set owner_id = excluded.owner_id,
        fencing_token = case
          when private.whatsapp_session_leases.owner_id = excluded.owner_id
            then private.whatsapp_session_leases.fencing_token
          else private.whatsapp_session_leases.fencing_token + 1
        end,
        lease_until = excluded.lease_until,
        updated_at = clock_timestamp()
    where private.whatsapp_session_leases.owner_id = excluded.owner_id
       or private.whatsapp_session_leases.lease_until <= clock_timestamp()
  returning fencing_token into v_token;
  return v_token;
end;
$$;

create or replace function public.renew_whatsapp_session_lease(
  p_company_id uuid, p_owner_id text, p_fencing_token bigint, p_ttl_seconds integer default 60
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  update private.whatsapp_session_leases
     set lease_until = clock_timestamp() + make_interval(secs => p_ttl_seconds),
         updated_at = clock_timestamp()
   where company_id = p_company_id and owner_id = p_owner_id
     and fencing_token = p_fencing_token and lease_until > clock_timestamp();
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

create or replace function public.release_whatsapp_session_lease(
  p_company_id uuid, p_owner_id text, p_fencing_token bigint
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  update private.whatsapp_session_leases
     set lease_until = clock_timestamp(), updated_at = clock_timestamp()
   where company_id = p_company_id and owner_id = p_owner_id
     and fencing_token = p_fencing_token;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

create table if not exists private.receipt_processing_jobs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  whatsapp_message_id text not null,
  remote_jid text not null,
  push_name text,
  file_name text not null,
  received_at timestamptz not null,
  storage_path text not null,
  status text not null default 'queued' check (status in ('queued','processing','completed','dead')),
  attempts integer not null default 0,
  max_attempts integer not null default 8,
  available_at timestamptz not null default now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(company_id, whatsapp_message_id)
);
create index if not exists receipt_jobs_ready_idx
  on private.receipt_processing_jobs(available_at, created_at)
  where status in ('queued','processing');
create index if not exists receipt_jobs_company_idx
  on private.receipt_processing_jobs(company_id, created_at desc);
alter table private.receipt_processing_jobs enable row level security;
revoke all on private.receipt_processing_jobs from public, anon, authenticated;
grant all on private.receipt_processing_jobs to service_role;

create or replace function public.claim_receipt_processing_job(
  p_worker_id text, p_lease_seconds integer default 120
) returns setof private.receipt_processing_jobs
language plpgsql security definer set search_path = ''
as $$
begin
  if p_worker_id is null or length(p_worker_id) < 8 or p_lease_seconds < 15 or p_lease_seconds > 900 then
    raise exception 'invalid worker lease parameters';
  end if;
  return query
  with candidate as (
    select j.id
      from private.receipt_processing_jobs j
     where (j.status = 'queued' and j.available_at <= clock_timestamp())
        or (j.status = 'processing' and j.locked_until <= clock_timestamp())
     order by j.available_at, j.created_at
     for update skip locked
     limit 1
  )
  update private.receipt_processing_jobs j
     set status = 'processing', locked_by = p_worker_id,
         locked_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
         attempts = j.attempts + 1, last_error = null
    from candidate c
   where j.id = c.id
  returning j.*;
end;
$$;

create or replace function public.complete_receipt_processing_job(
  p_job_id uuid, p_worker_id text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  update private.receipt_processing_jobs
     set status = 'completed', completed_at = clock_timestamp(),
         locked_by = null, locked_until = null, last_error = null
   where id = p_job_id and status = 'processing' and locked_by = p_worker_id;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

create or replace function public.fail_receipt_processing_job(
  p_job_id uuid, p_worker_id text, p_error text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare v_count integer;
begin
  update private.receipt_processing_jobs
     set status = case when attempts >= max_attempts then 'dead' else 'queued' end,
         available_at = clock_timestamp() + make_interval(secs => least(900, (5 * power(2, least(attempts, 8)))::integer)),
         locked_by = null, locked_until = null, last_error = left(coalesce(p_error, 'processing failed'), 1000)
   where id = p_job_id and status = 'processing' and locked_by = p_worker_id;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;

revoke all on function public.acquire_whatsapp_session_lease(uuid,text,integer) from public, anon, authenticated;
revoke all on function public.renew_whatsapp_session_lease(uuid,text,bigint,integer) from public, anon, authenticated;
revoke all on function public.release_whatsapp_session_lease(uuid,text,bigint) from public, anon, authenticated;
revoke all on function public.claim_receipt_processing_job(text,integer) from public, anon, authenticated;
revoke all on function public.complete_receipt_processing_job(uuid,text) from public, anon, authenticated;
revoke all on function public.fail_receipt_processing_job(uuid,text,text) from public, anon, authenticated;
grant execute on function public.acquire_whatsapp_session_lease(uuid,text,integer) to service_role;
grant execute on function public.renew_whatsapp_session_lease(uuid,text,bigint,integer) to service_role;
grant execute on function public.release_whatsapp_session_lease(uuid,text,bigint) to service_role;
grant execute on function public.claim_receipt_processing_job(text,integer) to service_role;
grant execute on function public.complete_receipt_processing_job(uuid,text) to service_role;
grant execute on function public.fail_receipt_processing_job(uuid,text,text) to service_role;

create or replace function public.enqueue_receipt_processing_job(
  p_company_id uuid, p_message_id text, p_remote_jid text,
  p_push_name text, p_file_name text, p_received_at timestamptz, p_storage_path text
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  insert into private.receipt_processing_jobs(
    company_id, whatsapp_message_id, remote_jid, push_name, file_name, received_at, storage_path
  ) values (
    p_company_id, p_message_id, p_remote_jid, p_push_name, p_file_name, p_received_at, p_storage_path
  )
  on conflict (company_id, whatsapp_message_id) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from private.receipt_processing_jobs
     where company_id = p_company_id and whatsapp_message_id = p_message_id;
  end if;
  return v_id;
end;
$$;
revoke all on function public.enqueue_receipt_processing_job(uuid,text,text,text,text,timestamptz,text) from public, anon, authenticated;
grant execute on function public.enqueue_receipt_processing_job(uuid,text,text,text,text,timestamptz,text) to service_role;
