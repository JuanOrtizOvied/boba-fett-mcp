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
from typing import Any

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
    Campo("name", "Producto", "product", "name", "text"),
    Campo("ticker_isin", "Ticker / ISIN", "product", "ticker_isin", "text"),
    Campo("manager", "Administrador", "product", "manager", "text"),
    Campo("currency", "Moneda", "product", "currency", "text"),
    Campo("investment_horizon", "Horizonte", "product", "investment_horizon", "text"),
    Campo("asset_class", "Activo", "product", "asset_class", "alloc"),
    Campo("geographic_focus", "Geografía", "product", "geographic_focus", "alloc"),
    Campo("underlying", "Subyacente", "product", "underlying", "alloc"),
]
_SERIE = [
    Campo("series", "Serie", "series", "series", "text"),
    Campo("management_fee_ter", "Comisión (TER)", "series", "management_fee_ter", "pct"),
    Campo("return_min", "Rendimiento mín.", "series", "return_min", "pct"),
    Campo("return_max", "Rendimiento máx.", "series", "return_max", "pct"),
    Campo("flows_min", "Flujos mín.", "series", "flows_min", "num"),
    Campo("flows_max", "Flujos máx.", "series", "flows_max", "num"),
]
_ADMIN = [
    Campo("administrator", "Custodio", "admin", "administrator", "text"),
    Campo("custody_fee", "Comisión custodia", "admin", "custody_fee", "pct"),
    Campo("buy_commission", "Comisión compra", "admin", "buy_commission", "pct"),
    Campo("sell_commission", "Comisión venta", "admin", "sell_commission", "pct"),
    Campo("billing_currency", "Moneda facturación", "admin", "billing_currency", "text"),
    Campo("minimum_usd", "Mínimo (USD)", "admin", "minimum_usd", "num"),
    Campo("min_commission_usd", "Comisión mínima (USD)", "admin", "min_commission_usd", "num"),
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
    if kind == "alloc":
        return format_alloc(raw)
    return ""


def campos_de_card(prod_row: Any, serie_row: Any, admin_row: Any) -> list[dict]:
    """Editable descriptors for one card: {key,label,kind,table,value}."""
    out: list[dict] = []
    fuentes = {"product": prod_row, "series": serie_row, "admin": admin_row}
    for tabla, lista in CAMPOS_POR_TABLA.items():
        row = fuentes.get(tabla)
        if row is None:
            continue
        for c in lista:
            out.append(
                {
                    "key": c.key,
                    "label": c.label,
                    "kind": c.kind,
                    "table": c.table,
                    "value": display(c.kind, row[c.column]),
                }
            )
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
            por_tabla[campo.table][campo.column] = coerce(campo.kind, value)
        except CoercionError as exc:
            errores.append(f"{campo.label}: {exc}")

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
