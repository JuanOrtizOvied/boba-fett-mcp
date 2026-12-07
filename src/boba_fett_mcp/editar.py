"""Editable catalog fields + write-back for the ficha cards.

Every real column of the three catalog tables (except the product `code`) is
editable from the MCP Apps UI. This module owns:

  - FIELDS: the whitelist (key -> label, table, column, kind). Nothing outside it
    can ever be written.
  - coercion between the UI's display form and the stored form (text / pct / num /
    jsonb allocation list).
  - campos_de_card(): the editable descriptors a card carries.
  - actualizar_producto(): validate -> coerce -> parameterized UPDATE per table,
    located by row id, guarded by is_deleted = false.

It imports only the database layer (no ficha import) to stay cycle-free; the
server tool rebuilds the refreshed card via ficha after a successful write.
"""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from datetime import date
from typing import Any

import asyncpg

from boba_fett_mcp import database as db


@dataclass(frozen=True)
class Campo:
    key: str
    label: str
    table: str  # "product" | "series" | "admin"
    column: str
    kind: str  # "text" | "pct" | "num" | "alloc"


# --- whitelist: the ONLY columns the UI may write. `code` is intentionally absent.
_PRODUCTO = [
    Campo("name", "Nombre de Producto", "product", "name", "text"),
    Campo("ticker_isin", "Ticker / ISIN", "product", "ticker_isin", "text"),
    Campo("manager", "Nombre Gestor", "product", "manager", "text"),
    Campo("currency", "Moneda", "product", "currency", "text"),
    Campo("investment_horizon", "Horizonte de inversión", "product", "investment_horizon", "text"),
    Campo("asset_class", "Clase de Activo", "product", "asset_class", "alloc"),
    Campo("geographic_focus", "Foco Geográfico", "product", "geographic_focus", "alloc"),
    Campo("underlying", "Subyacente", "product", "underlying", "alloc"),
]
_SERIE = [
    Campo("series", "Serie / Clase", "series", "series", "text"),
    Campo("management_fee_ter", "Comisión de Gestión (TER) con IGV", "series", "management_fee_ter", "pct"),
    Campo("flows_min", "Flujos mín.", "series", "flows_min", "num"),
    Campo("flows_max", "Flujos máx.", "series", "flows_max", "num"),
    Campo("return_min", "Rentabilidad mín.", "series", "return_min", "pct"),
    Campo("return_max", "Rentabilidad máx.", "series", "return_max", "pct"),
    Campo("entry_minimum_usd", "Monto mínimo de ingreso (USD)", "series", "entry_minimum_usd", "num"),
    Campo("min_permanence_months", "Permanencia mínima (meses)", "series", "min_permanence_months", "num"),
    Campo("early_exit", "Salida antes de plazo", "series", "early_exit", "text"),
    Campo("penalty_pct", "Penalidad", "series", "penalty_pct", "pct"),
    Campo("has_insurance", "Tiene seguro", "series", "has_insurance", "bool"),
    Campo("maturity_date", "Fecha de vencimiento", "series", "maturity_date", "date"),
]
_ADMIN = [
    # 'administrator' (nombre del custodio) NO está en la lista de campos pedida para
    # la sección ADMINISTRADOR, por eso no se muestra ni se edita. Las filas admin se
    # siguen guardando con administrator="-" por defecto (ver _crear/_insert).
    Campo("custody_fee", "Custodia con IGV", "admin", "custody_fee", "pct"),
    Campo("buy_commission", "Comisión de compra (con IGV)", "admin", "buy_commission", "pct"),
    Campo("sell_commission", "Comisión de venta (con IGV)", "admin", "sell_commission", "pct"),
    Campo("billing_currency", "Moneda de cobro", "admin", "billing_currency", "text"),
    Campo("minimum_usd", "Mínimo (USD)", "admin", "minimum_usd", "num"),
    Campo("min_commission_usd", "Comisión mín. (USD)", "admin", "min_commission_usd", "num"),
    Campo("fixed_sale_cost_usd", "Costo fijo de venta (USD)", "admin", "fixed_sale_cost_usd", "num"),
]

CAMPOS_POR_TABLA: dict[str, list[Campo]] = {
    "product": _PRODUCTO,
    "series": _SERIE,
    "admin": _ADMIN,
}
FIELDS: dict[str, Campo] = {c.key: c for lst in CAMPOS_POR_TABLA.values() for c in lst}

_TABLA_SQL = {
    "product": "catalog_product",
    "series": "catalog_product_series",
    "admin": "catalog_product_series_admin",
}

# Alloc columns whose names are a CLOSED list (the UI shows a <select>, the server
# rejects anything off-list). geographic_focus admits only these 5 buckets BD-wide.
GEO_FOCUS_PERMITIDOS: tuple[str, ...] = (
    "EEUU", "Desarrollados ex-US", "Emergentes ex-Perú", "Latam ex-Perú", "Perú",
)
ALLOC_ENUM: dict[str, tuple[str, ...]] = {"geographic_focus": GEO_FOCUS_PERMITIDOS}

# Closed-list TEXT columns (not jsonb): the UI shows a <select>, the server rejects
# and canonicalizes off-list values. Values are the exact BD strings (único origen).
MONEDA_PERMITIDAS: tuple[str, ...] = ("dólares", "soles")
HORIZONTE_PERMITIDOS: tuple[str, ...] = ("Corto plazo", "Mediano plazo", "Largo plazo")
SALIDA_PERMITIDAS: tuple[str, ...] = ("permitida", "no permitida")
TEXT_ENUM: dict[str, tuple[str, ...]] = {
    "currency": MONEDA_PERMITIDAS,
    "billing_currency": MONEDA_PERMITIDAS,
    "investment_horizon": HORIZONTE_PERMITIDOS,
    "early_exit": SALIDA_PERMITIDAS,
}


# --------------------------------------------------------------- alloc helpers


def _slug(name: str) -> str:
    base = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    base = re.sub(r"[^a-zA-Z0-9]+", "-", base).strip("-").lower()
    return base or "otros"


def parse_alloc(texto: str) -> str:
    """'Renta fija | 60\\nCash | 40' -> jsonb text [{name,slugs,percentage}]."""
    items: list[dict[str, Any]] = []
    for linea in (texto or "").splitlines():
        linea = linea.strip()
        if not linea:
            continue
        if "|" in linea:
            nombre, pct = linea.split("|", 1)
        else:
            nombre, pct = linea, ""
        nombre = nombre.strip()
        if not nombre:
            continue
        pct = pct.strip().replace("%", "")
        try:
            percentage: float | None = float(pct) if pct else None
        except ValueError:
            percentage = None
        items.append({"name": nombre, "slugs": [_slug(nombre)], "percentage": percentage})
    return json.dumps(items, ensure_ascii=False)


def format_alloc(raw: Any) -> str:
    """jsonb text [{name,percentage}] -> 'name | pct' lines for the editor."""
    if raw is None:
        return ""
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError):
            return ""
    if not isinstance(raw, list):
        return ""
    out: list[str] = []
    for it in raw:
        if not isinstance(it, dict):
            continue
        nombre = str(it.get("name", "")).strip()
        if not nombre:
            continue
        pct = it.get("percentage")
        out.append(f"{nombre} | {pct:g}" if isinstance(pct, (int, float)) else nombre)
    return "\n".join(out)


# ------------------------------------------------------------------- coercion


class CoercionError(ValueError):
    pass


def _num(value: Any) -> float | None:
    s = str(value).strip().replace("%", "").replace(",", "").replace("USD", "").strip()
    if s == "":
        return None
    try:
        return float(s)
    except ValueError as exc:
        raise CoercionError(f"'{value}' no es un número válido") from exc


# Sí/No synonyms accepted from the UI (accent/case-insensitive handled by .lower()).
_BOOL_TRUE = {"sí", "si", "s", "true", "1", "yes", "y", "verdadero"}
_BOOL_FALSE = {"no", "n", "false", "0", "falso"}


def _bool(value: Any) -> bool | None:
    if value is None or isinstance(value, bool):
        return value
    s = str(value).strip().lower()
    if s == "":
        return None
    if s in _BOOL_TRUE:
        return True
    if s in _BOOL_FALSE:
        return False
    raise CoercionError(f"'{value}' no es un Sí/No válido")


def _date(value: Any) -> date | None:
    if value is None or isinstance(value, date):
        return value
    s = str(value).strip()
    if s == "":
        return None
    try:
        return date.fromisoformat(s)
    except ValueError as exc:
        raise CoercionError(f"'{value}' no es una fecha válida (usa AAAA-MM-DD)") from exc


def coerce(kind: str, value: Any) -> Any:
    """Turn a UI display value into the value stored in the column."""
    if kind == "text":
        s = str(value).strip() if value is not None else ""
        return s or None
    if kind == "num":
        return _num(value)
    if kind == "pct":
        n = _num(value)
        return None if n is None else n / 100.0
    if kind == "bool":
        return _bool(value)
    if kind == "date":
        return _date(value)
    if kind == "alloc":
        return parse_alloc(str(value) if value is not None else "")
    raise CoercionError(f"tipo de campo desconocido: {kind}")


def display(kind: str, raw: Any) -> str:
    """Turn a stored value into the UI display value (edit form)."""
    if raw is None and kind != "alloc":
        return ""
    if kind == "text":
        return str(raw)
    if kind == "num":
        return f"{float(raw):g}"
    if kind == "pct":
        return f"{float(raw) * 100:g}"
    if kind == "bool":
        return "Sí" if raw else "No"
    if kind == "date":
        return raw.isoformat() if isinstance(raw, date) else str(raw)
    if kind == "alloc":
        return format_alloc(raw)
    return ""


def validar_alloc_enum(
    column: str, raw_json: Any, enum: dict[str, tuple[str, ...]] | None = None
) -> str | None:
    """For a closed-list alloc column, ensure every name is allowed.

    `raw_json` is the coerced jsonb text ([{name,slugs,percentage}]). `enum` is the
    column->allowed map to check against (defaults to ALLOC_ENUM; callers with a
    context-specific whitelist, e.g. inmuebles, pass their own). Returns an error
    message if any name is off-list, else None. A column absent from the map passes.
    """
    permitido = (enum if enum is not None else ALLOC_ENUM).get(column)
    if not permitido:
        return None
    try:
        items = json.loads(raw_json) if isinstance(raw_json, str) else (raw_json or [])
    except (ValueError, TypeError):
        return None
    malos = [
        n for it in items if isinstance(it, dict)
        and (n := str(it.get("name", "")).strip()) and n not in permitido
    ]
    if malos:
        return (
            f"valor no permitido: {', '.join(malos)}. "
            f"Opciones válidas: {', '.join(permitido)}"
        )
    return None


def _norm_enum(s: str) -> str:
    """Accent/case-insensitive key for matching a text value to a closed list."""
    base = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode()
    return re.sub(r"\s+", " ", base).strip().lower()


def validar_text_enum(
    column: str, value: Any, enum: dict[str, tuple[str, ...]] | None = None
) -> tuple[Any, str | None]:
    """For a closed-list TEXT column, map `value` to its canonical allowed form.

    `value` is the coerced text (str | None). Returns (canonical_value, error). An
    empty/None value passes (optional field). A recognized value (accent/case
    insensitive) is normalized to the exact BD string; anything else returns an error
    and the original value. A column absent from the map passes unchanged.
    """
    permitido = (enum if enum is not None else TEXT_ENUM).get(column)
    if not permitido or value is None or value == "":
        return value, None
    objetivo = _norm_enum(str(value))
    for opt in permitido:
        if _norm_enum(opt) == objetivo:
            return opt, None
    return value, (
        f"valor no permitido: {value}. Opciones válidas: {', '.join(permitido)}"
    )


def _campo_dict(c: Campo, value: str) -> dict:
    """Descriptor for one editable field. Closed-list columns (alloc in ALLOC_ENUM or
    text in TEXT_ENUM) carry `estricto=true` + their `opciones`, so the UI renders a
    <select>."""
    estricto = c.column in ALLOC_ENUM or c.column in TEXT_ENUM or c.kind == "bool"
    d = {
        "key": c.key, "label": c.label, "kind": c.kind, "table": c.table,
        "value": value, "estricto": estricto,
    }
    if c.column in ALLOC_ENUM:
        d["opciones"] = list(ALLOC_ENUM[c.column])
    elif c.column in TEXT_ENUM:
        d["opciones"] = list(TEXT_ENUM[c.column])
    elif c.kind == "bool":
        d["opciones"] = ["Sí", "No"]
    return d


def campos_de_card(prod_row: Any, serie_row: Any, admin_row: Any) -> list[dict]:
    """Editable descriptors for one card: {key,label,kind,table,value}."""
    out: list[dict] = []
    fuentes = {"product": prod_row, "series": serie_row, "admin": admin_row}
    for tabla, lista in CAMPOS_POR_TABLA.items():
        row = fuentes.get(tabla)
        if row is None:
            continue
        for c in lista:
            out.append(_campo_dict(c, display(c.kind, row[c.column])))
    return out


def campos_prefill(prefill: dict[str, str]) -> list[dict]:
    """ALL editable fields with empty values, except where prefill[key] is given.

    Used by web cards (products not in the DB) so the user sees the full catalog
    form and can complete it before saving the product as new.
    """
    out: list[dict] = []
    for lista in CAMPOS_POR_TABLA.values():
        for c in lista:
            out.append(_campo_dict(c, prefill.get(c.key, "")))
    return out


# --------------------------------------------------------------------- write


async def actualizar_producto(
    product_id: int | None,
    series_id: int | None,
    admin_id: int | None,
    cambios: dict[str, Any],
) -> dict:
    """Validate + persist field edits. Returns {ok, code, aplicados, errores}.

    Each key in `cambios` must be in FIELDS. Its value is coerced by kind and the
    column is updated on its table, located by the matching row id. Nothing is
    written if any field fails validation.
    """
    ids = {"product": product_id, "series": series_id, "admin": admin_id}
    por_tabla: dict[str, dict[str, Any]] = {"product": {}, "series": {}, "admin": {}}
    errores: list[str] = []

    for key, value in (cambios or {}).items():
        campo = FIELDS.get(key)
        if campo is None:
            errores.append(f"campo no editable: {key}")
            continue
        if ids.get(campo.table) is None:
            errores.append(f"no hay fila de {campo.table} para editar '{key}'")
            continue
        try:
            v = coerce(campo.kind, value)
        except CoercionError as exc:
            errores.append(f"{campo.label}: {exc}")
            continue
        if campo.kind == "alloc":
            enum_err = validar_alloc_enum(campo.column, v)
        elif campo.kind == "text":
            v, enum_err = validar_text_enum(campo.column, v)
        else:
            enum_err = None
        if enum_err:
            errores.append(f"{campo.label}: {enum_err}")
            continue
        por_tabla[campo.table][campo.column] = v

    if errores:
        return {"ok": False, "code": None, "aplicados": 0, "errores": errores}

    aplicados = 0
    code: str | None = None
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        try:
            async with conn.transaction():
                for tabla, columnas in por_tabla.items():
                    if not columnas:
                        continue
                    sets = ", ".join(f"{col} = ${i + 2}" for i, col in enumerate(columnas))
                    sql = (
                        f"UPDATE {_TABLA_SQL[tabla]} SET {sets} "
                        f"WHERE id = $1 AND is_deleted = false"
                    )
                    res = await conn.execute(sql, ids[tabla], *columnas.values())
                    if res.split()[-1] == "0":  # 'UPDATE 0' -> row missing/deleted
                        errores.append(f"fila de {tabla} no encontrada o eliminada")
                    else:
                        aplicados += len(columnas)
                if errores:
                    raise _Rollback()
                prow = await conn.fetchrow(
                    "SELECT code FROM catalog_product WHERE id = $1", product_id
                )
                code = prow["code"] if prow else None
        except _Rollback:
            return {"ok": False, "code": None, "aplicados": 0, "errores": errores}

    return {"ok": True, "code": code, "aplicados": aplicados, "errores": []}


class _Rollback(Exception):
    """Internal: abort the transaction when a row id did not match."""


# ------------------------------------------------------------- create (INSERT)


async def _next_code(conn: Any) -> str:
    """Next BD-xxxxx code = max numeric suffix + 1, zero-padded to 5."""
    row = await conn.fetchrow(
        "SELECT COALESCE(MAX((regexp_replace(code, '\\D', '', 'g'))::int), 0) + 1 AS n "
        "FROM catalog_product WHERE code ~ '^BD-[0-9]+$'"
    )
    return f"BD-{int(row['n']):05d}"


async def _insert(conn: Any, table: str, cols: dict[str, Any]) -> int:
    """Parameterized INSERT ... RETURNING id. Column names come only from the
    FIELDS whitelist plus fixed literals, never from user input."""
    keys = list(cols.keys())
    placeholders = ", ".join(f"${i + 1}" for i in range(len(keys)))
    sql = f"INSERT INTO {table} ({', '.join(keys)}) VALUES ({placeholders}) RETURNING id"
    row = await conn.fetchrow(sql, *cols.values())
    return row["id"]


async def crear_producto(cambios: dict[str, Any], valor_usd: float | None = None) -> dict:
    """Insert a NEW product (code autogenerated) from a web card's form.

    Routes the whitelisted fields to catalog_product (+ a series row if any
    series-level field is set, + an admin row if any admin-level field is set).
    Returns {ok, code, ids, errores}.
    """
    por_tabla: dict[str, dict[str, Any]] = {"product": {}, "series": {}, "admin": {}}
    errores: list[str] = []
    for key, value in (cambios or {}).items():
        campo = FIELDS.get(key)
        if campo is None:
            errores.append(f"campo no editable: {key}")
            continue
        try:
            v = coerce(campo.kind, value)
        except CoercionError as exc:
            errores.append(f"{campo.label}: {exc}")
            continue
        if campo.kind == "alloc":
            enum_err = validar_alloc_enum(campo.column, v)
        elif campo.kind == "text":
            v, enum_err = validar_text_enum(campo.column, v)
        else:
            enum_err = None
        if enum_err:
            errores.append(f"{campo.label}: {enum_err}")
            continue
        if v is not None and v != "[]":
            por_tabla[campo.table][campo.column] = v

    if not por_tabla["product"].get("name"):
        errores.append("El nombre del producto es obligatorio")
    if errores:
        return {"ok": False, "code": None, "ids": None, "errores": errores}

    pool = await db.get_pool()
    async with pool.acquire() as conn:
        for _ in range(5):  # retry on a code collision (concurrent inserts)
            try:
                async with conn.transaction():
                    code = await _next_code(conn)
                    pid = await _insert(conn, "catalog_product", {"code": code, **por_tabla["product"]})
                    sid: int | None = None
                    aid: int | None = None
                    if por_tabla["series"] or por_tabla["admin"]:
                        sname = por_tabla["series"].pop("series", None) or "-"
                        sid = await _insert(
                            conn, "catalog_product_series",
                            {"product_code": code, "series": sname, **por_tabla["series"]},
                        )
                        if por_tabla["admin"]:
                            admin_name = por_tabla["admin"].pop("administrator", None) or "-"
                            aid = await _insert(
                                conn, "catalog_product_series_admin",
                                {"product_code": code, "series": sname,
                                 "administrator": admin_name, **por_tabla["admin"]},
                            )
                return {
                    "ok": True, "code": code, "errores": [],
                    "ids": {"product": pid, "series": sid, "admin": aid},
                }
            except asyncpg.UniqueViolationError:
                continue
    return {"ok": False, "code": None, "ids": None,
            "errores": ["no se pudo asignar un código único, reintentá"]}
