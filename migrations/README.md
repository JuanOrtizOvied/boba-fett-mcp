# Migrations — owned by the backend

This MCP is a **read-only consumer** of the `boba-fett-backend` database schema.
It does **not** own or migrate the catalog tables (`catalog_product`,
`catalog_product_series`, `catalog_product_series_admin`); those are a shared
schema owned by the backend.

**Single source of truth for schema changes:** the backend repo
`boba-fett-v3` → `apps/backend` (Alembic).

- The 3-section card fields (serie: `entry_minimum_usd`, `min_permanence_months`,
  `early_exit`, `penalty_pct`, `has_insurance`, `maturity_date`; admin:
  `fixed_sale_cost_usd`) now live in the backend Alembic revision
  `4ee7302ac66b_add_card_section_fields_to_catalog` (down_revision
  `c9a4e6d2f815`).
- The former local-only file `0001_cards_3_secciones_add_fields.sql` was retired
  in favor of that revision (see git history if you need the raw SQL).

## Applying schema changes

Run the backend's Alembic pipeline (one owner, one history):

```bash
cd <path-to>/boba-fett-v3/apps/backend
alembic upgrade head
```

Do **not** run a second migration tool against this database from this repo — the
backend's Alembic `alembic_version` table is the only migration history. A parallel
chain would cause "multiple heads" and drift.

## Adding a new catalog column this MCP needs

1. Add it in the backend: a hand-written Alembic revision in
   `apps/backend/migrations/versions/` (the catalog tables are maintained outside
   the autogenerate metadata, so do not rely on `--autogenerate` for them).
2. Apply it with `alembic upgrade head` (local, staging, prod — in that order).
3. Here in the MCP, just read the new column (update `fields.ts` / `editar.py` and
   the SELECTs).
