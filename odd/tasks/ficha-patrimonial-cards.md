# Feature: Ficha patrimonial → product matching + cards UI (MCP Apps)

## Objective
Let a claude.ai user upload a "ficha patrimonial" (Excel). Claude reads the
investment table, calls this MCP once to match every row against the Postgres
catalog, fills gaps with its own web search, and renders the result as cards
inside the chat (MCP Apps UI).

## Context / real schema (verified)
- catalog_product: code (BD-xxxxx, UNIQUE), name (often "Administrador - Producto"),
  manager (= administradora), currency ('dólares'/'soles'), investment_horizon,
  asset_class/geographic_focus/underlying (jsonb).
- catalog_product_series: product_code, series, management_fee_ter (TER=comisión),
  return_min/return_max (rendimiento). NO currency on series.
- catalog_product_series_admin: product_code, series, administrator (custodio),
  custody_fee/buy_commission/sell_commission, billing_currency, minimum_usd.
- Extensions present: pg_trgm + unaccent. NO GIN trgm index (optional at 515 rows).
- FastMCP 4.1.8 installed → MCP Apps supported. API: `from fastmcp.apps import
  AppConfig, ResourceCSP`; `from fastmcp.tools import ToolResult`;
  `@mcp.tool(app=AppConfig(resource_uri="ui://fichas/cards.html"))`.

## Key adaptations vs the reference skeleton (~/Downloads)
- Skeleton assumes tables productos/administradores/series — rewritten to the real schema.
- Skeleton maps moneda→PEN/USD; our currency column stores 'dólares'/'soles' → remap.
- No `tipo`/`descripcion` columns → tipo from asset_class/horizon; descripcion synthesized
  from asset_class/geographic_focus (so it never forces web just for a description).
- Match key is `code` (text), not an int id.

## Tasks
- [x] T1 Bump fastmcp pin (>=4.1,<5); include cards.html as package data
- [x] T2 ficha.py: models (ItemFicha/ProductoWeb/ItemBD), separar(), moneda_bd(),
         matching (by code / fuzzy pg_trgm + manager boost), series/moneda selection,
         card building. One pooled connection, no N connections.
- [x] T3 cards.html adapted to our card shape (ext-apps 1.7.5, inline carousel +
         fullscreen grid, admin chips, host style vars, safeAreaInsets, openLink)
- [x] T4 server.py: instructions (ficha flow) + buscar_productos_ficha + mostrar_fichas
         (app=AppConfig) + ui://fichas/cards.html resource (ResourceCSP)
- [x] T5 Tests (runnable, no pytest): separar() cases, in-memory fastmcp.Client
         (tools/list _meta.ui.resourceUri, resources/read mime+html, structured_content),
         node --check on the HTML JS — ALL PASS
- [x] T6 Real-DB calibration: 6 real products, all matched, scores 1.1–1.4 (>> 0.45)
- [ ] T7 Deploy notes delivered in chat (pending user action: tunnel + connector + auth)

## BUGFIX during T6 (important)
Financial data for single-class products (bank deposits, ETFs) lives on a series
literally named '-'. The first SQL excluded `series <> '-'`, dropping rendimiento/
comisión and wrongly forcing requiere_web. Fix: keep '-' rows (they carry the data),
display '-' as "no class" via _serie_display(). Verified: BD-00032 now 3.50%–4.20%,
BD-00435 now 10%–12%/0.03%.

## Constraints
- Parameterized SQL only; is_deleted = false.
- buscar_productos_ficha is read-only, no UI. mostrar_fichas carries the UI.
- Server does NOT do web search; Claude does and passes productos_web.
- pg_trgm GIN index migration: provide SQL, do NOT run without asking.

## TDD
Mode: off (no runner configured). Checks: runnable test script + live DB calibration.

## Verification evidence
- tests/test_ficha.py: separar() 4/4, in-memory Client 9/9 (mime text/html;profile=mcp-app,
  _meta.ui.resourceUri correct, structured_content). node --check on the HTML JS: OK.
- scripts/calibrar_ficha.py (real DB): 6/6 matched, requieren_web=0; code lookup, fuzzy,
  typo ('Plaso Fijo'->'Plazo Fijo') and unknown-admin ('Falta dato'->iShares) all correct.

## Next step
T7 is user-owned: start HTTP tunnel, add connector in claude.ai, add auth before sharing.
Optional GIN trgm index migration prepared (not run) — unnecessary at 515 rows.
Delivery (commit/PR) is user-owned.
