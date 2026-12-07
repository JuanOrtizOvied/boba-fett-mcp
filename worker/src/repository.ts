// PostgreSQL adapter (TS port of repository.py): turns catalog rows into domain
// objects. All queries are parameterized ($1, $2, ...) — never string-interpolated —
// and exclude soft-deleted rows (is_deleted = false).
import type { Client } from "pg";
import { withClient, withTransaction, isUniqueViolation } from "./db";
import { FIELDS, TABLA_SQL, coerce, validarAllocEnum, validarTextEnum, CoercionError } from "./fields";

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

// Compact product record for the LLM search catalog (port of CatalogItem).
export interface CatalogItem {
  productoId: number;
  code: string;
  nombre: string;
  manager: string | null;
  currency: string | null;
  investmentHorizon: string | null;
  assetClass: string[];
  series: string[];
  administradores: string[];
}

/** Every active product with its series + administrators aggregated, one row each
 * (port of fetch_catalog). Builds the compact catalog the LLM reasons over. */
export async function fetchCatalog(): Promise<CatalogItem[]> {
  return withClient(async (client: Client) => {
    const res = await client.query(`
      SELECT
          p.id, p.code, p.name, p.manager, p.currency, p.investment_horizon, p.asset_class,
          COALESCE(array_agg(DISTINCT s.series)
                   FILTER (WHERE s.series IS NOT NULL AND s.series <> '-'), '{}') AS series,
          COALESCE(array_agg(DISTINCT a.administrator)
                   FILTER (WHERE a.administrator IS NOT NULL), '{}') AS administrators
      FROM catalog_product p
      LEFT JOIN catalog_product_series s ON s.product_code = p.code AND s.is_deleted = false
      LEFT JOIN catalog_product_series_admin a ON a.product_code = p.code AND a.is_deleted = false
      WHERE p.is_deleted = false
      GROUP BY p.id, p.code, p.name, p.manager, p.currency, p.investment_horizon, p.asset_class
      ORDER BY p.name`);
    return (res.rows as Row[]).map((r) => ({
      productoId: r.id as number,
      code: r.code as string,
      nombre: r.name as string,
      manager: (r.manager as string | null) ?? null,
      currency: (r.currency as string | null) ?? null,
      investmentHorizon: (r.investment_horizon as string | null) ?? null,
      assetClass: parseAllocations(r.asset_class).map((a) => a.name).filter(Boolean),
      series: (r.series as string[] | null) ?? [],
      administradores: (r.administrators as string[] | null) ?? [],
    }));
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
               flows_min, flows_max, entry_minimum_usd, min_permanence_months,
               early_exit, penalty_pct, has_insurance, maturity_date
        FROM catalog_product_series
        WHERE product_code = ANY($1::text[]) AND is_deleted = false
        ORDER BY series
        `,
      [unique],
    );
    const adminRes = await client.query(
      `
        SELECT id, product_code, series, administrator, custody_fee, buy_commission,
               sell_commission, billing_currency, minimum_usd, min_commission_usd,
               fixed_sale_cost_usd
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

// ------------------------------------------------------------------- writes
// (port of editar.py actualizar_producto / crear_producto + the refresh read)

type PorTabla = { product: Record<string, unknown>; series: Record<string, unknown>; admin: Record<string, unknown> };

export interface WriteResult {
  ok: boolean;
  code: string | null;
  aplicados: number;
  errores: string[];
}

export interface CreateResult {
  ok: boolean;
  code: string | null;
  ids: { product: number; series: number | null; admin: number | null } | null;
  errores: string[];
}

/** Validate + coerce `cambios` into per-table column maps. Collects every error
 * (nothing is written if any field fails). Mirrors editar.py's per-key loop. */
function prepararCambios(cambios: Record<string, unknown>, requireRow: boolean, ids: Record<string, number | null>): {
  porTabla: PorTabla;
  errores: string[];
} {
  const porTabla: PorTabla = { product: {}, series: {}, admin: {} };
  const errores: string[] = [];
  for (const [key, value] of Object.entries(cambios ?? {})) {
    const campo = FIELDS[key];
    if (!campo) {
      errores.push(`campo no editable: ${key}`);
      continue;
    }
    if (requireRow && ids[campo.table] == null) {
      errores.push(`no hay fila de ${campo.table} para editar '${key}'`);
      continue;
    }
    let v: unknown;
    try {
      v = coerce(campo.kind, value);
    } catch (err) {
      const msg = err instanceof CoercionError ? err.message : String(err);
      errores.push(`${campo.label}: ${msg}`);
      continue;
    }
    let enumErr: string | null = null;
    if (campo.kind === "alloc") {
      enumErr = validarAllocEnum(campo.column, v);
    } else if (campo.kind === "text") {
      const [cv, err] = validarTextEnum(campo.column, v);
      v = cv;
      enumErr = err;
    }
    if (enumErr) {
      errores.push(`${campo.label}: ${enumErr}`);
      continue;
    }
    // On create, drop empty values so NOT-NULL/defaults behave; keep on update.
    if (requireRow || (v !== null && v !== "[]")) {
      (porTabla[campo.table as keyof PorTabla] as Record<string, unknown>)[campo.column] = v;
    }
  }
  return { porTabla, errores };
}

/** Validate + persist field edits (port of editar.actualizar_producto). */
export async function actualizarProducto(
  productId: number,
  seriesId: number | null,
  adminId: number | null,
  cambios: Record<string, unknown>,
): Promise<WriteResult> {
  const ids: Record<string, number | null> = { product: productId, series: seriesId, admin: adminId };
  const { porTabla, errores } = prepararCambios(cambios, true, ids);
  if (errores.length) return { ok: false, code: null, aplicados: 0, errores };

  return withClient(async (client: Client) => {
    try {
      return await withTransaction(client, async () => {
        let aplicados = 0;
        const fallos: string[] = [];
        for (const tabla of ["product", "series", "admin"] as const) {
          const columnas = porTabla[tabla];
          const cols = Object.keys(columnas);
          if (cols.length === 0) continue;
          const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(", ");
          const sql = `UPDATE ${TABLA_SQL[tabla]} SET ${sets} WHERE id = $1 AND is_deleted = false`;
          const res = await client.query(sql, [ids[tabla], ...cols.map((c) => columnas[c])]);
          if (res.rowCount === 0) fallos.push(`fila de ${tabla} no encontrada o eliminada`);
          else aplicados += cols.length;
        }
        if (fallos.length) {
          // Abort the whole edit: throw so withTransaction rolls back.
          throw new RollbackError(fallos);
        }
        const prow = await client.query("SELECT code FROM catalog_product WHERE id = $1", [productId]);
        const code = (prow.rows[0] as Row | undefined)?.code as string | undefined;
        return { ok: true, code: code ?? null, aplicados, errores: [] as string[] };
      });
    } catch (err) {
      if (err instanceof RollbackError) {
        return { ok: false, code: null, aplicados: 0, errores: err.errores };
      }
      throw err;
    }
  });
}

class RollbackError extends Error {
  constructor(public errores: string[]) {
    super("rollback");
  }
}

async function nextCode(client: Client): Promise<string> {
  const res = await client.query(
    "SELECT COALESCE(MAX((regexp_replace(code, '\\D', '', 'g'))::int), 0) + 1 AS n " +
      "FROM catalog_product WHERE code ~ '^BD-[0-9]+$'",
  );
  const n = Number((res.rows[0] as Row).n);
  return `BD-${String(n).padStart(5, "0")}`;
}

async function insert(client: Client, table: string, cols: Record<string, unknown>): Promise<number> {
  const keys = Object.keys(cols);
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
  const sql = `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${placeholders}) RETURNING id`;
  const res = await client.query(sql, keys.map((k) => cols[k]));
  return (res.rows[0] as Row).id as number;
}

/** Insert a NEW product with autogenerated code (port of editar.crear_producto). */
export async function crearProducto(cambios: Record<string, unknown>): Promise<CreateResult> {
  const { porTabla, errores } = prepararCambios(cambios, false, {});
  if (!porTabla.product.name) errores.push("El nombre del producto es obligatorio");
  if (errores.length) return { ok: false, code: null, ids: null, errores };

  return withClient(async (client: Client) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await withTransaction(client, async () => {
          const code = await nextCode(client);
          const pid = await insert(client, "catalog_product", { code, ...porTabla.product });
          let sid: number | null = null;
          let aid: number | null = null;
          if (Object.keys(porTabla.series).length || Object.keys(porTabla.admin).length) {
            const sname = (porTabla.series.series as string | undefined) || "-";
            delete porTabla.series.series;
            sid = await insert(client, "catalog_product_series", {
              product_code: code,
              series: sname,
              ...porTabla.series,
            });
            if (Object.keys(porTabla.admin).length) {
              const adminName = (porTabla.admin.administrator as string | undefined) || "-";
              delete porTabla.admin.administrator;
              aid = await insert(client, "catalog_product_series_admin", {
                product_code: code,
                series: sname,
                administrator: adminName,
                ...porTabla.admin,
              });
            }
          }
          return { ok: true, code, errores: [] as string[], ids: { product: pid, series: sid, admin: aid } };
        });
      } catch (err) {
        if (isUniqueViolation(err)) continue;
        throw err;
      }
    }
    return { ok: false, code: null, ids: null, errores: ["no se pudo asignar un código único, reintentá"] };
  });
}

/** Fetch the live product/series/admin rows for one card (used by refrescarCard). */
export async function fetchForRefresh(
  productId: number,
  seriesId: number | null,
  adminId: number | null,
): Promise<{ prod: Row; serie: Row | null; arow: Row | null } | null> {
  return withClient(async (client: Client) => {
    const p = await client.query(
      `SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
              asset_class, geographic_focus, underlying
       FROM catalog_product WHERE id = $1 AND is_deleted = false`,
      [productId],
    );
    const prod = p.rows[0] as Row | undefined;
    if (!prod) return null;
    let serie: Row | null = null;
    if (seriesId != null) {
      const s = await client.query(
        `SELECT id, series, management_fee_ter, return_min, return_max, flows_min, flows_max,
                entry_minimum_usd, min_permanence_months, early_exit, penalty_pct,
                has_insurance, maturity_date
         FROM catalog_product_series WHERE id = $1 AND is_deleted = false`,
        [seriesId],
      );
      serie = (s.rows[0] as Row | undefined) ?? null;
    }
    let arow: Row | null = null;
    if (adminId != null) {
      const a = await client.query(
        `SELECT id, series, administrator, custody_fee, buy_commission, sell_commission,
                billing_currency, minimum_usd, min_commission_usd, fixed_sale_cost_usd
         FROM catalog_product_series_admin WHERE id = $1 AND is_deleted = false`,
        [adminId],
      );
      arow = (a.rows[0] as Row | undefined) ?? null;
    }
    return { prod, serie, arow };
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
