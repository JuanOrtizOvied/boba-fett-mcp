// Card builders for financial products (port of ficha.py construir_cards +
// _card_desde_bd + helpers). Builds the card objects that mostrar_fichas returns as
// structured_content and cards.html renders.
import { z } from "zod";
import { camposDeCard, camposPrefill, g, type CampoDescriptor } from "./fields";
import { loadByCodes, fetchForRefresh, parseAllocations, type Row } from "./repository";

// --------------------------------------------------------------------- schemas

export const ProductoWebSchema = z.object({
  nombre_completo: z.string(),
  administrador: z.string().nullish(),
  producto: z.string(),
  serie: z.string().nullish(),
  tipo: z.string().nullish(),
  moneda: z.string().nullish(),
  rendimiento: z.string().nullish(),
  comision: z.string().nullish(),
  descripcion: z.string().nullish(),
  clase_activo: z
    .string()
    .nullish()
    .describe(
      "Asset class / clase de activo hallada en la web, como líneas 'Nombre | pct' " +
        "(ej. 'Renta Fija | 60\\nCash | 40') o solo nombres.",
    ),
  foco_geografico: z
    .string()
    .nullish()
    .describe(
      "Geografía: USA SOLO estos valores: EEUU, Desarrollados ex-US, Emergentes " +
        "ex-Perú, Latam ex-Perú, Perú (como 'Nombre | pct').",
    ),
  subyacente: z.string().nullish().describe("Underlying / subyacente, como líneas 'Nombre | pct'."),
  // Campos de SERIE / ADMINISTRADOR también buscables en la web (secciones 2 y 3).
  monto_minimo_ingreso: z.string().nullish().describe("Monto mínimo de ingreso en USD, ej. '1000'."),
  permanencia_minima: z.string().nullish().describe("Permanencia mínima en meses, ej. '12'."),
  salida_antes_plazo: z.string().nullish().describe("Salida antes de plazo: 'permitida' o 'no permitida'."),
  penalidad: z.string().nullish().describe("Penalidad por salida anticipada, ej. '5%'."),
  tiene_seguro: z.string().nullish().describe("¿Tiene seguro? 'Sí' o 'No'."),
  fecha_vencimiento: z.string().nullish().describe("Fecha de vencimiento en formato AAAA-MM-DD."),
  costo_fijo_venta: z.string().nullish().describe("Costo fijo de venta en USD, ej. '50'."),
  valor_usd: z.number().nullish(),
  fuentes: z.array(z.string()).default([]),
  confianza: z
    .record(z.string(), z.number())
    .default({})
    .describe(
      "Confianza 0-100 por campo según tu búsqueda web. Claves: administrador, " +
        "producto, serie, tipo, moneda, rendimiento, comision, descripcion, " +
        "clase_activo, foco_geografico, subyacente, monto_minimo_ingreso, " +
        "permanencia_minima, salida_antes_plazo, penalidad, tiene_seguro, " +
        "fecha_vencimiento, costo_fijo_venta. Omite las que no buscaste.",
    ),
});
export type ProductoWeb = z.infer<typeof ProductoWebSchema>;

export const ItemBDSchema = z.object({
  code: z.string().describe("Código BD-xxxxx del producto encontrado en la base"),
  serie: z.string().nullish().describe("Serie elegida, ej. 'Clase A' (opcional)"),
  valor_usd: z.number().nullish(),
  nombre_ficha: z
    .string()
    .nullish()
    .describe(
      "Nombre EXACTO como aparece en la ficha patrimonial (texto de la fila). Se usa " +
        "para mostrar la diferencia con el nombre de la BD cuando la similitud es baja.",
    ),
  similitud: z
    .number()
    .nullish()
    .describe(
      "Porcentaje 0-100 de similitud con la BD. round(score*100); 100 si coincidió por código.",
    ),
  complemento_web: ProductoWebSchema.nullish().describe(
    "Datos web para rellenar campos faltantes de este producto",
  ),
});
export type ItemBD = z.infer<typeof ItemBDSchema>;

// --------------------------------------------------------------------- helpers

// Ficha currency words -> the values stored in catalog_product.currency.
const MONEDA_BD: Record<string, string> = {
  soles: "soles", sol: "soles", "s/": "soles", "s/.": "soles", pen: "soles",
  dólares: "dólares", dolares: "dólares", dólar: "dólares", dolar: "dólares",
  usd: "dólares", "us$": "dólares", $: "dólares", dollars: "dólares",
};

export function monedaBd(moneda: string | null | undefined): string | null {
  if (!moneda) return null;
  return MONEDA_BD[moneda.trim().toLowerCase()] ?? null;
}

function pct(v: unknown): string | null {
  return v === null || v === undefined ? null : `${(Number(v) * 100).toFixed(2)}%`;
}

function rangoRendimiento(rmin: unknown, rmax: unknown): string | null {
  const a = pct(rmin);
  const b = pct(rmax);
  if (a && b && a !== b) return `${a} – ${b}`;
  return a || b;
}

const PCT_RANGO = /(-?\d+(?:[.,]\d+)?)\s*%?\s*[–—-]\s*(-?\d+(?:[.,]\d+)?)\s*%/;
const PCT_UNO = /(-?\d+(?:[.,]\d+)?)\s*%/;

function pctNum(s: string): string {
  return g(parseFloat(s.replace(",", ".")));
}

function rangoPctTexto(texto: string | null | undefined): [string | null, string | null] {
  if (!texto) return [null, null];
  const m = PCT_RANGO.exec(texto);
  if (m) {
    const a = parseFloat(m[1].replace(",", "."));
    const b = parseFloat(m[2].replace(",", "."));
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    return [g(lo), g(hi)];
  }
  const m2 = PCT_UNO.exec(texto);
  return m2 ? [pctNum(m2[1]), null] : [null, null];
}

function pctUnoTexto(texto: string | null | undefined): string | null {
  if (!texto) return null;
  const m = PCT_UNO.exec(texto);
  return m ? pctNum(m[1]) : null;
}

// Semantic (web) confidence -> editable column keys.
const CONF_A_COLUMNAS: Record<string, string[]> = {
  producto: ["name"],
  administrador: ["manager"],
  moneda: ["currency"],
  serie: ["series"],
  rendimiento: ["return_min", "return_max"],
  comision: ["management_fee_ter"],
  clase_activo: ["asset_class"],
  foco_geografico: ["geographic_focus"],
  subyacente: ["underlying"],
  monto_minimo_ingreso: ["entry_minimum_usd"],
  permanencia_minima: ["min_permanence_months"],
  salida_antes_plazo: ["early_exit"],
  penalidad: ["penalty_pct"],
  tiene_seguro: ["has_insurance"],
  fecha_vencimiento: ["maturity_date"],
  costo_fijo_venta: ["fixed_sale_cost_usd"],
};

function confianzaPorColumna(confianza: Record<string, number> | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [sem, cols] of Object.entries(CONF_A_COLUMNAS)) {
    const v = (confianza ?? {})[sem];
    if (v === undefined || v === null) continue;
    for (const col of cols) out[col] = v;
  }
  return out;
}

function serieDisplay(series: unknown): string | null {
  const s = String(series ?? "").trim();
  return s === "" || s === "-" ? null : s;
}

function limpiarNombre(name: string, manager: string | null | undefined): string {
  if (manager && name) {
    const low = name.toLowerCase();
    for (const dash of [" - ", " – ", " — "]) {
      const pref = `${manager}${dash}`.toLowerCase();
      if (low.startsWith(pref)) return name.slice(pref.length).trim();
    }
  }
  return name;
}

function tipo(assetClass: unknown, horizon: string | null): string | null {
  const activos = parseAllocations(assetClass).map((a) => a.name).filter(Boolean);
  if (activos.length) return activos.slice(0, 2).join(" / ");
  return horizon;
}

function descripcion(assetClass: unknown, geo: unknown, under: unknown): string | null {
  const activos = parseAllocations(assetClass).map((a) => a.name).filter(Boolean).slice(0, 3);
  const geos = parseAllocations(geo).map((a) => a.name).filter(Boolean).slice(0, 3);
  const subyac = parseAllocations(under).map((a) => a.name).filter(Boolean).slice(0, 3);
  const partes: string[] = [];
  if (activos.length) partes.push("Activo: " + activos.join(", "));
  if (geos.length) partes.push("Geografía: " + geos.join(", "));
  if (subyac.length) partes.push("Subyacente: " + subyac.join(", "));
  return partes.join(" · ") || null;
}

// Python `or`: fall back when the left side is falsy (null/undefined/"").
function orFalsy(a: string | null, b: string | null | undefined): string | null {
  return a ? a : b ?? null;
}

export type Card = Record<string, unknown>;

export function cardDesdeBd(
  prod: Row,
  serie: Row | null,
  arow: Row | null,
  valorUsd: number | null,
  web: ProductoWeb | null,
  similitud: number | null,
  nombreFicha: string | null,
): Card {
  const manager = (prod.manager as string | null) ?? null;
  return {
    origen: "bd",
    codigo: prod.code,
    similitud,
    nombre_ficha: nombreFicha,
    ids: {
      product: prod.id ?? null,
      series: serie ? serie.id ?? null : null,
      admin: arow ? arow.id ?? null : null,
    },
    campos: camposDeCard(prod, serie, arow),
    administrador: manager,
    producto: limpiarNombre(prod.name as string, manager),
    serie: serie ? serieDisplay(serie.series) : null,
    custodio: arow ? arow.administrator ?? null : null,
    tipo: tipo(prod.asset_class, (prod.investment_horizon as string | null) ?? null),
    moneda: (prod.currency as string | null) ?? null,
    rendimiento: orFalsy(
      serie ? rangoRendimiento(serie.return_min, serie.return_max) : null,
      web ? web.rendimiento : null,
    ),
    comision: orFalsy(
      serie ? pct(serie.management_fee_ter) : null,
      web ? web.comision : null,
    ),
    descripcion: orFalsy(
      descripcion(prod.asset_class, prod.geographic_focus, prod.underlying),
      web ? web.descripcion : null,
    ),
    valor_usd: valorUsd,
    fuentes: web ? web.fuentes : [],
  };
}

// --------------------------------------------------------------------- public

/** Build the card list (BD + web) and the total USD for mostrar_fichas. */
export async function construirCards(
  productosBd: ItemBD[],
  productosWeb: ProductoWeb[],
): Promise<{ cards: Card[]; total: number }> {
  const cargado = await loadByCodes(productosBd.map((p) => p.code));
  const cards: Card[] = [];

  for (const p of productosBd) {
    const info = cargado.get(p.code);
    if (!info) continue;
    const { product: prod, series: seriesRows, admin: adminRows } = info;

    let serie: Row | null = null;
    if (p.serie) {
      const target = p.serie.trim().toLowerCase();
      serie = seriesRows.find((s) => String(s.series).trim().toLowerCase() === target) ?? null;
    }
    if (serie === null) serie = seriesRows[0] ?? null;

    let arow: Row | null = null;
    if (serie !== null) {
      const cands = adminRows.filter((a) => a.series === serie!.series);
      arow = cands[0] ?? null;
    }

    cards.push(
      cardDesdeBd(
        prod,
        serie,
        arow,
        p.valor_usd ?? null,
        p.complemento_web ?? null,
        p.similitud ?? null,
        p.nombre_ficha ?? null,
      ),
    );
  }

  for (const w of productosWeb) {
    const prefill: Record<string, string> = {};
    if (w.producto) prefill.name = w.producto;
    if (w.administrador) prefill.manager = w.administrador;
    const mdb = monedaBd(w.moneda);
    if (mdb) prefill.currency = mdb;
    if (w.serie) prefill.series = w.serie;
    const [rmin, rmax] = rangoPctTexto(w.rendimiento);
    if (rmin) prefill.return_min = rmin;
    if (rmax) prefill.return_max = rmax;
    const cfee = pctUnoTexto(w.comision);
    if (cfee) prefill.management_fee_ter = cfee;
    if (w.clase_activo) prefill.asset_class = w.clase_activo;
    if (w.foco_geografico) prefill.geographic_focus = w.foco_geografico;
    if (w.subyacente) prefill.underlying = w.subyacente;
    // Campos nuevos de serie/admin buscados en la web.
    if (w.monto_minimo_ingreso) prefill.entry_minimum_usd = w.monto_minimo_ingreso;
    if (w.permanencia_minima) prefill.min_permanence_months = w.permanencia_minima;
    if (w.salida_antes_plazo) prefill.early_exit = w.salida_antes_plazo;
    const pen = pctUnoTexto(w.penalidad);
    if (pen) prefill.penalty_pct = pen;
    if (w.tiene_seguro) prefill.has_insurance = w.tiene_seguro;
    if (w.fecha_vencimiento) prefill.maturity_date = w.fecha_vencimiento;
    if (w.costo_fijo_venta) prefill.fixed_sale_cost_usd = w.costo_fijo_venta;

    const campos: CampoDescriptor[] = camposPrefill(prefill);
    const confCol = confianzaPorColumna(w.confianza);
    for (const campo of campos) {
      const c = confCol[campo.key];
      if (c !== undefined) campo.confianza = c;
    }

    cards.push({
      origen: "web",
      codigo: null,
      similitud: 0,
      ids: { product: null, series: null, admin: null },
      campos,
      confianza: w.confianza ?? {},
      administrador: w.administrador ?? null,
      producto: w.producto,
      serie: w.serie ?? null,
      custodio: null,
      tipo: w.tipo ?? null,
      moneda: w.moneda ?? null,
      rendimiento: w.rendimiento ?? null,
      comision: w.comision ?? null,
      descripcion: w.descripcion ?? null,
      valor_usd: w.valor_usd ?? null,
      fuentes: w.fuentes ?? [],
    });
  }

  const total = cards.reduce((s, c) => s + ((c.valor_usd as number | null) || 0), 0);
  return { cards, total };
}

/** Rebuild a single BD card from the live rows (port of ficha.refrescar_card),
 * used after a save so the UI can swap in the persisted values. */
export async function refrescarCard(
  productId: number,
  seriesId: number | null,
  adminId: number | null,
  valorUsd: number | null,
): Promise<Card | null> {
  const rows = await fetchForRefresh(productId, seriesId, adminId);
  if (!rows) return null;
  return cardDesdeBd(rows.prod, rows.serie, rows.arow, valorUsd, null, 100, null);
}
