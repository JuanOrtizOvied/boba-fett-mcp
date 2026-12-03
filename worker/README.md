# Boba Fett MCP — Cloudflare Worker

Remote MCP server (TypeScript) that re-implements the Python FastMCP server as a
stateless Cloudflare Worker, so Claude can use it in production over a stable HTTPS
endpoint on the edge. The business logic (SQL, fuzzy matching, coercion, closed-list
validation, LLM search) is a faithful port of `src/boba_fett_mcp/`; `cards.html` is
reused as-is and served as the `ui://` MCP App resource.

## Endpoint

```
https://boba-fett-worker.sabbi-tecnologia.workers.dev/mcp
```

Stateless Streamable HTTP (`createMcpHandler` from the Cloudflare Agents SDK). The
`initialize` response advertises the ficha workflow as server `instructions`.

## Connect it to Claude (claude.ai)

Settings → Connectors → **Add custom connector** → paste the `/mcp` URL above → save,
then enable it in a chat. Calling `mostrar_fichas` renders the editable ficha cards.

> **Auth:** the endpoint is currently **authless** — the hard-to-guess URL is the only
> barrier. Anyone with the URL can read/write the catalog and spend the Anthropic key.
> Fine for a private test; add a bearer token or OAuth before real production traffic.

## Tools

| Tool | Purpose |
|------|---------|
| `find_products` | Fuzzy catalog search (name/manager/code) with filters. |
| `get_product` | Full detail for one product (series + admin commissions). |
| `buscar_producto` | LLM-assisted search over the whole catalog (Anthropic API). |
| `buscar_productos_ficha` | Batch-match every financial row of a ficha (by code / fuzzy). |
| `mostrar_fichas` | Render the editable ficha cards (MCP App) — the user deliverable. |
| `actualizar_producto` / `crear_producto` | Update / insert a catalog product. |
| `actualizar_inmueble` / `crear_inmueble` | Update / insert a property holding. |

## Bindings & secrets

- `HYPERDRIVE` — Hyperdrive config `da5d45ddfa224b289ff34a6dc00b7c96` (Postgres over the
  edge). Query **caching is disabled** on this config so edited cards read back fresh.
- `ANTHROPIC_API_KEY` — **secret**, required only by `buscar_producto`:
  `npx wrangler secret put ANTHROPIC_API_KEY`
- `ANTHROPIC_MODEL` — optional var; defaults to `claude-haiku-5-5`.

## Develop & deploy

```bash
npm install
npm run typecheck     # tsc --noEmit
npm run dev           # wrangler dev  (local, http://127.0.0.1:8787/mcp)
npm run deploy        # wrangler deploy
```

## Architecture

- `createMcpHandler` (stateless) wraps the Worker `fetch`; a fresh `McpServer` per request.
- `@modelcontextprotocol/server` `McpServer` + `@modelcontextprotocol/ext-apps` MCP App
  (`registerAppTool` / `registerAppResource`) serve `cards.html` as the `ui://` resource.
- `pg` (node-postgres) over the Hyperdrive binding; per-request `Client`, Hyperdrive pools
  server-side. Parameterized SQL only, `is_deleted = false` guard throughout.
- No filesystem: `cards.html` is imported as a Text module (wrangler `rules`). The UI URI
  is content-hashed (FNV-1a) so a changed `cards.html` busts the client cache.
