-- Restore backend worker access after receipt table grants were tightened.
-- Keep this access exclusive to the server-side service_role; browser roles remain governed by RLS.
grant select, insert, update on table public.receipts to service_role;
