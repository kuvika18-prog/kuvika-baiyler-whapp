-- Fase 1: aprovação documental directa; a conciliação financeira continua independente.
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS require_app_crossmatch boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.companies.require_app_crossmatch IS
  'Fase 2: quando true, a aprovação documental aguarda cruzamento com a notificação do aplicativo móvel. Na Fase 1 o padrão é false.';
