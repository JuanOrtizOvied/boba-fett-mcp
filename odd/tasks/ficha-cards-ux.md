# Feature: Ficha cards UX — name diff, softer alert, promote web search, full web confidence

## Objective
Four UX refinements on the ficha cards, all requested by the user:
1. On a matched card whose name similarity is low (<95%), SHOW the actual difference
   between the ficha name and the DB name (not just a generic warning).
2. The low-similarity highlight must be noticeable but NOT the whole card in red
   (the red looked bad). Use a subtler accent (amber).
3. For low-match financial cards, move "Buscar en web" to the TOP and make it stand
   out, to invite searching the real product via web.
4. After a web search, EVERY field filled must show its confidence — including
   asset_class / geographic_focus / underlying, not only name/manager/etc.

## Route
Direct inline by the orchestrator: cards.html + ficha.py + inmuebles.py + server.py,
all fully read and tightly coupled. On branch feat/ficha-cards-ux (stacked on the
UI cache-bust fix so the new UI is observable in claude.ai).

## Decisions
- Low-sim threshold reuses UMBRAL_ALERTA = 95 (same as the existing alert).
- Name diff: show "Ficha: …" vs "BD: …" with a lightweight word-level highlight of
  the tokens that differ (accent/case-insensitive). nombre_ficha is passed by Claude
  on each ItemBD (exact ficha text); for inmuebles it's the Excel `nombre`.
- Alert restyle: amber left border + light amber bg + amber similitud + a small
  "⚠ Revisar nombre" chip. No red.
- "Buscar en web": `.btn-web` highlighted (info color). For low-sim BD cards it also
  renders prominently at the top; otherwise it stays in the bottom actions.
- Web classification: ProductoWeb gains clase_activo / foco_geografico / subyacente;
  _CONF_A_COLUMNAS maps them to asset_class / geographic_focus / underlying so their
  confidence shows on the edit form + read extras. geographic_focus stays whitelisted.

## Tasks
- [x] T1 ficha.py: ItemBD.nombre_ficha; ProductoWeb clase_activo/foco_geografico/
        subyacente; extended _CONF_A_COLUMNAS + web prefill; nombre_ficha into bd cards.
- [x] T2 inmuebles.py: nombre_ficha (Excel `nombre`) on matched inmueble cards.
- [x] T3 server.py: instructions — nombre_ficha per BD item; web products return
        clasificación (clase_activo/foco_geografico/subyacente) + their confidence.
- [x] T4 cards.html: amber alert (no red); diffHTML() name-diff block (Ficha vs BD,
        differing words marked); .btn-web highlight; promoted to top on low-sim BD.
- [x] T5 tests: test_ficha (asset_class/geo/underlying prefill+confidence),
        test_inmuebles (card nombre_ficha).

## Checks (TDD off per repo convention; runnable scripts, no pytest) — Verified 2026-11-25
- uv run python tests/test_ficha.py -> ALL PASS; test_inmuebles.py -> ALL PASS.
- JS node --check on cards.html module -> OK.

## Next step
Done. Committed on feat/ficha-cards-ux (stacked on fix/ui-cache-bust).
