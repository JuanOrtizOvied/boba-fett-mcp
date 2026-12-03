// Real-estate card builder (port of inmuebles.py read-side). Matches each ficha
// property row against property_holding and builds its card; unmatched rows become a
// prefilled "new" card. Write-side (coerce/validate/INSERT) is S3.
import type { Client } from "pg";
import { z } from "zod";
import {
  display,
  g,
  coerce,
  validarAllocEnum,
  validarTextEnum,
  CoercionError,
  GEO_FOCUS_PERMITIDOS,
  TEXT_ENUM,
  type Campo,
  type CampoDescriptor,
} from "./fields";
import { withClient, withTransaction, isUniqueViolation } from "./db";
import { parseAllocations, type Row } from "./repository";
import type { Card } from "./cards_ficha";

const UMBRAL = 0.4;
const CODE_RE = /^INM-\d+$/i;

// underlying of an inmueble is a CLOSED binary list (Perú vs Exterior), specific to
// this context — not the global free underlying of financial products.
const UNDERLYING_INMUEBLE_PERMITIDOS = [
  "Propiedades Directas Perú", "Propiedades Directas Exterior",
] as const;

// Gestor/administrator: binary Perú vs Exterior, exact BD strings (no accent/lowercase
// as stored) so new inmuebles group with existing rows.
const GESTOR_PERU = "Inversiones directas en propiedades empresas Peru";
const GESTOR_EXTERIOR = "Inversiones directas en propiedades fuera de peru";

const ALLOC_ENUM_INMUEBLE: Record<string, readonly string[]> = {
  geographic_focus: GEO_FOCUS_PERMITIDOS,
  underlying: UNDERLYING_INMUEBLE_PERMITIDOS,
};

const PAIS_A_GEO: Record<string, string> = {
  peru: "Perú",
  eeuu: "EEUU", "ee uu": "EEUU", "estados unidos": "EEUU",
  "estados unidos de america": "EEUU", usa: "EEUU", us: "EEUU",
  "united states": "EEUU", "united states of america": "EEUU",
  chile: "Latam ex-Perú", colombia: "Latam ex-Perú", mexico: "Latam ex-Perú",
  argentina: "Latam ex-Perú", brasil: "Latam ex-Perú", brazil: "Latam ex-Perú",
  uruguay: "Latam ex-Perú", paraguay: "Latam ex-Perú", bolivia: "Latam ex-Perú",
  ecuador: "Latam ex-Perú", venezuela: "Latam ex-Perú", panama: "Latam ex-Perú",
  "costa rica": "Latam ex-Perú", guatemala: "Latam ex-Perú", honduras: "Latam ex-Perú",
  nicaragua: "Latam ex-Perú", "el salvador": "Latam ex-Perú",
  "republica dominicana": "Latam ex-Perú",
  espana: "Desarrollados ex-US", francia: "Desarrollados ex-US",
  france: "Desarrollados ex-US", alemania: "Desarrollados ex-US",
  germany: "Desarrollados ex-US", "reino unido": "Desarrollados ex-US",
  uk: "Desarrollados ex-US", inglaterra: "Desarrollados ex-US",
  italia: "Desarrollados ex-US", portugal: "Desarrollados ex-US",
  canada: "Desarrollados ex-US", japon: "Desarrollados ex-US",
  australia: "Desarrollados ex-US", suiza: "Desarrollados ex-US",
  "paises bajos": "Desarrollados ex-US", holanda: "Desarrollados ex-US",
  irlanda: "Desarrollados ex-US", belgica: "Desarrollados ex-US",
  suecia: "Desarrollados ex-US", noruega: "Desarrollados ex-US",
  dinamarca: "Desarrollados ex-US", austria: "Desarrollados ex-US",
  "nueva zelanda": "Desarrollados ex-US", singapur: "Desarrollados ex-US",
  china: "Emergentes ex-Perú", india: "Emergentes ex-Perú",
  indonesia: "Emergentes ex-Perú", turquia: "Emergentes ex-Perú",
  sudafrica: "Emergentes ex-Perú", rusia: "Emergentes ex-Perú",
  tailandia: "Emergentes ex-Perú", malasia: "Emergentes ex-Perú",
  filipinas: "Emergentes ex-Perú", egipto: "Emergentes ex-Perú",
  vietnam: "Emergentes ex-Perú",
};

function normPais(pais: string): string {
  let s = pais.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
  s = s.replace(/[.\-_,]/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function geoFocusDePais(pais: string | null | undefined): string | null {
  if (!pais) return null;
  return PAIS_A_GEO[normPais(pais)] ?? null;
}

// --------------------------------------------------------------------- schema

export const ItemInmuebleSchema = z.object({
  codigo: z.string().nullish().describe("Código INM-xxxxx si la fila lo trae; None o 'No aplica' si es nuevo."),
  nombre: z.string().describe("Texto de la columna 'Inmuebles (u otras propiedades)'."),
  cliente: z.string().nullish().describe("Cliente dueño del inmueble (de la ficha)."),
  pais: z.string().nullish().describe("País del inmueble (columna 'Pais')."),
  pertenencia: z.string().nullish().describe("'Solo tu' / 'junto con otras personas'."),
  ownership_pct: z.number().nullish().describe("Fracción de pertenencia 0-1 (1, 0.5)."),
  valor_usd: z.number().nullish().describe("Valor estimado en USD."),
  alquiler_mensual_usd: z.number().nullish().describe("Monto de alquiler mensual (USD)."),
  uso: z.string().nullish().describe("Uso de la propiedad: 'Uso propio' / 'Renta'."),
});
export type ItemInmueble = z.infer<typeof ItemInmuebleSchema>;

// ----------------------------------------------- editable whitelist + display

// (key, label, UI group, column, kind). `code` is intentionally absent (read-only).
const CAMPOS: [string, string, string, string, Campo["kind"]][] = [
  ["name", "Inmueble", "inmueble", "name", "text"],
  ["client", "Cliente", "inmueble", "client", "text"],
  ["usage", "Uso", "inmueble", "usage", "text"],
  ["ownership_pct", "Pertenencia", "inmueble", "ownership_pct", "pct"],
  ["estimated_value_usd", "Valor estimado (USD)", "inmueble", "estimated_value_usd", "num"],
  ["monthly_rent_usd", "Alquiler mensual (USD)", "inmueble", "monthly_rent_usd", "num"],
  ["currency", "Moneda", "inmueble", "currency", "text"],
  ["investment_horizon", "Horizonte", "inmueble", "investment_horizon", "text"],
  ["manager", "Gestor", "inmueble", "manager", "text"],
  ["administrator", "Custodio", "inmueble", "administrator", "text"],
  ["asset_class", "Activo", "clasificacion", "asset_class", "alloc"],
  ["geographic_focus", "Geografía", "clasificacion", "geographic_focus", "alloc"],
  ["underlying", "Subyacente", "clasificacion", "underlying", "alloc"],
  ["return_min", "Rendimiento mín.", "rendimiento", "return_min", "pct"],
  ["return_max", "Rendimiento máx.", "rendimiento", "return_max", "pct"],
  ["flows_min", "Flujos mín.", "rendimiento", "flows_min", "pct"],
  ["flows_max", "Flujos máx.", "rendimiento", "flows_max", "pct"],
];

const COLS =
  "id, code, client, name, manager, administrator, asset_class, geographic_focus, " +
  "underlying, currency, investment_horizon, usage, flows_min, flows_max, " +
  "return_min, return_max, ownership_pct, estimated_value_usd, monthly_rent_usd";

// key -> [column, kind]: the ONLY columns the UI may write (port of inmuebles.FIELDS).
const FIELDS_INM: Record<string, [string, Campo["kind"]]> = Object.fromEntries(
  CAMPOS.map(([key, , , col, kind]) => [key, [col, kind]]),
);

function pct(v: unknown): string | null {
  return v === null || v === undefined ? null : `${(Number(v) * 100).toFixed(2)}%`;
}

function rangoRendimiento(rmin: unknown, rmax: unknown): string | null {
  const a = pct(rmin);
  const b = pct(rmax);
  if (a && b && a !== b) return `${a} – ${b}`;
  return a || b;
}

function nombres(raw: unknown, n = 3): string[] {
  return parseAllocations(raw).map((a) => a.name).filter(Boolean).slice(0, n);
}

function paisDe(row: Row): string | null {
  const geos = nombres(row.geographic_focus, 1);
  return geos.length ? geos[0] : null;
}

function descripcion(row: Row): string | null {
  const partes: string[] = [];
  const activos = nombres(row.asset_class);
  if (activos.length) partes.push("Activo: " + activos.join(", "));
  const geos = nombres(row.geographic_focus);
  if (geos.length) partes.push("Geografía: " + geos.join(", "));
  const subyac = nombres(row.underlying);
  if (subyac.length) partes.push("Subyacente: " + subyac.join(", "));
  if (row.usage) partes.push("Uso: " + String(row.usage));
  if (row.ownership_pct !== null && row.ownership_pct !== undefined) {
    partes.push(`Pertenencia: ${g(Number(row.ownership_pct) * 100)}%`);
  }
  if (row.monthly_rent_usd) {
    partes.push(`Alquiler: USD ${Math.round(Number(row.monthly_rent_usd)).toLocaleString("en-US")}/mes`);
  }
  return partes.join(" · ") || null;
}

function campoDictInmueble(
  key: string, label: string, grupo: string, col: string, kind: Campo["kind"], value: string,
): CampoDescriptor {
  const estricto = col in ALLOC_ENUM_INMUEBLE || col in TEXT_ENUM;
  const d: CampoDescriptor = { key, label, kind, table: grupo, value, estricto };
  if (col in ALLOC_ENUM_INMUEBLE) d.opciones = [...ALLOC_ENUM_INMUEBLE[col]];
  else if (col in TEXT_ENUM) d.opciones = [...TEXT_ENUM[col]];
  return d;
}

function camposDeInmueble(row: Row): CampoDescriptor[] {
  return CAMPOS.map(([key, label, grupo, col, kind]) =>
    campoDictInmueble(key, label, grupo, col, kind, display(kind, row[col])),
  );
}

function camposPrefillInmueble(prefill: Record<string, string>): CampoDescriptor[] {
  return CAMPOS.map(([key, label, grupo, col, kind]) =>
    campoDictInmueble(key, label, grupo, col, kind, prefill[key] ?? ""),
  );
}

function prefillDesdeItem(it: ItemInmueble): Record<string, string> {
  const pre: Record<string, string> = {};
  if (it.nombre) pre.name = it.nombre;
  if (it.cliente) pre.client = it.cliente;
  if (it.uso) pre.usage = it.uso;
  if (it.ownership_pct !== null && it.ownership_pct !== undefined) {
    pre.ownership_pct = g(Number(it.ownership_pct) * 100);
  }
  if (it.valor_usd !== null && it.valor_usd !== undefined) pre.estimated_value_usd = g(Number(it.valor_usd));
  if (it.alquiler_mensual_usd !== null && it.alquiler_mensual_usd !== undefined) {
    pre.monthly_rent_usd = g(Number(it.alquiler_mensual_usd));
  }
  pre.currency = "dólares";
  pre.investment_horizon = "Largo plazo";
  const pais = (it.pais ?? "").trim();
  if (pais) {
    const esPeru = normPais(pais) === "peru";
    pre.asset_class = "Inmobiliario Directo | 100";
    const geo = geoFocusDePais(pais);
    if (geo) pre.geographic_focus = `${geo} | 100`;
    pre.underlying = `Propiedades Directas ${esPeru ? "Perú" : "Exterior"} | 100`;
    const gestor = esPeru ? GESTOR_PERU : GESTOR_EXTERIOR;
    pre.manager = gestor;
    pre.administrator = gestor;
  }
  return pre;
}

// ------------------------------------------------------------------ matching

function cardDesdeRow(row: Row, it: ItemInmueble, similitud: number): Card {
  const valor =
    it.valor_usd !== null && it.valor_usd !== undefined
      ? it.valor_usd
      : row.estimated_value_usd !== null && row.estimated_value_usd !== undefined
        ? Number(row.estimated_value_usd)
        : null;
  const usage = (row.usage as string | null) ?? null;
  const tipo = usage || (nombres(row.asset_class, 1)[0] ?? null);
  return {
    origen: "inmueble",
    codigo: row.code,
    similitud,
    nombre_ficha: it.nombre,
    ids: { holding: row.id ?? null },
    campos: camposDeInmueble(row),
    administrador: (row.manager as string | null) ?? null,
    producto: row.name,
    serie: null,
    custodio: (row.administrator as string | null) ?? null,
    tipo,
    moneda: (row.currency as string | null) ?? null,
    rendimiento: rangoRendimiento(row.return_min, row.return_max),
    comision: null,
    descripcion: descripcion(row),
    valor_usd: valor,
    pais: paisDe(row),
    alquiler_mensual_usd:
      row.monthly_rent_usd !== null && row.monthly_rent_usd !== undefined
        ? Number(row.monthly_rent_usd)
        : null,
    fuentes: [],
  };
}

function cardNuevo(it: ItemInmueble): Card {
  return {
    origen: "inmueble",
    codigo: null,
    similitud: 0,
    ids: { holding: null },
    campos: camposPrefillInmueble(prefillDesdeItem(it)),
    administrador: null,
    producto: it.nombre,
    serie: null,
    custodio: null,
    tipo: it.uso ?? null,
    moneda: "dólares",
    rendimiento: null,
    comision: null,
    descripcion: null,
    valor_usd: it.valor_usd ?? null,
    pais: it.pais ?? null,
    alquiler_mensual_usd: it.alquiler_mensual_usd ?? null,
    fuentes: [],
  };
}

const SQL_BY_CODE = `SELECT ${COLS} FROM property_holding WHERE code = $1 AND is_deleted = false`;

// $1 nombre (needle), $2 cliente ('' = no client filter).
const SQL_FUZZY = `
SELECT ${COLS},
       GREATEST(
           word_similarity(unaccent($1), unaccent(name)),
           similarity(unaccent(name), unaccent($1))
       ) AS score
FROM property_holding
WHERE is_deleted = false
  AND ($2 = '' OR unaccent(client) ILIKE '%' || unaccent($2) || '%')
  AND (
      unaccent(name) % unaccent($1)
      OR unaccent(name) ILIKE '%' || unaccent($1) || '%'
  )
ORDER BY score DESC
LIMIT 1
`;

async function matchUno(client: Client, it: ItemInmueble): Promise<Card> {
  const codigo = (it.codigo ?? "").trim();
  if (codigo && CODE_RE.test(codigo)) {
    const res = await client.query(SQL_BY_CODE, [codigo.toUpperCase()]);
    const row = res.rows[0] as Row | undefined;
    if (row) return cardDesdeRow(row, it, 100);
  }
  const fres = await client.query(SQL_FUZZY, [it.nombre, (it.cliente ?? "").trim()]);
  const frow = fres.rows[0] as Row | undefined;
  if (frow && Number(frow.score) >= UMBRAL) {
    return cardDesdeRow(frow, it, Math.round(Number(frow.score) * 100));
  }
  return cardNuevo(it);
}

/** Match every inmueble against property_holding and build its card. */
export async function construirCardsInmuebles(inmuebles: ItemInmueble[]): Promise<Card[]> {
  if (inmuebles.length === 0) return [];
  return withClient(async (client: Client) => {
    const out: Card[] = [];
    for (const it of inmuebles) out.push(await matchUno(client, it));
    return out;
  });
}

const COLS_ALLOC = ["asset_class", "geographic_focus", "underlying"] as const;

/** DISTINCT allocation names across property_holding, with geographic_focus always
 * offering the full whitelist (port of inmuebles.opciones_alloc). */
export async function opcionesAllocInmuebles(): Promise<Record<string, string[]>> {
  return withClient(async (client: Client) => {
    const out: Record<string, string[]> = {};
    for (const col of COLS_ALLOC) {
      const res = await client.query(
        `SELECT DISTINCT e->>'name' AS name
         FROM property_holding p, LATERAL jsonb_array_elements(p.${col}) e
         WHERE p.is_deleted = false AND e->>'name' IS NOT NULL AND e->>'name' <> ''
         ORDER BY name`,
      );
      out[col] = (res.rows as Row[]).map((r) => r.name as string);
    }
    out.geographic_focus = [...new Set([...(out.geographic_focus ?? []), ...GEO_FOCUS_PERMITIDOS])].sort();
    return out;
  });
}

// --------------------------------------------------------------------- writes
// (port of inmuebles.py _coerce_cambios / actualizar_inmueble / crear_inmueble /
// refrescar_inmueble)

export interface InmuebleWriteResult {
  ok: boolean;
  code: string | null;
  aplicados: number;
  errores: string[];
}

export interface InmuebleCreateResult {
  ok: boolean;
  code: string | null;
  ids: { holding: number } | null;
  errores: string[];
}

/** Validate + coerce `cambios` into a column map (the inmueble closed lists use
 * ALLOC_ENUM_INMUEBLE, not the catalog's ALLOC_ENUM). */
function coerceCambios(cambios: Record<string, unknown>): { cols: Record<string, unknown>; errores: string[] } {
  const cols: Record<string, unknown> = {};
  const errores: string[] = [];
  for (const [key, value] of Object.entries(cambios ?? {})) {
    const campo = FIELDS_INM[key];
    if (!campo) {
      errores.push(`campo no editable: ${key}`);
      continue;
    }
    const [col, kind] = campo;
    let v: unknown;
    try {
      v = coerce(kind, value);
    } catch (err) {
      const msg = err instanceof CoercionError ? err.message : String(err);
      errores.push(`${key}: ${msg}`);
      continue;
    }
    let enumErr: string | null = null;
    if (kind === "alloc") {
      enumErr = validarAllocEnum(col, v, ALLOC_ENUM_INMUEBLE);
    } else if (kind === "text") {
      const [cv, err] = validarTextEnum(col, v);
      v = cv;
      enumErr = err;
    }
    if (enumErr) {
      errores.push(`${key}: ${enumErr}`);
      continue;
    }
    cols[col] = v;
  }
  return { cols, errores };
}

/** Validate + persist edits to one property_holding row. */
export async function actualizarInmueble(
  holdingId: number,
  cambios: Record<string, unknown>,
): Promise<InmuebleWriteResult> {
  const { cols, errores } = coerceCambios(cambios);
  if (errores.length) return { ok: false, code: null, aplicados: 0, errores };
  const keys = Object.keys(cols);
  if (keys.length === 0) return { ok: true, code: null, aplicados: 0, errores: [] };

  const sets = keys.map((c, i) => `${c} = $${i + 2}`).join(", ");
  const sql =
    `UPDATE property_holding SET ${sets}, updated_at = now() ` +
    `WHERE id = $1 AND is_deleted = false RETURNING code`;
  return withClient(async (client: Client) => {
    const res = await client.query(sql, [holdingId, ...keys.map((k) => cols[k])]);
    const row = res.rows[0] as Row | undefined;
    if (!row) {
      return { ok: false, code: null, aplicados: 0, errores: ["inmueble no encontrado o eliminado"] };
    }
    return { ok: true, code: row.code as string, aplicados: keys.length, errores: [] };
  });
}

async function nextCodeInmueble(client: Client): Promise<string> {
  const res = await client.query(
    "SELECT COALESCE(MAX((regexp_replace(code, '\\D', '', 'g'))::int), 0) + 1 AS n " +
      "FROM property_holding WHERE code ~ '^INM-[0-9]+$'",
  );
  const n = Number((res.rows[0] as Row).n);
  return `INM-${String(n).padStart(5, "0")}`;
}

/** Insert a NEW inmueble with autogenerated INM-xxxxx code. */
export async function crearInmueble(cambios: Record<string, unknown>): Promise<InmuebleCreateResult> {
  const prep = coerceCambios(cambios);
  const errores = prep.errores;
  // Drop empty values so NOT-NULL/defaults behave; keep explicit zeros.
  const cols: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prep.cols)) {
    if (v !== null && v !== "[]") cols[k] = v;
  }
  if (!cols.name) errores.push("El nombre del inmueble es obligatorio");
  if (!cols.client) errores.push("El cliente es obligatorio");
  if (errores.length) return { ok: false, code: null, ids: null, errores };

  const colKeys = Object.keys(cols);
  const keys = ["code", ...colKeys];
  return withClient(async (client: Client) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await withTransaction(client, async () => {
          const code = await nextCodeInmueble(client);
          const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");
          const sql = `INSERT INTO property_holding (${keys.join(", ")}) VALUES (${placeholders}) RETURNING id`;
          const res = await client.query(sql, [code, ...colKeys.map((k) => cols[k])]);
          return { ok: true, code, ids: { holding: (res.rows[0] as Row).id as number }, errores: [] as string[] };
        });
      } catch (err) {
        if (isUniqueViolation(err)) continue;
        throw err;
      }
    }
    return { ok: false, code: null, ids: null, errores: ["no se pudo asignar un código único, reintentá"] };
  });
}

/** Rebuild one inmueble card from the live row (used after an edit/create). */
export async function refrescarInmueble(holdingId: number, valorUsd: number | null): Promise<Card | null> {
  return withClient(async (client: Client) => {
    const res = await client.query(
      `SELECT ${COLS} FROM property_holding WHERE id = $1 AND is_deleted = false`,
      [holdingId],
    );
    const row = res.rows[0] as Row | undefined;
    if (!row) return null;
    const it: ItemInmueble = { nombre: row.name as string, valor_usd: valorUsd };
    return cardDesdeRow(row, it, 100);
  });
}
