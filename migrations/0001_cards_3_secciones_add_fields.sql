-- Migration 0001: fields for the 3-section ficha cards (Serie + Administrador).
--
-- Adds the columns requested for the SERIE and ADMINISTRADOR sections that did not
-- exist yet. PRODUCTO needed no changes. Idempotent (ADD COLUMN IF NOT EXISTS), so it
-- is safe to re-run and to apply across environments.
--
-- Apply order: local (Docker) now; RDS staging/prod later (same file).
--   psql "$DATABASE_URL" -f migrations/0001_cards_3_secciones_add_fields.sql
--
-- Notes on types/semantics:
--   penalty_pct      stored as a FRACTION (e.g. 0.05 for 5%), like management_fee_ter
--                    and the buy/sell commissions.
--   early_exit       closed list, enforced in the app layer: 'permitida' | 'no permitida'.
--   has_insurance    boolean (UI shows Sí/No).
--   maturity_date    calendar date (UI shows YYYY-MM-DD).

ALTER TABLE catalog_product_series
  ADD COLUMN IF NOT EXISTS entry_minimum_usd     NUMERIC,  -- Monto Mínimo de Ingreso (USD)
  ADD COLUMN IF NOT EXISTS min_permanence_months NUMERIC,  -- Permanencia mínima (meses)
  ADD COLUMN IF NOT EXISTS early_exit            TEXT,     -- Salida antes de plazo
  ADD COLUMN IF NOT EXISTS penalty_pct           NUMERIC,  -- Penalidad (%) (fracción)
  ADD COLUMN IF NOT EXISTS has_insurance         BOOLEAN,  -- Tiene seguro (Sí/No)
  ADD COLUMN IF NOT EXISTS maturity_date         DATE;     -- Fecha de Vencimiento

ALTER TABLE catalog_product_series_admin
  ADD COLUMN IF NOT EXISTS fixed_sale_cost_usd   NUMERIC;  -- Costo fijo de venta (USD)
