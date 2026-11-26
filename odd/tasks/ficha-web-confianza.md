# Feature: Per-field confidence on web-sourced ficha cards

## Objective
When a financial product is resolved by the LLM's web search (`origen="web"`, not
found in the catalog), every field must show a confidence percentage (0-100) of how
sure the LLM is about that value. DB-matched financial cards and inmueble cards do
NOT show confidence (their data is read from Postgres, not inferred).

## Source evidence (verified 2026-11-25)
- Web cards are built in `ficha.construir_cards()` from `ProductoWeb`. The model
  already carries semantic fields the LLM fills during web search: administrador,
  producto, serie, tipo, moneda, rendimiento, comision, descripcion.
- The editable form (`editar.campos_prefill`) uses catalog COLUMN keys (name,
  manager, currency, series, return_min/max, management_fee_ter, ...).
- Read view (cards.html `cardLectura`) renders semantic rows; edit view
  (`inputCampo`) renders one input per column key.

## Product decision
- `confianza` is keyed by the SEMANTIC ProductoWeb fields (how the LLM thinks),
  not the column keys. `ficha` maps semantic -> column so the edit inputs can show
  it too (rendimiento -> return_min & return_max; comision -> management_fee_ter).
- Only `origen="web"` cards show confidence. Keys omitted by the LLM render nothing.

## Route
Direct inline by the orchestrator: 4 interdependent files already fully read
(ficha.py, server.py, cards.html, tests). No mapping/writer delegation needed.

## Tasks
- [x] T1 ficha.py: add `ProductoWeb.confianza: dict[str,int]`; semantic->column map
        (`_CONF_A_COLUMNAS` / `_confianza_por_columna`); thread per-column confidence
        into web `campos`; add `confianza` to the card.
- [x] T2 cards.html: `.conf` chip; `filaC()` row helper; read view shows confidence on
        web semantic rows (admin/prod/tipo/moneda/rendimiento/comision/descripcion);
        edit view (`inputCampo`) shows it next to each input/alloc label.
- [x] T3 server.py: step 3 of the instructions tells Claude to pass `confianza` per
        web product (and that inmuebles need none).
- [x] T4 tests/test_ficha.py: web card carries `confianza` (card + mapped campos,
        rendimiento -> return_min/max, no invented confidence on empty fields).

## Checks (TDD off per repo convention; runnable scripts, no pytest)
- uv run python tests/test_ficha.py -> ALL PASS (web-only, no DB). Verified 2026-11-25.
- JS syntax check on the cards.html module -> OK. Verified 2026-11-25.

## Next step
Done. Committed on feat/ficha-inmuebles. Push/PR remain user-owned.
