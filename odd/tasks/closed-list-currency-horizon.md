# Feature: Closed lists for currency and investment_horizon (text enums)

## Objective
`currency` (Moneda) and `investment_horizon` (Horizonte) currently accept any free
text. Make them CLOSED lists: a `<select>` in the UI that guides, AND server-side
validation that rejects/canonicalizes off-list values — same discipline as the
existing geographic_focus enforcement, but for TEXT fields (not jsonb alloc).

## Source evidence (DB distinct values, verified 2026-11-26)
- catalog_product.currency: `dólares` (441), `soles` (83).
- property_holding.currency: `dólares` (63).
- catalog_product_series_admin.billing_currency: `dólares` (528), `soles` (87).
- catalog_product.investment_horizon: `Largo plazo` (295), `Mediano plazo` (125), `Corto plazo` (104).
- property_holding.investment_horizon: `Largo plazo` (63).
- No nulls/junk. Lists are fully determined by the data.

## Decisions
- Moneda whitelist: `dólares`, `soles`. Applied to BOTH currency fields
  (currency AND billing_currency — same domain; user said "moneda").
- Horizonte whitelist: `Corto plazo`, `Mediano plazo`, `Largo plazo`.
- New mechanism for TEXT enums (alloc enforcement is jsonb-only): `editar.TEXT_ENUM`
  (single source of truth) + `validar_text_enum(col, value)` that normalizes
  (accent/case-insensitive) and maps to the CANONICAL value, else errors.
- UI: `estricto` text field renders a plain `<select>` of `opciones`
  (alloc fields keep their name+pct select). Optional field keeps an empty option.
- Server validation is the real guarantee; the dropdown only guides.

## Tasks
- [x] T1 editar.py: MONEDA/HORIZONTE constants + TEXT_ENUM; validar_text_enum();
        estricto+opciones for text enum in _campo_dict; validate+canonicalize in
        actualizar_producto + crear_producto.
- [x] T2 inmuebles.py: _coerce_cambios validates text enum; _campo_dict_inmueble
        marks estricto+opciones for currency/investment_horizon (via editar.TEXT_ENUM).
- [x] T3 cards.html: inputCampo renders <select> for estricto non-alloc fields;
        guardar() reads select[data-key].
- [x] T4 server.py: instructions note currency/horizonte are closed lists.
- [x] T5 tests: test_editar + test_inmuebles cover canonicalization, rejection,
        estricto/opciones flags.

## Checks (TDD off; runnable scripts, no pytest)
- uv run python tests/test_editar.py / test_ficha.py / test_inmuebles.py -> PASS.
- JS node --check on cards.html module -> OK.

## Route
Direct inline: editar.py is the single source of truth; inmuebles/cards/server are
tightly coupled thin extensions. Branch feat/closed-list-currency-horizon.

## Next step
Implement T1-T5, run checks, commit.
