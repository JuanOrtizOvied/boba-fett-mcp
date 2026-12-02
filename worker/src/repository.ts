// PostgreSQL adapter (TS port of repository.py): turns catalog rows into domain
// objects. All queries are parameterized ($1, $2, ...) — never string-interpolated —
// and exclude soft-deleted rows (is_deleted = false).
import type { Client } from "pg";
import { withClient } from "./db";

export interface Allocation {
  name: string;
  percentage: number | null;
}

export interface ProductSummary {
  code: string;
  name: string;
  manager: string | null;
  currency: string | null;
  investmentHorizon: string | null;
  assetClass: Allocation[];
  geographicFocus: Allocation[];
}

export interface SeriesInfo {
  series: string;
  managementFeeTer: number | null;
  flowsMin: number | null;
  flowsMax: number | null;
  returnMin: number | null;
  returnMax: number | null;
}

export interface AdminSeriesInfo {
  series: string;
  administrator: string;
  custodyFee: number | null;
  buyCommission: number | null;
  sellCommission: number | null;
  billingCurrency: string | null;
  minimumUsd: number | null;
  minCommissionUsd: number | null;
}

export interface ProductDetail {
  code: string;
  name: string;
  manager: string | null;
  currency: string | null;
  investmentHorizon: string | null;
  tickerIsin: string | null;
  assetClass: Allocation[];
  geographicFocus: Allocation[];
  underlying: Allocation[];
  series: SeriesInfo[];
  adminSeries: AdminSeriesInfo[];
}

// node-postgres returns NUMERIC/DECIMAL as strings to avoid precision loss, and
// jsonb as already-parsed JS values. These helpers normalize both.
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseAllocations(raw: unknown): Allocation[] {
  let arr: unknown = raw;
  if (arr === null || arr === undefined) return [];
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out: Allocation[] = [];
  for (const item of arr) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      out.push({
        name: String(rec.name ?? ""),
        percentage: toNumber(rec.percentage),
      });
    }
  }
  return out;
}

function summaryFromRow(row: Record<string, unknown>): ProductSummary {
  return {
    code: row.code as string,
    name: row.name as string,
    manager: (row.manager as string | null) ?? null,
    currency: (row.currency as string | null) ?? null,
    investmentHorizon: (row.investment_horizon as string | null) ?? null,
    assetClass: parseAllocations(row.asset_class),
    geographicFocus: parseAllocations(row.geographic_focus),
  };
}

export interface FindProductsParams {
  query?: string | null;
  manager?: string | null;
  currency?: string | null;
  assetClass?: string | null;
  investmentHorizon?: string | null;
  limit?: number;
  minSimilarity?: number;
}

/**
 * Fuzzy product search (port of find_products). Accent-insensitive, word-order and
 * typo tolerant via pg_trgm; also matches when the stored name is a substring of a
 * longer pasted label.
 */
export async function findProducts(params: FindProductsParams = {}): Promise<ProductSummary[]> {
  const {
    query,
    manager,
    currency,
    assetClass,
    investmentHorizon,
    limit = 20,
    minSimilarity = 0.4,
  } = params;

  const conditions: string[] = ["is_deleted = false"];
  const args: unknown[] = [];
  let orderBy = "name";

  if (query) {
    args.push(query);
    const q = args.length;
    args.push(Math.max(0.0, Math.min(minSimilarity, 1.0)));
    const thr = args.length;
    conditions.push(`(
                word_similarity(unaccent(name), unaccent($${q})) >= $${thr}
                OR unaccent(name) ILIKE '%' || unaccent($${q}) || '%'
                OR unaccent($${q}) ILIKE '%' || unaccent(name) || '%'
                OR unaccent(coalesce(manager, '')) ILIKE '%' || unaccent($${q}) || '%'
                OR code ILIKE '%' || $${q} || '%'
            )`);
    orderBy =
      `GREATEST(word_similarity(unaccent(name), unaccent($${q})), ` +
      `similarity(unaccent(name), unaccent($${q}))) DESC, name`;
  }
  if (manager) {
    args.push(`%${manager}%`);
    conditions.push(`manager ILIKE $${args.length}`);
  }
  if (currency) {
    args.push(`%${currency}%`);
    conditions.push(`currency ILIKE $${args.length}`);
  }
  if (assetClass) {
    args.push(`%${assetClass}%`);
    conditions.push(`asset_class::text ILIKE $${args.length}`);
  }
  if (investmentHorizon) {
    args.push(`%${investmentHorizon}%`);
    conditions.push(`investment_horizon ILIKE $${args.length}`);
  }

  args.push(Math.max(1, Math.min(limit, 100)));
  const limitIdx = args.length;

  const sql = `
        SELECT code, name, manager, currency, investment_horizon,
               asset_class, geographic_focus
        FROM catalog_product
        WHERE ${conditions.join(" AND ")}
        ORDER BY ${orderBy}
        LIMIT $${limitIdx}
    `;

  return withClient(async (client: Client) => {
    const res = await client.query(sql, args);
    return res.rows.map((r) => summaryFromRow(r as Record<string, unknown>));
  });
}

/** Load one product with its series and administrators (port of get_product). */
export async function getProduct(code: string): Promise<ProductDetail | null> {
  return withClient(async (client: Client) => {
    const productRes = await client.query(
      `
        SELECT code, name, manager, currency, investment_horizon, ticker_isin,
               asset_class, geographic_focus, underlying
        FROM catalog_product
        WHERE code = $1 AND is_deleted = false
        `,
      [code],
    );
    const product = productRes.rows[0] as Record<string, unknown> | undefined;
    if (!product) return null;

    const seriesRes = await client.query(
      `
        SELECT series, management_fee_ter, flows_min, flows_max,
               return_min, return_max
        FROM catalog_product_series
        WHERE product_code = $1 AND is_deleted = false
        ORDER BY series
        `,
      [code],
    );
    const adminRes = await client.query(
      `
        SELECT series, administrator, custody_fee, buy_commission,
               sell_commission, billing_currency, minimum_usd, min_commission_usd
        FROM catalog_product_series_admin
        WHERE product_code = $1 AND is_deleted = false
        ORDER BY series, administrator
        `,
      [code],
    );

    return {
      code: product.code as string,
      name: product.name as string,
      manager: (product.manager as string | null) ?? null,
      currency: (product.currency as string | null) ?? null,
      investmentHorizon: (product.investment_horizon as string | null) ?? null,
      tickerIsin: (product.ticker_isin as string | null) ?? null,
      assetClass: parseAllocations(product.asset_class),
      geographicFocus: parseAllocations(product.geographic_focus),
      underlying: parseAllocations(product.underlying),
      series: seriesRes.rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          series: row.series as string,
          managementFeeTer: toNumber(row.management_fee_ter),
          flowsMin: toNumber(row.flows_min),
          flowsMax: toNumber(row.flows_max),
          returnMin: toNumber(row.return_min),
          returnMax: toNumber(row.return_max),
        };
      }),
      adminSeries: adminRes.rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          series: row.series as string,
          administrator: row.administrator as string,
          custodyFee: toNumber(row.custody_fee),
          buyCommission: toNumber(row.buy_commission),
          sellCommission: toNumber(row.sell_commission),
          billingCurrency: (row.billing_currency as string | null) ?? null,
          minimumUsd: toNumber(row.minimum_usd),
          minCommissionUsd: toNumber(row.min_commission_usd),
        };
      }),
    };
  });
}

// ---------------------------------------------------------------- card builders

export type Row = Record<string, unknown>;

export interface LoadedProduct {
  product: Row;
  series: Row[];
  admin: Row[];
}

/** Load product + series + admin for a set of codes in one connection (port of
 * _cargar_por_codes). Returns a map keyed by product code. */
export async function loadByCodes(codes: string[]): Promise<Map<string, LoadedProduct>> {
  const unique = [...new Set(codes.filter((c) => c))];
  const out = new Map<string, LoadedProduct>();
  if (unique.length === 0) return out;

  return withClient(async (client: Client) => {
    const prodRes = await client.query(
      `
        SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
               asset_class, geographic_focus, underlying
        FROM catalog_product
        WHERE code = ANY($1::text[]) AND is_deleted = false
        `,
      [unique],
    );
    const seriesRes = await client.query(
      `
        SELECT id, product_code, series, management_fee_ter, return_min, return_max,
               flows_min, flows_max
        FROM catalog_product_series
        WHERE product_code = ANY($1::text[]) AND is_deleted = false
        ORDER BY series
        `,
      [unique],
    );
    const adminRes = await client.query(
      `
        SELECT id, product_code, series, administrator, custody_fee, buy_commission,
               sell_commission, billing_currency, minimum_usd, min_commission_usd
        FROM catalog_product_series_admin
        WHERE product_code = ANY($1::text[]) AND is_deleted = false
        ORDER BY series, administrator
        `,
      [unique],
    );

    for (const r of prodRes.rows as Row[]) {
      out.set(r.code as string, { product: r, series: [], admin: [] });
    }
    for (const s of seriesRes.rows as Row[]) {
      out.get(s.product_code as string)?.series.push(s);
    }
    for (const a of adminRes.rows as Row[]) {
      out.get(a.product_code as string)?.admin.push(a);
    }
    return out;
  });
}

// Fixed jsonb allocation columns whose DISTINCT names feed the UI dropdowns. The
// column names come ONLY from this list (never user input), so interpolating them
// into the SQL is safe.
const COLS_ALLOC = ["asset_class", "geographic_focus", "underlying"] as const;

/** DISTINCT allocation names per jsonb column (port of opciones_alloc). */
export async function opcionesAlloc(): Promise<Record<string, string[]>> {
  return withClient(async (client: Client) => {
    const out: Record<string, string[]> = {};
    for (const col of COLS_ALLOC) {
      const res = await client.query(
        `SELECT DISTINCT e->>'name' AS name
         FROM catalog_product p, LATERAL jsonb_array_elements(p.${col}) e
         WHERE p.is_deleted = false AND e->>'name' IS NOT NULL AND e->>'name' <> ''
         ORDER BY name`,
      );
      out[col] = (res.rows as Row[]).map((r) => r.name as string);
    }
    return out;
  });
}
