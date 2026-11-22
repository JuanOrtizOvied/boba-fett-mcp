# Boba Fett MCP

A [FastMCP](https://gofastmcp.com) server that exposes the `boba-fett-backend`
catalog of investment products to Claude through an MCP connector.

## Tools

| Tool | What it does |
|------|--------------|
| `find_products` | Search products by free text (name/code/manager) and optional filters: `manager`, `currency`, `asset_class`, `investment_horizon`, `limit`. Fuzzy via `pg_trgm`. |
| `get_product`  | Full detail for one `code`: product fields + all series (fees/returns) + admin series (custody/commissions). |
| `buscar_producto` | LLM-assisted search over the whole catalog (products + series + administrators). Tolerates typos, synonyms, abbreviations, and references to a series or administrator. The model only ranks (returns `producto_id`, `score`, `razon`); each verified match is then enriched with the **full detail** read straight from the three tables (`detalle`: product fields + all series + all admin series). Ids are verified against the catalog, so no hallucinated products, and the data is authoritative (DB-sourced, not model-generated). Needs `ANTHROPIC_API_KEY`. |

Tools return typed structured data, so Claude renders the results in chat and can
filter, compare or answer follow-up questions over them.

## Setup

```bash
uv venv --python 3.10
uv pip install -e .
cp env.example .env   # then edit DATABASE_URL
```

`DATABASE_URL` points at the catalog database, e.g.
`postgresql://admin:pass@localhost:5432/boba-fett-backend`.

## Run

```bash
uv run boba-fett-mcp        # stdio transport
```

## Use as a Claude connector

Add it to your MCP client config (stdio). Example for Claude Desktop
(`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "boba-fett": {
      "command": "uv",
      "args": ["--directory", "/Users/juan/PROJECTS/boba-fett-mcp", "run", "boba-fett-mcp"],
      "env": {
        "DATABASE_URL": "postgresql://admin:pass@localhost:5432/boba-fett-backend"
      }
    }
  }
}
```

Restart the client; the `find_products` and `get_product` tools appear under the
`boba-fett` connector.

## Data model

- `catalog_product` — product (join key `code`); `asset_class`, `geographic_focus`,
  `underlying` are JSONB arrays of `{name, slugs, percentage}`.
- `catalog_product_series` — fees/returns per series (`product_code` → `code`).
- `catalog_product_series_admin` — custody/commissions per series.

All queries exclude soft-deleted rows (`is_deleted = false`).
