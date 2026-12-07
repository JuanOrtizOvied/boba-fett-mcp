// Ficha-row matching (port of ficha.py buscar_productos_ficha + helpers) and the
// snake_case mappers for the general search tools find_products / get_product.
// Matches every financial ficha row against the catalog in one connection, by
// code when present else fuzzy (pg_trgm), and picks the series by class/currency.
import type { Client } from "pg";
import { z } from "zod";
import { withClient } from "./db";
import {
  type Allocation,
  type ProductDetail,
  type ProductSummary,
  type Row,
} from "./repository";
import { cardDesdeBd, monedaBd } from "./cards_ficha";

const UMBRAL = 0.45;

export const ItemFichaSchema = z.object({
  codigo: z.string().nullish().describe("Código de la ficha, p.ej. BD-00003"),
  nombre_completo: z.string().describe("Texto tal cual de la ficha: 'Administrador – Producto'"),
  moneda: z.string().nullish().describe("Soles / Dólares"),
  valor_usd: z.number().nullish(),
  rendimiento: z.string().nullish().describe("Rendimiento declarado, tal cual"),
});
export type ItemFicha = z.infer<typeof ItemFichaSchema>;

const SEP = /\s+[–—-]\s+/;
const CLASE = /\(([A-Za-z0-9]{1,3})\)\s*$/;

/** 'Sabbi – Fondo Edifica Core VI (A)' -> ['Sabbi', 'Fondo Edifica Core VI', 'A'].
 * Splits manager/product on the first dash, drops a '(Falta dato)' manager, and
 * lifts a trailing 1-3 char class like '(A)'. */
export function separar(nombreCompleto: string): [string | null, string, string | null] {
  const trimmed = (nombreCompleto ?? "").trim();
  const m = SEP.exec(trimmed);
  let admin: string | null;
  let prod: string;
  if (m) {
    admin = trimmed.slice(0, m.index);
    prod = trimmed.slice(m.index + m[0].length);
  } else {
    admin = null;
    prod = trimmed;
  }
  if (admin && admin.toLowerCase().includes("falta dato")) admin = null;
  let serie: string | null = null;
  const cm = CLASE.exec(prod);
  if (cm) {
    serie = cm[1];
    prod = prod.slice(0, cm.index).trim();
  }
  return [admin ? admin.trim() : null, prod.trim(), serie];
}

/** Pick the series row by ficha class (A/B…) or, failing that, by currency. */
function elegirSerie(
  seriesRows: Row[],
  clase: string | null,
  monedaDb: string | null,
  adminRows: Row[],
): Row | null {
  if (seriesRows.length === 0) return null;
  if (clase) {
    const objetivo = clase.trim().toLowerCase();
    for (const r of seriesRows) {
      const s = String(r.series).trim().toLowerCase();
      const last = s.split(/\s+/).slice(-1)[0];
      if (s === `clase ${objetivo}` || s === objetivo || last === objetivo) return r;
    }
  }
  if (monedaDb) {
    const conMoneda = new Set(
      adminRows.filter((a) => a.billing_currency === monedaDb).map((a) => a.series),
    );
    for (const r of seriesRows) if (conMoneda.has(r.series)) return r;
  }
  return seriesRows[0];
}

const SQL_BY_CODE = `
  SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
         asset_class, geographic_focus, underlying
  FROM catalog_product
  WHERE code = $1 AND is_deleted = false`;

// $1 producto (sin admin/clase), $2 nombre completo, $3 administrador, $4 moneda BD.
const SQL_FUZZY = `
  SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
         asset_class, geographic_focus, underlying,
         GREATEST(
             word_similarity(unaccent($1), unaccent(name)),
             similarity(unaccent(name), unaccent($1)),
             similarity(unaccent(name), unaccent($2))
         )
         + CASE WHEN $3 <> '' AND unaccent(coalesce(manager, '')) ILIKE '%' || unaccent($3) || '%'
                THEN 0.3 ELSE 0 END
         + CASE WHEN $4 <> '' AND currency = $4 THEN 0.1 ELSE 0 END AS score
  FROM catalog_product
  WHERE is_deleted = false
    AND (
        unaccent(name) % unaccent($1)
        OR unaccent(name) ILIKE '%' || unaccent($1) || '%'
        OR unaccent($2) ILIKE '%' || unaccent(name) || '%'
        OR ($3 <> '' AND unaccent(coalesce(manager, '')) ILIKE '%' || unaccent($3) || '%')
    )
  ORDER BY score DESC, (currency = $4) DESC
  LIMIT 1`;

const SQL_SERIES = `
  SELECT id, series, management_fee_ter, return_min, return_max, flows_min, flows_max,
         entry_minimum_usd, min_permanence_months, early_exit, penalty_pct,
         has_insurance, maturity_date
  FROM catalog_product_series
  WHERE product_code = $1 AND is_deleted = false
  ORDER BY series`;

const SQL_ADMIN = `
  SELECT id, series, administrator, custody_fee, buy_commission, sell_commission,
         billing_currency, minimum_usd, min_commission_usd, fixed_sale_cost_usd
  FROM catalog_product_series_admin
  WHERE product_code = $1 AND is_deleted = false
  ORDER BY series, administrator`;

async function buscarUno(client: Client, item: ItemFicha): Promise<Record<string, unknown>> {
  const [admin, prod, clase] = separar(item.nombre_completo);
  const mdb = monedaBd(item.moneda);

  let row: Row | null = null;
  let score: number | null = null;
  if (item.codigo) {
    const r = await client.query(SQL_BY_CODE, [item.codigo.trim()]);
    row = (r.rows[0] as Row | undefined) ?? null;
  }
  if (!row) {
    const fr = await client.query(SQL_FUZZY, [prod, item.nombre_completo, admin ?? "", mdb ?? ""]);
    const frow = fr.rows[0] as Row | undefined;
    if (frow && Number(frow.score) >= UMBRAL) {
      row = frow;
      score = Number(frow.score);
    }
  }

  const base = {
    entrada: item,
    administrador_ficha: admin,
    producto_ficha: prod,
    serie_ficha: clase,
    score: score !== null ? Math.round(score * 1000) / 1000 : row ? "por_codigo" : null,
  };
  if (!row) return { ...base, encontrado: false, requiere_web: true };

  const seriesRows = (await client.query(SQL_SERIES, [row.code])).rows as Row[];
  const adminRows = (await client.query(SQL_ADMIN, [row.code])).rows as Row[];
  const serie = elegirSerie(seriesRows, clase, mdb, adminRows);
  let arow: Row | null = null;
  if (serie) {
    const cands = adminRows.filter((a) => a.series === serie.series);
    arow = cands.find((a) => a.billing_currency === mdb) ?? cands[0] ?? null;
  }

  const sim = score === null ? 100 : Math.round(score * 100);
  const card = cardDesdeBd(row, serie, arow, item.valor_usd ?? null, null, sim, null);
  const faltan = ["rendimiento", "comision"].filter((k) => card[k] == null);
  return {
    ...base,
    encontrado: true,
    bd: card,
    faltantes: faltan,
    requiere_web: card.rendimiento == null && card.comision == null,
  };
}

/** Match every ficha row against the catalog in one pooled connection. */
export async function buscarProductosFicha(items: ItemFicha[]): Promise<Record<string, unknown>> {
  if (items.length === 0) {
    return { total: 0, encontrados: 0, requieren_web: [], resultados: [] };
  }
  return withClient(async (client: Client) => {
    const resultados: Record<string, unknown>[] = [];
    for (const it of items) resultados.push(await buscarUno(client, it));
    return {
      total: resultados.length,
      encontrados: resultados.filter((r) => r.encontrado).length,
      requieren_web: resultados
        .filter((r) => r.requiere_web)
        .map((r) => (r.entrada as ItemFicha).nombre_completo),
      resultados,
    };
  });
}

// ------------------------------------------------- snake_case output mappers
// find_products / get_product return the same shape as the Python dataclasses.

function allocsJson(a: Allocation[]): { name: string; percentage: number | null }[] {
  return a.map((x) => ({ name: x.name, percentage: x.percentage }));
}

export function summaryToJson(p: ProductSummary): Record<string, unknown> {
  return {
    code: p.code,
    name: p.name,
    manager: p.manager,
    currency: p.currency,
    investment_horizon: p.investmentHorizon,
    asset_class: allocsJson(p.assetClass),
    geographic_focus: allocsJson(p.geographicFocus),
  };
}

export function detailToJson(d: ProductDetail): Record<string, unknown> {
  return {
    code: d.code,
    name: d.name,
    manager: d.manager,
    currency: d.currency,
    investment_horizon: d.investmentHorizon,
    ticker_isin: d.tickerIsin,
    asset_class: allocsJson(d.assetClass),
    geographic_focus: allocsJson(d.geographicFocus),
    underlying: allocsJson(d.underlying),
    series: d.series.map((s) => ({
      series: s.series,
      management_fee_ter: s.managementFeeTer,
      flows_min: s.flowsMin,
      flows_max: s.flowsMax,
      return_min: s.returnMin,
      return_max: s.returnMax,
    })),
    admin_series: d.adminSeries.map((a) => ({
      series: a.series,
      administrator: a.administrator,
      custody_fee: a.custodyFee,
      buy_commission: a.buyCommission,
      sell_commission: a.sellCommission,
      billing_currency: a.billingCurrency,
      minimum_usd: a.minimumUsd,
      min_commission_usd: a.minCommissionUsd,
    })),
  };
}
