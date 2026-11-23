# Feature: Editable ficha cards + write-back + per-card web search

## Objective
Make the ficha patrimonial cards (MCP Apps UI) show EVERY column of the three
catalog tables, let the user edit every field except the product `code`, persist
edits back to Postgres, and give each card a button to ask Claude to web-search
updated data for that product.

## Product decision (user, 2026-11-23)
- "Cualquier usuario del conector puede editar el catálogo compartido." Writes hit
  the shared master catalog; a user's edit is visible to all. User accepted the
  risk explicitly over the recommendation.
- "Todo editable excepto el código."

## Hard constraints carried into the build
- Endpoint `/mcp` STILL needs auth before production — without it, "any user" means
  anyone on the internet writing with the DB admin credentials. Flagged at deploy,
  does not block the editor. (See T7 of ficha-patrimonial-cards.md.)
- Write tool is NOT a free UPDATE: per-column whitelist, type coercion, parameterized
  SQL, `is_deleted = false` guard. Unknown/invalid fields are rejected, no write.
- No `updated_at` column exists (only created_at/deleted_at). An audit-of-edits
  column needs a migration — DO NOT add without asking the user.

## Schema (verified 2026-11-23)
All three tables have an integer `id` PK → edits locate rows by `id`, so even the
composite-key columns (`series`, `administrator`) are editable without moving rows.
- catalog_product(id, code RO, name, ticker_isin, manager, asset_class/geographic_focus/underlying jsonb, currency, investment_horizon, is_deleted)
- catalog_product_series(id, product_code, series, management_fee_ter, flows_min/max, return_min/max, is_deleted)
- catalog_product_series_admin(id, product_code, series, administrator, custody_fee, buy_commission, sell_commission, billing_currency, minimum_usd, min_commission_usd, is_deleted)
- jsonb columns store `[{name, slugs, percentage}]` as text.

## Field kinds
- `text`  : stored/edited as-is.
- `pct`   : stored as a fraction; shown and edited as a percent (value = input/100).
            management_fee_ter, return_min/max, custody_fee, buy_commission, sell_commission.
- `num`   : plain number. flows_min/max, minimum_usd, min_commission_usd.
- `alloc` : jsonb name/percentage list, edited as one `name | percentage` per line;
            slugs regenerated on save, percentage optional. asset_class, geographic_focus, underlying.

## Tasks
- [x] T1 editar.py: FIELD whitelist (21 campos), coercion (text/pct/num/alloc),
         parse/format allocations, campos_de_card() builder.
- [x] T2 ficha.py: SQL + _card_desde_bd carry `ids` + every column; add `campos`
         to the card payload; compact summary fields kept; web cards get empty ids/campos.
- [x] T3 editar.actualizar_producto(): validate vs whitelist, coerce, group UPDATEs
         per table by id, parameterized, is_deleted guard, transactional; nothing
         written if any field fails. ficha.refrescar_card() rebuilds the saved card.
- [x] T4 server.py: actualizar_producto tool (write; NOT readOnly) + instructions
         updated for edit + per-card web search.
- [x] T5 cards.html: all fields shown (full view), per-card edit mode (inputs by
         kind, alloc as textarea), Save -> app.callServerTool(actualizar_producto)
         replacing the card in place; "Buscar en web" -> app.sendMessage(prompt).
- [x] T6 Tests (tests/test_editar.py): coercion round-trips, whitelist rejects
         unknown column (no write), fastmcp.Client registers the tool, node --check OK.
- [x] T7 Live-DB round-trip: wrote name+return_min+custody_fee on BD-00314 via the
         tool, read back (0.0777 / 0.0123), then REVERTED. No permanent mutation.

## Verification evidence (2026-11-23)
- uv run python tests/test_editar.py -> TODOS LOS CHECKS PASARON (incl. live revert).
- uv run python tests/test_ficha.py -> still green (card-shape change backward compatible).
- node --check on cards.html module: OK. server+editar import: OK (21 FIELDS).

## Constraints
- Parameterized SQL only; is_deleted = false on every write.
- Web search: the SERVER never searches; the app asks Claude via sendMessage.
- Reuse the existing pool; one connection per write.

## TDD
Mode: off (no runner configured). Checks: runnable test script + live-DB round-trip
(with revert) + node --check.

## Next step
Implement T1→T7 on branch feat/ficha-editable-cards. Delivery (commit/PR) user-owned.
