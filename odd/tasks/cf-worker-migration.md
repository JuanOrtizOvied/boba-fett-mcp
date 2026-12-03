# Feature: Migrate the MCP server to a Cloudflare Worker (TypeScript) for production with Claude

## Objective
Re-implement the current Python FastMCP server as a REMOTE MCP server running on a
Cloudflare Worker, so Claude can use it in production (stable HTTPS endpoint on the
edge, no laptop/quick-tunnel). Chosen explicitly by the user (route B) over keeping
the Python server behind a named tunnel (route A).

## Why a rewrite (not a port)
- A Worker is a request/response handler, NOT a long-lived ASGI server; FastMCP 2.x
  (`mcp.run()`, `fastmcp.apps`) does not run on it.
- Python Workers exist and even support asyncpg + Hyperdrive, but not FastMCP, so TS
  is the pragmatic target.
- The business logic (SQL, fuzzy matching, coercion, enum validation) is portable in
  concept but must be rewritten in TypeScript.
- `cards.html` is host-agnostic HTML and is REUSED as-is (served as the ui:// resource).

## Verified package versions (npm registry, 2026-12-02)
- `agents` = 0.34.1 — `createMcpHandler` from `agents/mcp/server`.
- `@modelcontextprotocol/server` = 2.4.0 — the v2 SDK `McpServer` (NOT the old
  `@modelcontextprotocol/sdk`); this is what ext-apps v2 and createMcpHandler use.
- `@modelcontextprotocol/ext-apps` = 2.0.4 — `./server` export: registerAppTool,
  registerAppResource, RESOURCE_MIME_TYPE (`text/html;profile=mcp-app`).
- Worker has no filesystem: `cards.html` is imported as a Text module via wrangler
  `rules: [{ type: "Text", globs: ["**/*.html"] }]`, not read with node:fs.

## Grounded stack (verified against docs 2026-12-01)
- Transport/handler: Cloudflare Agents SDK `createMcpHandler` (stateless, Streamable
  HTTP) wrapped in the Worker `fetch`. `McpAgent` (Durable Objects) is legacy — avoid
  unless we need shared state. (blog.cloudflare.com/remote-model-context-protocol-servers-mcp)
- MCP server: `McpServer` from the official TS SDK, created inside the handler factory.
- MCP Apps (the cards): `@modelcontextprotocol/ext-apps/server` — `registerAppResource`
  (serves ui:// HTML, `text/html;profile=mcp-app`, `_meta.ui` CSP) + `registerAppTool`
  (`_meta.ui.resourceUri` links tool→UI). This is the same pattern as Claude's own MCP
  Apps quickstart. (claude.com/docs/connectors/building/mcp-apps/quickstart)
- Postgres: Hyperdrive binding (`env.HYPERDRIVE.connectionString`) + `pg` (node-postgres
  >=8.16.3), `nodejs_compat`, `compatibility_date >= 2024-09-23`.
  (developers.cloudflare.com/hyperdrive/examples/connect-to-postgres)
- LLM (llm_search/buscar_producto): call the Anthropic API via `fetch` from the Worker
  (no Python SDK); key in a Worker secret.

## Open decisions / blockers
- [~] **DB reachability from Cloudflare** (BLOCKS S1, not S0): user says the DB is
      reachable via `DATABASE_URL` — but that proves reachability FROM THIS MACHINE,
      not from the Cloudflare edge. Still to confirm: is the Postgres host public +
      TLS (managed provider → Hyperdrive direct) or local/private (→ Cloudflare Tunnel
      / workers-vpc)? Resolve before S1. S0 proceeds in parallel (no DB needed).
- [ ] Auth model: start authless (like the CF template) with a hard-to-guess URL, or
      add OAuth/bearer from the start. Default proposal: authless first, token later.
- [ ] Repo layout: new `worker/` directory in this repo (Python server kept as the
      reference during migration), separate package.json + wrangler.jsonc.
- [ ] Risk: no single end-to-end example combining `createMcpHandler` + ext-apps on
      Workers — de-risk with a spike (S0) before porting everything.

## Planned slices (delivery > 400 lines -> chained; strategy ask-on-risk)
- [~] S0 Spike (IN PROGRESS, route: direct inline — greenfield, APIs freshly verified):
        scaffold Worker (wrangler) + 1 trivial tool + 1 MCP App resource (serve a card
        shell). Deploy preview, confirm Claude RENDERS a card from the Worker. Gate: if
        MCP Apps doesn't work via createMcpHandler, reassess (McpAgent fallback). No DB.
        Local half (install + typecheck + wrangler dev /mcp) is doable here; the render
        confirmation needs the user to connect Claude to the deployed/tunneled Worker.
- [~] S1 DB layer (IN PROGRESS, route: direct inline — exact SQL ported from
        repository.py): `worker/src/db.ts` (per-request pg Client over the Hyperdrive
        binding; Hyperdrive pools server-side) + `worker/src/repository.ts` (findProducts
        = buscar_productos_ficha, getProduct = load-by-code) with parameterized SQL,
        is_deleted guard, pg_trgm/unaccent preserved verbatim. pg 8.23.1 (Worker-safe,
        NUMERIC→string handled by toNumber; jsonb pre-parsed, parseAllocations handles
        both). Smoke tool `buscar_catalogo` added to index.ts. `tsc --noEmit` exit 0.
        VERIFIED LIVE: Hyperdrive config id da5d45ddfa224b289ff34a6dc00b7c96 bound;
        deployed; `buscar_catalogo` query "fondo" returned 5 real products from Postgres
        via Hyperdrive (pg_trgm/unaccent working on the managed DB). S1 DONE.
        NOTE for S3 (writes): Hyperdrive caches by default → consider disabling cache or
        a short max_age so edited products don't show stale data in the card.
- [~] S2 Read tools: mostrar_fichas + card builders. Sub-sliced S2a/S2b.
    - [x] S2a (DONE, verified live): worker/src/fields.ts (editable-field descriptors,
          read-side of editar.py: Campo lists, ALLOC_ENUM/TEXT_ENUM, display/formatAlloc,
          camposDeCard/camposPrefill), repository.ts +loadByCodes +opcionesAlloc,
          cards_ficha.ts (zod ItemBD/ProductoWeb schemas + helpers + _card_desde_bd +
          construirCards), index.ts registers mostrar_fichas (app, UI_URI) + UI resource
          serving cards.html (CSP unpkg.com). UI_URI = content-hash (FNV-1a) for cache
          bust. tsc exit 0; deployed; tools/call mostrar_fichas with a BD + a web product
          returned correct resumen, cards (21 campos each, estricto/opciones right, pct &
          alloc formatting right), total, and opciones. REMAINING: user confirms the card
          UI renders in claude.ai.
    - [x] S2b (DONE, verified live): worker/src/cards_inmuebles.ts (zod ItemInmueble,
          _PAIS_A_GEO + geoFocusDePais, inmueble _ALLOC_ENUM (geographic_focus +
          binary underlying), gestor Perú/Exterior, CAMPOS, campos_de/prefill_inmueble,
          _card_desde_row/_card_nuevo, by-code + fuzzy matching, opcionesAllocInmuebles).
          mostrar_fichas now takes `inmuebles`, merges cards + option dropdowns, and the
          resumen counts inmuebles. tsc exit 0; deployed; a BD product + a new inmueble
          (país Peru) returned correct counts/total and the país→geo + gestor + closed-
          list underlying derivation (Perú | 100, Propiedades Directas Perú, etc.).
  S2 COMPLETE (render path). Still pending: user visual confirm in claude.ai.
- [x] S3 Write tools (DONE; actualizar verified live, create paths code-complete):
        fields.ts +write-side (coerce, parseAlloc/slug, validarAllocEnum/validarTextEnum,
        FIELDS/TABLA_SQL), db.ts +withTransaction/isUniqueViolation, repository.ts
        +actualizarProducto/crearProducto/fetchForRefresh, cards_ficha.ts +refrescarCard,
        cards_inmuebles.ts +coerceCambios/actualizarInmueble/crearInmueble/refrescarInmueble
        (inmueble closed list = ALLOC_ENUM_INMUEBLE), index.ts registers the 4 write tools
        (actualizar_producto, crear_producto, actualizar_inmueble, crear_inmueble) returning
        {ok, aplicados|code, card, mensaje}. tsc exit 0; deployed (Version 2d43b867).
        VERIFIED LIVE: actualizar_producto on BD-00261 (product 258/series 273/admin 428) —
        currency "Dolares"→canonical "dólares" (ok, aplicados 1, card refreshed intact, no
        data change); geographic_focus "Narnia | 50" rejected (ok=false, rollback, nothing
        written). NOT live-verified (would insert persistent prod rows, no un-create tool):
        crear_producto, crear_inmueble, actualizar_inmueble — parity-ported + tsc-clean,
        share the validated coerce path with the verified actualizar. Offer live-create test.
        RESOLVED (Hyperdrive cache): caching is ON by default (max_age 60s) and is NOT
        invalidated on write, so a 2nd edit of the same row within 60s could read a stale
        card via refrescar. User chose to disable caching on config
        da5d45ddfa224b289ff34a6dc00b7c96 (`wrangler hyperdrive update --caching-disabled`,
        modified 2026-12-03). Read-backs are now always fresh; negligible cost (low-volume
        internal tool). Reconsider a per-config cache split only if read volume grows (S5).
- [~] S4 Search/matching tools. Sub-sliced S4a (ficha matching, no external dep) /
        S4b (LLM search, needs a Worker secret).
    - [x] S4a (DONE, verified live): matching.ts (port of ficha.py matching — ItemFicha
          schema, separar() manager/producto/clase, elegirSerie() by class/currency,
          SQL_BY_CODE/FUZZY/SERIES/ADMIN, buscarUno/buscarProductosFicha; + summaryToJson/
          detailToJson snake_case mappers). index.ts replaces the S1 buscar_catalogo smoke
          tool with find_products, get_product, buscar_productos_ficha (readOnlyHint).
          cards_ficha.ts exports cardDesdeBd + monedaBd. tsc exit 0; deployed (Version
          e8c14c9e). VERIFIED LIVE: buscar_productos_ficha on 3 rows — por_codigo match
          (sim 100), free-text "Sabbi - Fondo de fondos (A)" split+fuzzy match (admin/prod/
          clase correct), nonexistent -> requiere_web. NOTE: fuzzy similitud can exceed 100
          (score + 0.3 manager + 0.1 currency bonuses, round(score*100)) — faithful to
          Python (no clamp); not a regression. find_products + get_product also verified.
    - [x] S4b (DONE, verified live): repository.fetchCatalog port (array_agg series+admins);
          llm_search.ts (port of llm_search.py) — buscarProducto(texto, topK) reads the
          catalog, calls the Anthropic REST API via fetch (POST /v1/messages, x-api-key +
          anthropic-version 2026-10-21, model claude-haiku-5-5 default / ANTHROPIC_MODEL
          override, output_config.effort low, system[instructions + catalog with
          cache_control ephemeral]), parses the JSON array (code-fence tolerant), validates
          ids against the catalog (no hallucinations), enriches top_k via getProduct +
          detailToJson. index.ts registers buscar_producto. db.ts WorkerEnv +ANTHROPIC_API_KEY
          /ANTHROPIC_MODEL. User set the secret (wrangler secret put ANTHROPIC_API_KEY).
          tsc exit 0; deployed (Version ac09c3ef). VERIFIED LIVE: "fondo d fondos sabi"
          (typos) -> BD-00261 (0.9) + BD-00358 (0.88) with reasoning, ids verified, detail
          from DB. Graceful fallbacks for empty query / missing key / API error / bad JSON.
  S4 COMPLETE. Worker tool surface now matches the Python server.
- [~] S5 Prod: auth (DEFERRED by user — authless for now, risk acknowledged: the public
        /mcp URL exposes the catalog + Anthropic key), custom domain (optional, not set up),
        connector config + docs.
    - [x] Parity fix: Worker McpServer now advertises `instructions` (port of server.py
          _INSTRUCCIONES, the ficha workflow) + serverInfo name "boba-fett-mcp". Verified
          live on initialize (4206 chars). Deployed Version 023dfc65.
    - [x] Docs: worker/README.md (endpoint, how to connect in claude.ai, tool table,
          bindings/secrets, dev/deploy, architecture, authless caveat).
    - [ ] Auth (bearer/OAuth) — deferred by user decision.
    - [ ] Custom domain — optional, needs a domain the user controls.
    - [ ] User visual confirm: connect the Worker in claude.ai and call mostrar_fichas to
          see the cards render (pending since S2).

## S0 progress (2026-12-02)
Scaffold created under `worker/` (package.json, wrangler.jsonc, tsconfig.json,
src/index.ts, src/card.html, src/html.d.ts). Local half of the spike PASSES:
- `npm install` OK. Peer-dep facts discovered: ext-apps 2.0.4 needs **zod ^4**, and
  wrangler 4.170 needs **@cloudflare/workers-types ^5**.
- `npx tsc --noEmit` → exit 0 (APIs compile as used).
- `wrangler dev --local` boots; `POST /mcp` initialize → serverInfo "Boba Fett
  Worker (spike)", caps tools+resources.
- `tools/list` → `spike_card` with `_meta.ui.resourceUri = ui://boba-fett/spike-card.html`.
- `resources/list`/`read` → card served as `text/html;profile=mcp-app` (3066 bytes).
- `tools/call spike_card` → returns `structuredContent` (message+timestamp). The
  tool→UI link lives on the tool DEFINITION (not the call result), as expected.
DEPLOYED to Cloudflare (account sabbi-tecnologia): public URL
`https://boba-fett-worker.sabbi-tecnologia.workers.dev` — MCP endpoint `/mcp`
verified live (HTTP/2 200, initialize returns serverInfo). Stable URL (workers.dev),
not an ephemeral tunnel.
REMAINING (only the visual gate): user adds this URL as a connector in claude.ai and
calls `spike_card` to confirm the card RENDERS. Once confirmed, S0 is DONE and S1
(Hyperdrive + pg) can start — pending the Postgres public-reachability answer.

## Checks
- wrangler dev (local) + a deployed preview URL.
- Claude connects to the Worker and renders cards end to end.
- Parity tests against the Python behavior for a sample ficha.

## Next step
Resolve the DB-reachability question, then start S0 (spike) to de-risk MCP Apps on
the Worker before porting the rest.
