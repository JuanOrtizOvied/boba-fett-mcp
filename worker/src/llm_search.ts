// LLM-assisted product search (port of llm_search.py) for the Worker.
// Pipeline: read the full catalog -> ask Claude (via the Anthropic REST API) to
// pick the best matches for a free-text query -> validate the model's JSON,
// discard any id not in the catalog, and rebuild each match's detail from the DB
// so nothing returned is hallucinated.
import { env } from "cloudflare:workers";
import { fetchCatalog, getProduct, type CatalogItem } from "./repository";
import { detailToJson } from "./matching";
import type { WorkerEnv } from "./db";

const bindings = env as unknown as WorkerEnv;
const DEFAULT_MODEL = "claude-haiku-5-5";

const SYSTEM_INSTRUCTIONS =
  "Eres un asistente que selecciona productos de inversión de un catálogo. " +
  "Recibes un catálogo (una línea por producto) y un texto de búsqueda. " +
  "Elegís el o los productos más apropiados aunque el texto tenga errores de " +
  "escritura, sinónimos, abreviaturas, o se refiera a una SERIE o a un " +
  "ADMINISTRADOR en lugar del nombre del producto.\n\n" +
  "Reglas estrictas:\n" +
  "- Usá SOLO productos del catálogo. Nunca inventes un producto ni un id.\n" +
  "- Respondé ÚNICAMENTE con un array JSON válido, sin texto ni markdown.\n" +
  '- Cada elemento: {"producto_id": <int del catálogo>, "nombre": <str>, ' +
  '"series": [<str>], "administradores": [<str>], "score": <0..1>, ' +
  '"razon": <str breve>}.\n' +
  "- Ordená de mayor a menor score. Devolvé como mucho top_k elementos.\n" +
  "- Si ninguno es razonable, respondé con un array vacío: [].";

export interface ProductoMatch {
  producto_id: number;
  score: number;
  razon: string;
  detalle: Record<string, unknown>;
}
export interface BuscarResultado {
  resultados: ProductoMatch[];
  mensaje: string;
}

function formatCatalog(catalog: CatalogItem[]): string {
  return catalog
    .map((c) => {
      const parts = [`id=${c.productoId}`, `nombre=${c.nombre}`];
      if (c.manager) parts.push(`administradora=${c.manager}`);
      if (c.assetClass.length) parts.push(`activo=${c.assetClass.join("/")}`);
      if (c.currency) parts.push(`moneda=${c.currency}`);
      if (c.investmentHorizon) parts.push(`horizonte=${c.investmentHorizon}`);
      if (c.series.length) parts.push(`series=${c.series.join("/")}`);
      if (c.administradores.length) parts.push(`administradores=${c.administradores.join("/")}`);
      return parts.join(" | ");
    })
    .join("\n");
}

function extractJsonArray(text: string): unknown {
  let cleaned = text.trim();
  if (cleaned.startsWith("```")) {
    const parts = cleaned.split("```");
    cleaned = parts.length >= 2 ? parts[1] : cleaned;
    if (cleaned.startsWith("json")) cleaned = cleaned.slice(4);
    cleaned = cleaned.trim();
  }
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) throw new Error("no JSON array found in model output");
  return JSON.parse(cleaned.slice(start, end + 1));
}

function validateMatch(item: unknown): { producto_id: number; score: number; razon: string } | null {
  if (!item || typeof item !== "object") return null;
  const o = item as Record<string, unknown>;
  const pid = o.producto_id;
  if (typeof pid !== "number" || !Number.isInteger(pid)) return null;
  const score = o.score;
  if (typeof score !== "number" || score < 0 || score > 1) return null;
  const razon = typeof o.razon === "string" ? o.razon : "";
  return { producto_id: pid, score, razon };
}

export async function buscarProducto(texto: string, topK = 3): Promise<BuscarResultado> {
  texto = (texto ?? "").trim();
  if (!texto) return { resultados: [], mensaje: "El texto de búsqueda está vacío." };
  topK = Math.max(1, Math.min(topK, 10));

  const apiKey = bindings.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { resultados: [], mensaje: "Falta configurar ANTHROPIC_API_KEY para la búsqueda con LLM." };
  }

  const catalog = await fetchCatalog();
  if (catalog.length === 0) return { resultados: [], mensaje: "El catálogo está vacío." };
  const byId = new Map(catalog.map((c) => [c.productoId, c]));
  const model = bindings.ANTHROPIC_MODEL || DEFAULT_MODEL;

  let raw: string;
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2026-10-21",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        output_config: { effort: "low" },
        system: [
          { type: "text", text: SYSTEM_INSTRUCTIONS },
          { type: "text", text: "CATÁLOGO:\n" + formatCatalog(catalog), cache_control: { type: "ephemeral" } },
        ],
        messages: [{ role: "user", content: `top_k=${topK}\nTexto de búsqueda: ${texto}` }],
      }),
    });
    if (!resp.ok) {
      if (resp.status === 401 || resp.status === 403) {
        return { resultados: [], mensaje: "No se pudo autenticar con Anthropic. Revisá ANTHROPIC_API_KEY." };
      }
      return { resultados: [], mensaje: "El servicio de búsqueda no está disponible ahora." };
    }
    const data = (await resp.json()) as { content?: { type: string; text?: string }[]; stop_reason?: string };
    if (data.stop_reason === "refusal") {
      return { resultados: [], mensaje: "El servicio de búsqueda no está disponible ahora." };
    }
    raw = (data.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("");
  } catch {
    // Tool boundary: never propagate a raw crash (network/parse).
    return { resultados: [], mensaje: "El servicio de búsqueda no está disponible ahora." };
  }

  let items: unknown;
  try {
    items = extractJsonArray(raw);
  } catch {
    return { resultados: [], mensaje: "No se pudo interpretar la respuesta del modelo." };
  }
  if (!Array.isArray(items)) items = [];

  // Validate into a de-duplicated, ranked shortlist; verify every id against the
  // catalog to discard hallucinations.
  const shortlist: { productoId: number; code: string; score: number; razon: string }[] = [];
  const seen = new Set<number>();
  for (const item of items as unknown[]) {
    const m = validateMatch(item);
    if (!m) continue;
    const ci = byId.get(m.producto_id);
    if (!ci || seen.has(m.producto_id)) continue;
    seen.add(m.producto_id);
    shortlist.push({ productoId: ci.productoId, code: ci.code, score: m.score, razon: m.razon });
  }
  shortlist.sort((a, b) => b.score - a.score);
  const top = shortlist.slice(0, topK);

  // Enrich only the final top_k with the authoritative DB detail (not model text).
  const resultados: ProductoMatch[] = [];
  for (const s of top) {
    const detalle = await getProduct(s.code);
    if (!detalle) continue;
    resultados.push({ producto_id: s.productoId, score: s.score, razon: s.razon, detalle: detailToJson(detalle) });
  }

  if (resultados.length === 0) {
    return { resultados: [], mensaje: `No se encontró ningún producto apropiado para: ${JSON.stringify(texto)}.` };
  }
  return { resultados, mensaje: `${resultados.length} producto(s) encontrado(s) para: ${JSON.stringify(texto)}.` };
}
