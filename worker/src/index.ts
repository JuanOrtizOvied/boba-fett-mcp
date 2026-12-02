// Stateless remote MCP server on a Cloudflare Worker (migration route B).
// S0: MCP Apps proven. S1: Postgres over Hyperdrive. S2a: real ficha cards.
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";

import { findProducts, opcionesAlloc } from "./repository";
import { construirCards, ItemBDSchema, ProductoWebSchema, type Card } from "./cards_ficha";
import {
  construirCardsInmuebles,
  ItemInmuebleSchema,
  opcionesAllocInmuebles,
} from "./cards_inmuebles";

// cards.html is imported as a Text module (see wrangler.jsonc "rules"); on a Worker
// there is no filesystem to read it from at runtime.
import cardsHtml from "./cards.html";

// Content-hash the UI so the URI changes whenever cards.html changes — this busts
// the client-side resource cache per URI (same intent as the Python server's sha1
// suffix; FNV-1a is enough here, it is a cache key, not a security hash).
function contentHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const UI_URI = `ui://fichas/cards.${contentHash(cardsHtml)}.html`;

function createServer(): McpServer {
  const server = new McpServer({ name: "Boba Fett MCP (Worker)", version: "0.1.0" });

  // S1 smoke tool: proves Hyperdrive/Postgres connectivity + ported fuzzy search.
  server.registerTool(
    "buscar_catalogo",
    {
      description: "Fuzzy-search the product catalog via Hyperdrive/Postgres.",
      inputSchema: { query: z.string().describe("Product name or fragment to search for.") },
    },
    async ({ query }) => {
      const results = await findProducts({ query, limit: 5 });
      const lines = results.map((p) => `- ${p.code} · ${p.name}`).join("\n");
      return {
        content: [
          { type: "text", text: `Encontrados ${results.length}:\n${lines || "(sin resultados)"}` },
        ],
      };
    },
  );

  // Main render tool: builds all ficha cards and returns the structured_content the
  // UI draws. (Inmuebles come in S2b.)
  registerAppTool(
    server,
    "mostrar_fichas",
    {
      title: "Mostrar fichas",
      description:
        "Muestra al usuario las cards de la ficha (financieros de BD + nuevos de web). " +
        "Llamar UNA sola vez al final, con todos los ítems.",
      inputSchema: z.object({
        productos_bd: z.array(ItemBDSchema).default([]),
        productos_web: z.array(ProductoWebSchema).default([]),
        inmuebles: z.array(ItemInmuebleSchema).default([]),
        titulo: z.string().default("Productos de la ficha patrimonial"),
      }),
      _meta: { ui: { resourceUri: UI_URI } },
    },
    async ({ productos_bd, productos_web, inmuebles, titulo }) => {
      const { cards: cardsFin, total: totalFin } = await construirCards(productos_bd, productos_web);
      const cardsInm = await construirCardsInmuebles(inmuebles);
      const totalInm = cardsInm.reduce((s, c) => s + ((c.valor_usd as number | null) || 0), 0);
      const cards = [...cardsFin, ...cardsInm];
      const total = totalFin + totalInm;

      // Dropdowns: union of the catalog and property_holding distinct allocation names.
      const opciones = await opcionesAlloc();
      const opInm = await opcionesAllocInmuebles();
      for (const [col, valores] of Object.entries(opInm)) {
        opciones[col] = [...new Set([...(opciones[col] ?? []), ...valores])].sort();
      }

      const deBd = cards.filter((c: Card) => c.origen === "bd").length;
      const deInm = cards.filter((c: Card) => c.origen === "inmueble").length;
      const deWeb = cards.length - deBd - deInm;
      const resumen =
        `${cards.length} ítems (${deWeb} nuevos, ${deInm} inmuebles, ${deBd} de base de datos), ` +
        `total USD ${Math.round(total).toLocaleString("en-US")}.`;

      return {
        content: [{ type: "text", text: resumen }],
        structuredContent: { titulo, total_usd: total, cards, opciones },
      };
    },
  );

  // UI resource (MCP App): the cards grid. CSP allows unpkg because cards.html loads
  // the ext-apps app bridge from there.
  registerAppResource(
    server,
    "Fichas UI",
    UI_URI,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: UI_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: cardsHtml,
          _meta: {
            ui: { csp: { resourceDomains: ["https://unpkg.com"] }, prefersBorder: false },
          },
        },
      ],
    }),
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext): Response | Promise<Response> {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
