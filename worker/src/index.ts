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

import { findProducts, getProduct, opcionesAlloc, actualizarProducto, crearProducto } from "./repository";
import {
  ItemFichaSchema,
  buscarProductosFicha,
  summaryToJson,
  detailToJson,
} from "./matching";
import { buscarProducto } from "./llm_search";
import {
  construirCards,
  refrescarCard,
  ItemBDSchema,
  ProductoWebSchema,
  type Card,
} from "./cards_ficha";
import {
  construirCardsInmuebles,
  actualizarInmueble,
  crearInmueble,
  refrescarInmueble,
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

  // --- General search tools (port of find_products / get_product).
  server.registerTool(
    "find_products",
    {
      description:
        "Search investment products in the catalog (fuzzy on name/manager/code, accent-, " +
        "order- and typo-tolerant). All filters are optional.",
      inputSchema: {
        query: z.string().nullish().describe("Free text matched by fuzzy similarity; paste a full label and the closest rank first."),
        manager: z.string().nullish().describe("Filter by fund manager, e.g. 'BBVA'."),
        currency: z.string().nullish().describe("Filter by currency: 'dólares' or 'soles'."),
        asset_class: z.string().nullish().describe("Filter by asset class name/slug."),
        investment_horizon: z.string().nullish().describe("Filter by horizon, e.g. 'Corto plazo'."),
        limit: z.number().int().min(1).max(100).default(20),
        min_similarity: z.number().min(0).max(1).default(0.4),
      },
    },
    async ({ query, manager, currency, asset_class, investment_horizon, limit, min_similarity }) => {
      const results = await findProducts({
        query,
        manager,
        currency,
        assetClass: asset_class,
        investmentHorizon: investment_horizon,
        limit,
        minSimilarity: min_similarity,
      });
      const productos = results.map(summaryToJson);
      const lines = results.map((p) => `- ${p.code} · ${p.name}`).join("\n");
      return {
        content: [{ type: "text", text: `Encontrados ${results.length}:\n${lines || "(sin resultados)"}` }],
        structuredContent: { productos },
      };
    },
  );

  server.registerTool(
    "get_product",
    {
      description: "Get full detail for one product: series fees/returns and admin commissions.",
      inputSchema: { code: z.string().describe("Product code, e.g. 'BD-00314'.") },
    },
    async ({ code }) => {
      const detail = await getProduct(code);
      if (!detail) {
        return {
          content: [{ type: "text", text: `No existe el producto ${code}.` }],
          structuredContent: { producto: null },
        };
      }
      return {
        content: [{ type: "text", text: `${detail.code} · ${detail.name}` }],
        structuredContent: { producto: detailToJson(detail) },
      };
    },
  );

  // LLM-assisted search over the whole catalog (calls the Anthropic API). Returns
  // validated matches (ids verified against the catalog, detail rebuilt from the DB).
  server.registerTool(
    "buscar_producto",
    {
      description:
        "Busca productos con razonamiento de un LLM sobre el catálogo completo. Devuelve " +
        "coincidencias validadas (ids verificados contra el catálogo, sin productos inventados) " +
        "con score y razón. Si ninguno es apropiado, devuelve una lista vacía con un mensaje claro.",
      inputSchema: {
        texto: z
          .string()
          .describe("Texto libre a buscar; puede tener errores, sinónimos, abreviaturas, o referirse a una serie o administrador."),
        top_k: z.number().int().min(1).max(10).default(3),
      },
    },
    async ({ texto, top_k }) => {
      const res = await buscarProducto(texto, top_k);
      return { content: [{ type: "text", text: res.mensaje }], structuredContent: res };
    },
  );

  // Batch ficha matcher: search every financial row of a ficha patrimonial in one
  // call (by code, else fuzzy). Returns, per row, the BD match + whether web is needed.
  server.registerTool(
    "buscar_productos_ficha",
    {
      description:
        "Busca en la base TODOS los productos financieros de una ficha patrimonial en UNA sola " +
        "llamada. Por item: por código BD-xxxxx si viene, si no separa 'Administrador – Producto', " +
        "quita la clase '(A)' y busca por similitud (pg_trgm). Devuelve, por item, si se encontró, " +
        "los faltantes y requiere_web=true cuando Claude debe completarlo con búsqueda web.",
      inputSchema: { items: z.array(ItemFichaSchema).default([]) },
      annotations: { readOnlyHint: true },
    },
    async ({ items }) => {
      const res = await buscarProductosFicha(items);
      const resumen = `${res.encontrados}/${res.total} encontrados; ${(res.requieren_web as string[]).length} requieren web.`;
      return { content: [{ type: "text", text: resumen }], structuredContent: res };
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

  // --- Write tools (S3). Plain tools (no UI resource): the card UI calls them and
  // swaps in the returned card. They validate against the whitelist, coerce by kind,
  // and write parameterized SQL guarded by is_deleted = false.
  const cambiosSchema = z
    .record(z.string(), z.any())
    .describe("Mapa campo->valor (forma de la UI). Sólo claves de `campos` de la card; el código NO es editable.");

  server.registerTool(
    "actualizar_producto",
    {
      description:
        "Guarda ediciones de una card del catálogo (Postgres). Valida whitelist, convierte por " +
        "tipo y escribe por id con guard is_deleted=false. Devuelve {ok, aplicados, card, mensaje}.",
      inputSchema: {
        product_id: z.number().int(),
        cambios: cambiosSchema,
        series_id: z.number().int().nullish(),
        admin_id: z.number().int().nullish(),
        valor_usd: z.number().nullish(),
      },
    },
    async ({ product_id, cambios, series_id, admin_id, valor_usd }) => {
      const res = await actualizarProducto(product_id, series_id ?? null, admin_id ?? null, cambios);
      if (!res.ok) {
        const mensaje = "No se guardó: " + res.errores.join("; ");
        return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: false, aplicados: 0, card: null, mensaje } };
      }
      const card = await refrescarCard(product_id, series_id ?? null, admin_id ?? null, valor_usd ?? null);
      const mensaje = `${res.aplicados} campo(s) actualizado(s).`;
      return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: true, aplicados: res.aplicados, card, mensaje } };
    },
  );

  server.registerTool(
    "crear_producto",
    {
      description:
        "Crea un producto NUEVO en el catálogo (INSERT) desde una card web. `name` es obligatorio; " +
        "el código se autogenera (BD-xxxxx). Devuelve {ok, code, card, mensaje}.",
      inputSchema: {
        cambios: cambiosSchema,
        valor_usd: z.number().nullish(),
      },
    },
    async ({ cambios, valor_usd }) => {
      const res = await crearProducto(cambios);
      if (!res.ok || !res.ids) {
        const mensaje = "No se creó: " + res.errores.join("; ");
        return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: false, code: null, card: null, mensaje } };
      }
      const card = await refrescarCard(res.ids.product, res.ids.series, res.ids.admin, valor_usd ?? null);
      const mensaje = `Producto creado: ${res.code}.`;
      return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: true, code: res.code, card, mensaje } };
    },
  );

  server.registerTool(
    "actualizar_inmueble",
    {
      description:
        "Guarda ediciones de una card de inmueble en property_holding (Postgres). Valida whitelist, " +
        "convierte por tipo, escribe por id con is_deleted=false y updated_at=now(). Devuelve {ok, aplicados, card, mensaje}.",
      inputSchema: {
        holding_id: z.number().int(),
        cambios: cambiosSchema,
        valor_usd: z.number().nullish(),
      },
    },
    async ({ holding_id, cambios, valor_usd }) => {
      const res = await actualizarInmueble(holding_id, cambios);
      if (!res.ok) {
        const mensaje = "No se guardó: " + res.errores.join("; ");
        return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: false, aplicados: 0, card: null, mensaje } };
      }
      const card = await refrescarInmueble(holding_id, valor_usd ?? null);
      const mensaje = `${res.aplicados} campo(s) actualizado(s).`;
      return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: true, aplicados: res.aplicados, card, mensaje } };
    },
  );

  server.registerTool(
    "crear_inmueble",
    {
      description:
        "Crea un inmueble NUEVO en property_holding (INSERT) desde una card. `name` y `client` son " +
        "obligatorios; el código se autogenera (INM-xxxxx). Devuelve {ok, code, card, mensaje}.",
      inputSchema: {
        cambios: cambiosSchema,
        valor_usd: z.number().nullish(),
      },
    },
    async ({ cambios, valor_usd }) => {
      const res = await crearInmueble(cambios);
      if (!res.ok || !res.ids) {
        const mensaje = "No se creó: " + res.errores.join("; ");
        return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: false, code: null, card: null, mensaje } };
      }
      const card = await refrescarInmueble(res.ids.holding, valor_usd ?? null);
      const mensaje = `Inmueble creado: ${res.code}.`;
      return { content: [{ type: "text", text: mensaje }], structuredContent: { ok: true, code: res.code, card, mensaje } };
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
