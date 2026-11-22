# Feature: Boba Fett MCP — Product Catalog Server

## Objective
FastMCP server (used as a Claude MCP connector) that queries the `boba-fett-backend`
PostgreSQL catalog of investment products and returns structured results Claude can render in chat.

## Problem / Context
- DB: `postgresql://admin:***@localhost:5432/boba-fett-backend`
- Tables (soft-deleted via `is_deleted`):
  - `catalog_product` — product. Join key `code`. `asset_class`/`geographic_focus`/`underlying` are JSONB
    arrays of `{name, slugs, percentage}`. `currency` ∈ {dólares, soles}.
  - `catalog_product_series` — fees/returns per series (`product_code` → `code`).
  - `catalog_product_series_admin` — custody/commissions per series (`product_code` → `code`).

## Scope / Constraints
- Async access with `asyncpg` pool.
- Parameterized SQL only (no string interpolation).
- Tools return typed dataclasses → FastMCP emits structured content + schema.
- Only non-deleted rows (`is_deleted = false`).

## Tasks
- [x] T1 Project scaffold: `pyproject.toml`, `env.example` (.env* blocked by perms), package layout
- [x] T2 `config.py` — load `DATABASE_URL`
- [x] T3 `database.py` — asyncpg pool singleton (lazy init + lock, close on exit)
- [x] T4 `models.py` — ProductSummary / SeriesInfo / AdminSeriesInfo / ProductDetail
- [x] T5 `repository.py` — find_products + get_product queries (parameterized)
- [x] T6 `server.py` — FastMCP tools (`find_products`, `get_product`) + `main()` entrypoint
- [x] T7 Smoke test against local DB — PASS (search, filters, detail, not-found)
- [x] T8 README with connector install instructions

## Verification evidence
- Smoke test: `find_products(query='BBVA')` → 3 rows; currency+horizon filter → 3 rows;
  `get_product('BD-00440')` → 1 series + 1 admin series; `get_product('NO-EXISTE')` → None.
- In-memory FastMCP client: `list_tools` → [find_products, get_product]; `call_tool` returns
  structured_content. All PASS.

## Change log
- Imports: relative → absolute (fastmcp run loads server.py by path; relative imports broke).
- Search: `query` is now fuzzy (pg_trgm `word_similarity` + `unaccent`), accent/order/typo
  tolerant, and matches when the stored name is a substring of a pasted label. Added
  optional `min_similarity` (default 0.4). Verified: noisy label and typo both rank the
  correct product first. pg_trgm + unaccent already installed in the DB.

- Transport: entrypoint now supports stdio (default) and http via env (MCP_TRANSPORT=http,
  MCP_HOST, MCP_PORT, MCP_PATH). Target = claude.ai web connector (remote HTTP). Verified:
  initialize handshake over http returns 200 + capabilities.

## Production target: claude.ai web connector (remote)
Pending decisions: (1) hosting (FastMCP Cloud vs Railway/Render/Fly vs own VM),
(2) managed Postgres (localhost unreachable remotely), (3) auth (OAuth via FastMCP provider).
Dev test path available now: http + cloudflared tunnel → add URL as custom connector.

## Feature: buscar_producto (LLM-assisted search)
- New tool `buscar_producto(texto, top_k=3)`. Pipeline: repository.fetch_catalog() (products +
  series + administrators via joins, one row/product) → Anthropic (Haiku 5.5, configurable via
  ANTHROPIC_MODEL, catalog cached with cache_control) → validate JSON with Pydantic (_LLMMatch) →
  drop ids not in catalog + duplicates + malformed → rebuild nombre/series/administradores from
  catalog (only score/razon trusted from LLM). Empty → [] + clear message.
- Files: llm_search.py (new), models.py (CatalogItem/ProductoMatch/BuscarResultado), repository.py
  (fetch_catalog), server.py (tool), config.py (get_anthropic_model), pyproject (anthropic dep).
- Decision: MCP sampling unsupported on claude.ai → LLM runs server-side with ANTHROPIC_API_KEY.
- Gotcha: anthropic 2.x raises TypeError (not AnthropicError) at request time when no creds →
  pre-check env for ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN + Exception safety net at tool boundary.
- Verified deterministically (mocked LLM): id verification, hallucination/dup/malformed dropped,
  nombre rebuilt from catalog, empty handling, no-key graceful message. Real Anthropic call NOT
  run here (no credentials in dev env). Catalog ~515 products, ~24k tokens.

## Change log: buscar_producto returns full detail
- Request: buscar_producto must return ALL info from the three tables per match, not just
  the compact catalog fields.
- Design: LLM still ranks over the COMPACT catalog (cheap); it now returns only
  producto_id/score/razon. After validating ids + dedup + sort + cap top_k, each final match is
  enriched via repository.get_product(code) — a deterministic read of catalog_product +
  catalog_product_series + catalog_product_series_admin. Data is DB-authoritative, zero
  hallucination; LLM payload/cost unchanged.
- Model change: ProductoMatch is now {producto_id, score, razon, detalle: ProductDetail}
  (was flat nombre/series/administradores as str lists). ProductDetail moved above it in models.py.
- Files: models.py (ProductoMatch reshaped), llm_search.py (shortlist → enrich via get_product),
  scripts/try_buscar.py (print full detail). server.py unchanged (still imports BuscarResultado).
- Verified (mocked LLM + real DB): resultado[0].detalle is ProductDetail with 2 series rows +
  2 admin rows for BD-00237; fantasma/dup dropped; FastMCP output_schema nests detalle/
  admin_series/management_fee_ter/custody_fee. Real paid LLM call still pending user run.
- Auth gotcha resolved earlier: `.env` key was rejected with 401 `invalid x-api-key` (key itself
  invalid/revoked, not a shell-shadow or format issue; confirmed via free count_tokens probe).

## Next step
Run a real buscar_producto call once ANTHROPIC_API_KEY is set. Decide hosting; wire managed DB +
OAuth. Delivery (commit/PR) is user-owned.

## Acceptance
- `find_products` filters by free text (name/code/manager), manager, currency, asset_class, horizon.
- `get_product(code)` returns product + all its series and admin series.
- Server starts over stdio and lists both tools.

## TDD
Mode: off (no runner configured for greenfield). Checks: live smoke test against local DB.
