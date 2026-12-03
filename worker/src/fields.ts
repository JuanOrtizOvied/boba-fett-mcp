// Editable-field descriptors (read-side port of editar.py). Builds the `campos[]`
// each card carries so the UI can render its edit form. The write-side (coerce +
// validation + UPDATE) is S3 and lives elsewhere.

export interface Campo {
  key: string;
  label: string;
  table: "product" | "series" | "admin";
  column: string;
  kind: "text" | "pct" | "num" | "alloc";
}

// Whitelist: the ONLY columns the UI may write. `code` is intentionally absent.
const PRODUCTO: Campo[] = [
  { key: "name", label: "Producto", table: "product", column: "name", kind: "text" },
  { key: "ticker_isin", label: "Ticker / ISIN", table: "product", column: "ticker_isin", kind: "text" },
  { key: "manager", label: "Administrador", table: "product", column: "manager", kind: "text" },
  { key: "currency", label: "Moneda", table: "product", column: "currency", kind: "text" },
  { key: "investment_horizon", label: "Horizonte", table: "product", column: "investment_horizon", kind: "text" },
  { key: "asset_class", label: "Activo", table: "product", column: "asset_class", kind: "alloc" },
  { key: "geographic_focus", label: "Geografía", table: "product", column: "geographic_focus", kind: "alloc" },
  { key: "underlying", label: "Subyacente", table: "product", column: "underlying", kind: "alloc" },
];
const SERIE: Campo[] = [
  { key: "series", label: "Serie", table: "series", column: "series", kind: "text" },
  { key: "management_fee_ter", label: "Comisión (TER)", table: "series", column: "management_fee_ter", kind: "pct" },
  { key: "return_min", label: "Rendimiento mín.", table: "series", column: "return_min", kind: "pct" },
  { key: "return_max", label: "Rendimiento máx.", table: "series", column: "return_max", kind: "pct" },
  { key: "flows_min", label: "Flujos mín.", table: "series", column: "flows_min", kind: "num" },
  { key: "flows_max", label: "Flujos máx.", table: "series", column: "flows_max", kind: "num" },
];
const ADMIN: Campo[] = [
  { key: "administrator", label: "Custodio", table: "admin", column: "administrator", kind: "text" },
  { key: "custody_fee", label: "Comisión custodia", table: "admin", column: "custody_fee", kind: "pct" },
  { key: "buy_commission", label: "Comisión compra", table: "admin", column: "buy_commission", kind: "pct" },
  { key: "sell_commission", label: "Comisión venta", table: "admin", column: "sell_commission", kind: "pct" },
  { key: "billing_currency", label: "Moneda facturación", table: "admin", column: "billing_currency", kind: "text" },
  { key: "minimum_usd", label: "Mínimo (USD)", table: "admin", column: "minimum_usd", kind: "num" },
  { key: "min_commission_usd", label: "Comisión mínima (USD)", table: "admin", column: "min_commission_usd", kind: "num" },
];

export const CAMPOS_POR_TABLA: Record<string, Campo[]> = {
  product: PRODUCTO,
  series: SERIE,
  admin: ADMIN,
};

// Closed-list jsonb alloc columns: geographic_focus admits only these 5 buckets.
export const GEO_FOCUS_PERMITIDOS = [
  "EEUU", "Desarrollados ex-US", "Emergentes ex-Perú", "Latam ex-Perú", "Perú",
] as const;
export const ALLOC_ENUM: Record<string, readonly string[]> = {
  geographic_focus: GEO_FOCUS_PERMITIDOS,
};

// Closed-list TEXT columns (not jsonb). Values are the exact BD strings.
export const MONEDA_PERMITIDAS = ["dólares", "soles"] as const;
export const HORIZONTE_PERMITIDOS = ["Corto plazo", "Mediano plazo", "Largo plazo"] as const;
export const TEXT_ENUM: Record<string, readonly string[]> = {
  currency: MONEDA_PERMITIDAS,
  billing_currency: MONEDA_PERMITIDAS,
  investment_horizon: HORIZONTE_PERMITIDOS,
};

// Mimic Python's %g (6 significant digits, trailing zeros trimmed) for the
// financial magnitudes this app shows.
export function g(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  let s = n.toPrecision(6);
  if (!s.includes("e") && s.includes(".")) s = s.replace(/\.?0+$/, "");
  return s;
}

function formatAlloc(raw: unknown): string {
  let arr: unknown = raw;
  if (arr === null || arr === undefined) return "";
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return "";
    }
  }
  if (!Array.isArray(arr)) return "";
  const out: string[] = [];
  for (const it of arr) {
    if (!it || typeof it !== "object") continue;
    const rec = it as Record<string, unknown>;
    const nombre = String(rec.name ?? "").trim();
    if (!nombre) continue;
    const pct = rec.percentage;
    out.push(typeof pct === "number" ? `${nombre} | ${g(pct)}` : nombre);
  }
  return out.join("\n");
}

/** Turn a stored value into the UI display value (edit form). */
export function display(kind: Campo["kind"], raw: unknown): string {
  if (raw === null || raw === undefined) {
    if (kind !== "alloc") return "";
  }
  if (kind === "text") return raw === null || raw === undefined ? "" : String(raw);
  if (kind === "num") return g(Number(raw));
  if (kind === "pct") return g(Number(raw) * 100);
  if (kind === "alloc") return formatAlloc(raw);
  return "";
}

export interface CampoDescriptor {
  key: string;
  label: string;
  kind: string;
  table: string;
  value: string;
  estricto: boolean;
  opciones?: string[];
  confianza?: number;
}

function campoDict(c: Campo, value: string): CampoDescriptor {
  const estricto = c.column in ALLOC_ENUM || c.column in TEXT_ENUM;
  const d: CampoDescriptor = {
    key: c.key,
    label: c.label,
    kind: c.kind,
    table: c.table,
    value,
    estricto,
  };
  if (c.column in ALLOC_ENUM) d.opciones = [...ALLOC_ENUM[c.column]];
  else if (c.column in TEXT_ENUM) d.opciones = [...TEXT_ENUM[c.column]];
  return d;
}

/** Editable descriptors for one card: {key,label,kind,table,value}. */
export function camposDeCard(
  prodRow: Record<string, unknown> | null,
  serieRow: Record<string, unknown> | null,
  adminRow: Record<string, unknown> | null,
): CampoDescriptor[] {
  const out: CampoDescriptor[] = [];
  const fuentes: Record<string, Record<string, unknown> | null> = {
    product: prodRow,
    series: serieRow,
    admin: adminRow,
  };
  for (const [tabla, lista] of Object.entries(CAMPOS_POR_TABLA)) {
    const row = fuentes[tabla];
    if (!row) continue;
    for (const c of lista) out.push(campoDict(c, display(c.kind, row[c.column])));
  }
  return out;
}

/** ALL editable fields with empty values, except where prefill[key] is given. */
export function camposPrefill(prefill: Record<string, string>): CampoDescriptor[] {
  const out: CampoDescriptor[] = [];
  for (const lista of Object.values(CAMPOS_POR_TABLA)) {
    for (const c of lista) out.push(campoDict(c, prefill[c.key] ?? ""));
  }
  return out;
}

// ---------------------------------------------------------------- write-side
// (port of editar.py: coercion + closed-list validation. The DB transactions
// that consume these live in repository.ts / cards_inmuebles.ts.)

// The ONLY table the UI may write per `table`. Fixed literals, never user input.
export const TABLA_SQL: Record<string, string> = {
  product: "catalog_product",
  series: "catalog_product_series",
  admin: "catalog_product_series_admin",
};

// key -> Campo whitelist. A key absent here can never be written.
export const FIELDS: Record<string, Campo> = Object.fromEntries(
  Object.values(CAMPOS_POR_TABLA)
    .flat()
    .map((c) => [c.key, c]),
);

export class CoercionError extends Error {}

function slug(name: string): string {
  let base = name.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  base = base
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return base || "otros";
}

/** 'Renta fija | 60\nCash | 40' -> jsonb text [{name,slugs,percentage}]. */
export function parseAlloc(texto: string): string {
  const items: { name: string; slugs: string[]; percentage: number | null }[] = [];
  for (const raw of (texto ?? "").split("\n")) {
    const linea = raw.trim();
    if (!linea) continue;
    let nombre: string;
    let pctStr: string;
    const bar = linea.indexOf("|");
    if (bar >= 0) {
      nombre = linea.slice(0, bar);
      pctStr = linea.slice(bar + 1);
    } else {
      nombre = linea;
      pctStr = "";
    }
    nombre = nombre.trim();
    if (!nombre) continue;
    pctStr = pctStr.trim().replace(/%/g, "");
    let percentage: number | null = null;
    if (pctStr) {
      const n = Number(pctStr);
      percentage = Number.isFinite(n) ? n : null;
    }
    items.push({ name: nombre, slugs: [slug(nombre)], percentage });
  }
  return JSON.stringify(items);
}

function num(value: unknown): number | null {
  const s = String(value ?? "")
    .trim()
    .replace(/%/g, "")
    .replace(/,/g, "")
    .replace(/USD/g, "")
    .trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n)) throw new CoercionError(`'${value}' no es un número válido`);
  return n;
}

/** Turn a UI display value into the value stored in the column. */
export function coerce(kind: Campo["kind"], value: unknown): unknown {
  if (kind === "text") {
    const s = value === null || value === undefined ? "" : String(value).trim();
    return s || null;
  }
  if (kind === "num") return num(value);
  if (kind === "pct") {
    const n = num(value);
    return n === null ? null : n / 100;
  }
  if (kind === "alloc") return parseAlloc(value === null || value === undefined ? "" : String(value));
  throw new CoercionError(`tipo de campo desconocido: ${kind}`);
}

/** For a closed-list alloc column, reject any name off-list. Returns an error
 * message or null. `enumMap` defaults to ALLOC_ENUM (callers with a context
 * whitelist, e.g. inmuebles, pass their own). */
export function validarAllocEnum(
  column: string,
  rawJson: unknown,
  enumMap: Record<string, readonly string[]> = ALLOC_ENUM,
): string | null {
  const permitido = enumMap[column];
  if (!permitido || permitido.length === 0) return null;
  let items: unknown;
  try {
    items = typeof rawJson === "string" ? JSON.parse(rawJson) : (rawJson ?? []);
  } catch {
    return null;
  }
  if (!Array.isArray(items)) return null;
  const malos: string[] = [];
  for (const it of items) {
    if (it && typeof it === "object") {
      const n = String((it as Record<string, unknown>).name ?? "").trim();
      if (n && !permitido.includes(n)) malos.push(n);
    }
  }
  if (malos.length) {
    return `valor no permitido: ${malos.join(", ")}. Opciones válidas: ${permitido.join(", ")}`;
  }
  return null;
}

function normEnum(s: string): string {
  const base = s.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  return base.replace(/\s+/g, " ").trim().toLowerCase();
}

/** For a closed-list TEXT column, map `value` to its canonical allowed form.
 * Returns [canonicalValue, error]. Empty/null passes (optional field). */
export function validarTextEnum(
  column: string,
  value: unknown,
  enumMap: Record<string, readonly string[]> = TEXT_ENUM,
): [unknown, string | null] {
  const permitido = enumMap[column];
  if (!permitido || permitido.length === 0 || value === null || value === undefined || value === "") {
    return [value, null];
  }
  const objetivo = normEnum(String(value));
  for (const opt of permitido) {
    if (normEnum(opt) === objetivo) return [opt, null];
  }
  return [value, `valor no permitido: ${value}. Opciones válidas: ${permitido.join(", ")}`];
}
