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

// Server instructions (port of server.py _INSTRUCCIONES): the ficha workflow Claude
// follows. Advertised in the MCP initialize response so a connected client knows when
// to call buscar_productos_ficha -> (web) -> mostrar_fichas, and how to edit cards.
const INSTRUCCIONES = `Catálogo de productos de inversión organizados por ADMINISTRADOR -> PRODUCTO -> SERIE.

Herramientas de búsqueda general:
- find_products: búsqueda por texto libre (nombre/administradora/código), con filtros.
- get_product(code): detalle completo de un producto (series y comisiones).
- buscar_producto: búsqueda asistida por LLM sobre todo el catálogo.

REGLA PRINCIPAL (OBLIGATORIA): cada vez que el usuario suba un Excel/archivo con una
tabla cuyo encabezado incluya "Códigos" y "Cuenta bancaria y nombre exacto de la
inversión", DEBES ejecutar el flujo de ficha completo y SIEMPRE terminar llamando a
\`mostrar_fichas\`. El entregable para el usuario son las CARDS: un resumen de texto o una
tabla en el chat NO reemplaza a \`mostrar_fichas\`. No pidas confirmación para mostrarlas.

FLUJO PARA UNA FICHA PATRIMONIAL (Excel que sube el usuario) — en este orden:
1. Lee el archivo con tu herramienta de código. Hay DOS tablas que debes procesar
   (IGNORA solo la tabla de "Deudas"):
   a) ACTIVOS FINANCIEROS: encabezado "Códigos" + "Cuenta bancaria y nombre exacto de la
      inversión". Cada fila hasta "Total" es un producto; el nombre viene como
      "Administrador – Producto" (guion largo), a veces "(Falta dato) – Producto" o con la
      clase al final, ej. "(A)".
   b) INMUEBLES: encabezado "Códigos" + "Inmuebles (u otras propiedades)" + "Pais" +
      "Pertenencia" + "% de Pertenencía" + "Valor estimado (USD)" + "Monto de alquiler
      mensual (USD)" + "Uso de la propiedad". Cada fila hasta "Total" es un inmueble. El
      código es "INM-xxxxx" o "No aplica" (nuevo). Determina el \`cliente\` del inmueble a
      partir de la ficha (cabecera "Nombres y Apellidos" o las notas, p.ej. "a nombre de X").
2. Llama a \`buscar_productos_ficha\` UNA sola vez con TODAS las filas financieras.
3. Para cada resultado financiero con requiere_web=true, usa TU búsqueda web (este servidor
   NO busca en la web) SOLO para los datos de PRODUCTO que son públicos: administrador/gestor,
   tipo, moneda, serie/clase, una descripción breve y la CLASIFICACIÓN: \`clase_activo\` (asset class),
   \`foco_geografico\` (USA SOLO: EEUU, Desarrollados ex-US, Emergentes ex-Perú, Latam ex-Perú,
   Perú) y \`subyacente\` (underlying), cada uno como líneas 'Nombre | pct'.
   Los campos de SERIE casi nunca están en la web como dato crudo: NO los busques, DERÍVALOS
   siguiendo la skill oficial \`sabbi-bd-llenado-cma-v2\` (es la única vigente; aplica SUS reglas y
   las que ella referencie). Si no la tienes cargada, déjalos vacíos.
   - \`comision\` (TER con IGV) = comisión unificada × 1,18 para FMIV peruanos; ETF extranjero =
     expense ratio sin IGV; si no la encuentras, 0.
   - \`rendimiento\` (rentabilidad) y los flujos: NO los estimes aquí con topes ni reglas propias.
     Salen de la metodología CMA de la skill (necesita precios/targets/dividendos que la card no
     tiene); si no puedes calcularlos con esa metodología, DÉJALOS VACÍOS (se completan en el
     llenado de la BD). Los mínimos pueden ser negativos.
   - \`monto_minimo_ingreso\` (USD) y \`costo_fijo_venta\` (USD): 0 si no hay un valor conocido.
   - \`permanencia_minima\` (meses), \`salida_antes_plazo\` ('permitida' | 'no permitida'),
     \`penalidad\` (ej. '5%'), \`tiene_seguro\` ('Sí' | 'No'), \`fecha_vencimiento\` (AAAA-MM-DD):
     SOLO si aparecen en la ficha/prospecto del producto; si no, omítelos (quedan vacíos).
   CITA las fuentes en \`fuentes\`. Incluye \`confianza\`: un mapa 0-100 por campo (claves:
   administrador, producto, serie, tipo, moneda, rendimiento, comision, descripcion,
   clase_activo, foco_geografico, subyacente, monto_minimo_ingreso, permanencia_minima,
   salida_antes_plazo, penalidad, tiene_seguro, fecha_vencimiento, costo_fijo_venta); para los
   valores DERIVADOS por regla usa una confianza media/baja; omite las claves que no completes.
   \`moneda\` es lista cerrada: usa SOLO "dólares" o "soles". El horizonte es lista cerrada:
   "Corto plazo", "Mediano plazo" o "Largo plazo". Los INMUEBLES NO requieren búsqueda web ni
   confianza.
4. PASO FINAL OBLIGATORIO: llama a \`mostrar_fichas\` UNA sola vez con:
   - \`productos_bd\`: los financieros encontrados en BD. En cada uno pasa \`similitud\` =
     round(score*100) del resultado de buscar_productos_ficha (100 si el score fue "por_codigo")
     y \`nombre_ficha\` = el texto EXACTO del nombre como aparece en la ficha (para resaltar la
     diferencia con el nombre de la BD cuando la similitud es baja).
   - \`productos_web\`: los financieros completados por web.
   - \`inmuebles\`: TODAS las filas de inmuebles (el servidor los busca en property_holding,
     por código o por nombre, y calcula la similitud).
   Hazlo SIEMPRE, aunque falten datos o aunque algunos no se hayan encontrado: muestra lo que
   haya. Recién después da un resumen de 2-3 líneas. NUNCA entregues la ficha como tabla/texto
   en lugar de llamar a \`mostrar_fichas\`. Cada card muestra su % de similitud con la BD y las
   cards se ordenan: primero los nuevos (web), luego los inmuebles, luego los de BD.

En la UI el usuario puede EDITAR cualquier campo de una card (salvo el código) y guardarlo;
las cards financieras llaman a \`actualizar_producto\`/\`crear_producto\` y las de inmueble a
\`actualizar_inmueble\`/\`crear_inmueble\`. Si el usuario toca "Buscar en web" en una card
financiera, te llegará un mensaje pidiendo datos actualizados: búscalo en la web, cita
fuentes y vuelve a llamar \`mostrar_fichas\` con el dato corregido.`;

function createServer(): McpServer {
  const server = new McpServer(
    { name: "boba-fett-mcp", version: "0.1.0" },
    { instructions: INSTRUCCIONES },
  );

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
