-- The backend writes audit events after persisting receipts.
-- Keep insert access server-side; browser roles retain their existing RLS-controlled access.
grant insert on table public.audit_logs to service_role;
