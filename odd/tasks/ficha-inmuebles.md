# Feature: Read + match + edit inmuebles (property_holding) in the ficha cards

## Objective
Extend the ficha-patrimonial flow so real-estate holdings (inmuebles) are also
read from the Excel, matched against the `property_holding` table (add/update,
no web search), and rendered as editable cards. Every card (financial and
inmueble) shows its similarity percentage with the DB. Card order: new financial
assets first, then inmuebles, then financial assets found in the DB.

## Source evidence (verified 2026-11-24)
- Excel sheet "Sabbi" has an inmuebles table with header:
  `Códigos | Inmuebles (u otras propiedades) | Pais | Pertenencia | % de Pertenencía | Valor estimado (USD) | Monto de alquiler mensual (USD) | Uso de la propiedad`.
  Rows: one `No aplica` (Jacinto Lara, uso propio) + `INM-00055/56/57` (rent).
- `property_holding` is a SINGLE flat table (no series/admin):
  id, code(text INM-xxxxx), client(NOT NULL), name, manager, administrator,
  asset_class/geographic_focus/underlying(jsonb [{name,slugs,percentage}]),
  currency, investment_horizon, usage, flows_min/max, return_min/max,
  ownership_pct, estimated_value_usd, monthly_rent_usd, is_deleted,
  created_at, updated_at.
- INM-00055/56/57 already exist (client "Pedro de Zavala") -> UPDATE.
  Jacinto Lara has no code -> CREATE. Max code INM-00058 (next INM-00059).
- jsonb fields differ from financial mainly by the property country; DB convention
  for direct real estate: asset_class "Inmobiliario Directo", geographic_focus
  "<Pais>", underlying "Propiedades Directas <Pais>".

## Product decisions
- `client` is editable and Claude-prefilled from the ficha; required to create.
- Fuzzy inmueble matching is scoped to `client` when known (per-client holdings).
- Similarity: code match = 100, fuzzy = round(score*100), no match / web = 0 ("Nuevo").
- Inmueble card `valor_usd` = estimated_value_usd (full, matches Excel Total);
  ownership_pct shown as its own field. No ownership-adjustment of the total.
- No web step for inmuebles (server never searches; inmuebles need no web gap).
- geographic_focus is a strict whitelist (BD values): EEUU, Desarrollados ex-US,
  Emergentes ex-Perú, Latam ex-Perú, Perú. Single source of truth:
  `editar.GEO_FOCUS_PERMITIDOS` / `editar.ALLOC_ENUM`. The Excel brings the raw
  country, so the prefill maps país -> bucket (`geo_focus_de_pais`, `_PAIS_A_GEO`);
  unknown country leaves geographic_focus EMPTY. asset_class is always
  "Inmobiliario Directo". underlying for inmuebles is BINARY: "Propiedades Directas
  Perú" when país is Perú, else "Propiedades Directas Exterior" (any other/unknown
  country). Only geographic_focus is whitelisted/enforced; underlying stays free text
  (financial products have many underlying values). (2026-11-25)
- The dropdown GUIDES and ENFORCES: strict alloc fields carry `estricto=true` + their
  closed `opciones` on the campo descriptor; the UI renders a `<select>` from those
  per-card options (not the shared `data.opciones`, so each context gets its own
  list), and the server REJECTS any off-list value on save via
  `editar.validar_alloc_enum(col, v, enum)`. Enforced fields:
  - geographic_focus (both products and inmuebles): the 5 BD buckets.
  - underlying (INMUEBLES ONLY): Propiedades Directas Perú / Propiedades Directas
    Exterior. Financial products keep underlying free text, so it is NOT in
    editar.ALLOC_ENUM; inmuebles uses its own `_ALLOC_ENUM` (geographic_focus +
    underlying) passed to validar_alloc_enum. Existing property_holding rows already
    use only these 2 values. UI enforcement isn't trusted; server validation is the
    real guarantee. (2026-11-25)
- gestor (manager) and administrador (administrator) prefill: binary by país, SAME
  value in both fields. Perú -> "Inversiones directas en propiedades empresas Peru";
  else -> "Inversiones directas en propiedades fuera de peru". Exact text reused from
  existing property_holding rows (no accent / BD casing) so new inmuebles group with
  them; free text, not whitelisted/enforced. (2026-11-25)

## Field kinds (property_holding, `code` excluded, is_deleted/timestamps excluded)
- text : client, name, manager, administrator, currency, investment_horizon, usage
- alloc: asset_class, geographic_focus, underlying
- pct  : return_min/max, flows_min/max, ownership_pct (stored as fraction)
- num  : estimated_value_usd, monthly_rent_usd

## Route
Direct implementation by the orchestrator: full context already loaded here, the
change is tightly interdependent across ficha.py/server.py/cards.html + new
module, so a cold writer would add round-trips and incoherence risk. Recorded per
ODD route-declaration.

## Tasks
- [x] T1 inmuebles.py (NEW): INMUEBLE_FIELDS whitelist (17) + campos builder, reuse
        editar.coerce/display/parse_alloc. Prefill derivation from Pais for new.
- [x] T2 inmuebles.py: matching (by INM code / fuzzy by name scoped to client,
        pg_trgm+unaccent) returning similitud; card builder (origen="inmueble").
- [x] T3 inmuebles.py: actualizar_inmueble / crear_inmueble (next INM code) /
        refrescar_inmueble. Parameterized, is_deleted guard, set updated_at=now().
- [x] T4 ficha.py: add `similitud` to ItemBD; construir_cards carries similitud on
        financial cards (web=0, code=100, fuzzy=round(score*100)).
- [x] T5 server.py: mostrar_fichas accepts `inmuebles`; new tools
        actualizar_inmueble / crear_inmueble; ItemInmueble model; instructions
        updated to READ the inmuebles table (removed "IGNORA inmuebles") and thread
        similitud; opciones union of catalog + property_holding alloc values.
- [x] T6 cards.html: similitud row on every card; three sections (Nuevos /
        Inmuebles / En la base de datos); guardar() routes inmueble create/update;
        inmueble read view shows País + Alquiler/mes, hides "Buscar en web".
- [x] T7 Tests: tests/test_inmuebles.py (prefill, coercion/whitelist, Client
        registers new tools + mostrar_fichas accepts inmuebles, live-DB match by
        code / non-match, update round-trip + revert, create + hard-delete cleanup).

## Checks (TDD off per repo convention; session "strict TDD" flag conflicts -> disclosed)
- uv run python tests/test_inmuebles.py -> ALL PASS (incl. live DB).
- uv run python tests/test_ficha.py -> green. tests/test_editar.py -> green.
- JS syntax check on cards.html module -> OK.
- E2E mostrar_fichas with web+BD+INM-by-code+new INM: 4 cards, similitud on all,
  total includes inmueble values, Perú flows into geographic_focus options.

## Next step
Done. Delivery (commit/PR) user-owned — still on `main`, nothing committed.
