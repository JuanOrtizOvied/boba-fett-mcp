"""Ficha patrimonial matching: map Excel investment rows to catalog products.

Flow for the MCP connector (see server.py instructions):
  1. Claude reads the user's .xlsx and extracts each investment row.
  2. buscar_productos_ficha(items) matches every row against Postgres in ONE
     pooled connection: by BD-xxxxx code first, else fuzzy by name + manager
     (pg_trgm + unaccent). Rows it cannot resolve come back requiere_web=True.
  3. Claude fills those with its own web search and passes them as productos_web.
  4. mostrar_fichas(...) builds the cards payload for the MCP Apps UI.

All data returned for a matched product is read straight from the three catalog
tables; only web-sourced gaps come from Claude.
"""

from __future__ import annotations

import re
from typing import Any

from pydantic import BaseModel, Field

from boba_fett_mcp import database as db
from boba_fett_mcp import editar
from boba_fett_mcp.repository import _parse_allocations

# Fuzzy score below which a match is treated as "not found" (calibratable).
UMBRAL = 0.45


# --------------------------------------------------------------------- models


class ItemFicha(BaseModel):
    """One investment row as read from the ficha patrimonial."""

    codigo: str | None = Field(None, description="Código de la ficha, p.ej. BD-00003")
    nombre_completo: str = Field(
        description="Texto tal cual de la ficha: 'Administrador – Producto'"
    )
    moneda: str | None = Field(None, description="Soles / Dólares")
    valor_usd: float | None = None
    rendimiento: str | None = Field(None, description="Rendimiento declarado, tal cual")


class ProductoWeb(BaseModel):
    """A product Claude completed with its own web search (not in the DB)."""

    nombre_completo: str
    administrador: str | None = None
    producto: str
    serie: str | None = None
    tipo: str | None = None
    moneda: str | None = None
    rendimiento: str | None = None
    comision: str | None = None
    descripcion: str | None = None
    clase_activo: str | None = Field(
        None,
        description=(
            "Asset class / clase de activo hallada en la web, como líneas 'Nombre | pct' "
            "(ej. 'Renta Fija | 60\\nCash | 40') o solo nombres."
        ),
    )
    foco_geografico: str | None = Field(
        None,
        description=(
            "Geografía: USA SOLO estos valores: EEUU, Desarrollados ex-US, "
            "Emergentes ex-Perú, Latam ex-Perú, Perú (como 'Nombre | pct')."
        ),
    )
    subyacente: str | None = Field(
        None, description="Underlying / subyacente, como líneas 'Nombre | pct'."
    )
    # Campos de SERIE / ADMINISTRADOR también buscables en la web (secciones 2 y 3).
    monto_minimo_ingreso: str | None = Field(
        None, description="Monto mínimo de ingreso en USD, ej. '1000'."
    )
    permanencia_minima: str | None = Field(
        None, description="Permanencia mínima en meses, ej. '12'."
    )
    salida_antes_plazo: str | None = Field(
        None, description="Salida antes de plazo: 'permitida' o 'no permitida'."
    )
    penalidad: str | None = Field(
        None, description="Penalidad por salida anticipada, ej. '5%'."
    )
    tiene_seguro: str | None = Field(
        None, description="¿Tiene seguro? 'Sí' o 'No'."
    )
    fecha_vencimiento: str | None = Field(
        None, description="Fecha de vencimiento en formato AAAA-MM-DD."
    )
    costo_fijo_venta: str | None = Field(
        None, description="Costo fijo de venta en USD, ej. '50'."
    )
    valor_usd: float | None = None
    fuentes: list[str] = Field(default_factory=list)
    confianza: dict[str, int] = Field(
        default_factory=dict,
        description=(
            "Confianza 0-100 por campo según tu búsqueda web: qué tan seguro estás "
            "del valor. Claves: administrador, producto, serie, tipo, moneda, "
            "rendimiento, comision, descripcion, clase_activo, foco_geografico, "
            "subyacente, monto_minimo_ingreso, permanencia_minima, salida_antes_plazo, "
            "penalidad, tiene_seguro, fecha_vencimiento, costo_fijo_venta. "
            "Omite las que no buscaste."
        ),
    )


class ItemBD(BaseModel):
    """A product found in the DB, referenced for mostrar_fichas by its code."""

    code: str = Field(description="Código BD-xxxxx del producto encontrado en la base")
    serie: str | None = Field(None, description="Serie elegida, ej. 'Clase A' (opcional)")
    valor_usd: float | None = None
    nombre_ficha: str | None = Field(
        None,
        description=(
            "Nombre EXACTO como aparece en la ficha patrimonial (texto de la fila). "
            "Se usa para mostrar la diferencia con el nombre de la BD cuando la "
            "similitud es baja. Pásalo siempre que puedas."
        ),
    )
    similitud: float | None = Field(
        None,
        description=(
            "Porcentaje 0-100 de similitud con la BD. Usa el `score` de "
            "buscar_productos_ficha: round(score*100); 100 si coincidió por código."
        ),
    )
    complemento_web: ProductoWeb | None = Field(
        None, description="Datos web para rellenar campos faltantes de este producto"
    )


# --------------------------------------------------------------------- helpers

# Ficha currency words -> the values stored in catalog_product.currency.
_MONEDA_BD = {
    "soles": "soles", "sol": "soles", "s/": "soles", "s/.": "soles", "pen": "soles",
    "dólares": "dólares", "dolares": "dólares", "dólar": "dólares", "dolar": "dólares",
    "usd": "dólares", "us$": "dólares", "$": "dólares", "dollars": "dólares",
}

_SEP = re.compile(r"\s+[–—-]\s+")
_CLASE = re.compile(r"\(([A-Za-z0-9]{1,3})\)\s*$")


def moneda_bd(moneda: str | None) -> str | None:
    """Map a ficha currency word to the value stored in catalog_product.currency."""
    if not moneda:
        return None
    return _MONEDA_BD.get(moneda.strip().lower())


def separar(nombre_completo: str) -> tuple[str | None, str, str | None]:
    """'Sabbi – Fondo Edifica Core VI (A)' -> ('Sabbi', 'Fondo Edifica Core VI', 'A').

    Splits 'Administrador – Producto' on a long/medium/short dash, drops a
    '(Falta dato)' administrator, and lifts a trailing class like '(A)'. A longer
    parenthetical such as '(CLN23LIA)' stays inside the product name.
    """
    partes = _SEP.split((nombre_completo or "").strip(), maxsplit=1)
    if len(partes) == 2:
        admin: str | None = partes[0]
        prod = partes[1]
    else:
        admin, prod = None, partes[0]
    if admin and "falta dato" in admin.lower():
        admin = None
    serie: str | None = None
    m = _CLASE.search(prod)
    if m:
        serie, prod = m.group(1), prod[: m.start()].strip()
    return (admin.strip() if admin else None), prod.strip(), serie


def _pct(v: Any) -> str | None:
    return None if v is None else f"{float(v) * 100:.2f}%"


def _rango_rendimiento(rmin: Any, rmax: Any) -> str | None:
    a, b = _pct(rmin), _pct(rmax)
    if a and b and a != b:
        return f"{a} – {b}"
    return a or b


# Parseo de porcentajes desde el texto libre que trae Claude (web) a los campos
# numéricos del formulario. El valor que se deja es el PORCENTAJE (ej. "0.03"),
# que coerce('pct', ...) convierte luego a fracción (0.0003) al guardar.
_PCT_RANGO = re.compile(r"(-?\d+(?:[.,]\d+)?)\s*%?\s*[–—-]\s*(-?\d+(?:[.,]\d+)?)\s*%")
_PCT_UNO = re.compile(r"(-?\d+(?:[.,]\d+)?)\s*%")


def _pct_num(s: str) -> str:
    return f"{float(s.replace(',', '.')):g}"


def _rango_pct_texto(texto: str | None) -> tuple[str | None, str | None]:
    """'7.50% – 9.50%' -> ('7.5','9.5'); '~12.9% anual' -> ('12.9', None)."""
    if not texto:
        return (None, None)
    m = _PCT_RANGO.search(texto)
    if m:
        a, b = float(m.group(1).replace(",", ".")), float(m.group(2).replace(",", "."))
        lo, hi = (a, b) if a <= b else (b, a)
        return (f"{lo:g}", f"{hi:g}")
    m = _PCT_UNO.search(texto)
    return (_pct_num(m.group(1)), None) if m else (None, None)


def _pct_uno_texto(texto: str | None) -> str | None:
    """'TER 0.03%' -> '0.03' (primer porcentaje del texto)."""
    if not texto:
        return None
    m = _PCT_UNO.search(texto)
    return _pct_num(m.group(1)) if m else None


# Confianza semántica (web) -> columnas editables del formulario. La confianza de
# 'rendimiento' aplica a ambos extremos del rango y la de 'comision' al TER.
_CONF_A_COLUMNAS: dict[str, tuple[str, ...]] = {
    "producto": ("name",),
    "administrador": ("manager",),
    "moneda": ("currency",),
    "serie": ("series",),
    "rendimiento": ("return_min", "return_max"),
    "comision": ("management_fee_ter",),
    "clase_activo": ("asset_class",),
    "foco_geografico": ("geographic_focus",),
    "subyacente": ("underlying",),
    "monto_minimo_ingreso": ("entry_minimum_usd",),
    "permanencia_minima": ("min_permanence_months",),
    "salida_antes_plazo": ("early_exit",),
    "penalidad": ("penalty_pct",),
    "tiene_seguro": ("has_insurance",),
    "fecha_vencimiento": ("maturity_date",),
    "costo_fijo_venta": ("fixed_sale_cost_usd",),
}


def _confianza_por_columna(confianza: dict[str, int] | None) -> dict[str, int]:
    """Spread the LLM's semantic confidence onto the editable column keys."""
    out: dict[str, int] = {}
    for sem, cols in _CONF_A_COLUMNAS.items():
        v = (confianza or {}).get(sem)
        if v is None:
            continue
        for col in cols:
            out[col] = v
    return out


def _serie_display(series: str | None) -> str | None:
    """'-' is the placeholder for a single/default class; show it as no series."""
    s = (series or "").strip()
    return None if s in ("", "-") else s


def _limpiar_nombre(name: str, manager: str | None) -> str:
    """Drop a leading '<manager> - ' prefix so the producto reads cleanly."""
    if manager and name:
        low = name.lower()
        for dash in (" - ", " – ", " — "):
            pref = f"{manager}{dash}".lower()
            if low.startswith(pref):
                return name[len(pref):].strip()
    return name


def _tipo(asset_class: Any, horizon: str | None) -> str | None:
    activos = [a.name for a in _parse_allocations(asset_class) if a.name]
    if activos:
        return " / ".join(activos[:2])
    return horizon


def _descripcion(asset_class: Any, geo: Any, under: Any) -> str | None:
    activos = [a.name for a in _parse_allocations(asset_class) if a.name][:3]
    geos = [a.name for a in _parse_allocations(geo) if a.name][:3]
    subyac = [a.name for a in _parse_allocations(under) if a.name][:3]
    partes = []
    if activos:
        partes.append("Activo: " + ", ".join(activos))
    if geos:
        partes.append("Geografía: " + ", ".join(geos))
    if subyac:
        partes.append("Subyacente: " + ", ".join(subyac))
    return " · ".join(partes) or None


def _elegir_serie(
    series_rows: list, clase: str | None, moneda_db: str | None, admin_rows: list
):
    """Pick the series row by the ficha class (A/B…) or, failing that, by currency."""
    if not series_rows:
        return None
    if clase:
        objetivo = clase.strip().lower()
        for r in series_rows:
            s = r["series"].strip().lower()
            if s == f"clase {objetivo}" or s == objetivo or s.split()[-1:] == [objetivo]:
                return r
    if moneda_db:
        con_moneda = {a["series"] for a in admin_rows if a["billing_currency"] == moneda_db}
        for r in series_rows:
            if r["series"] in con_moneda:
                return r
    return series_rows[0]


# ------------------------------------------------------------------------ SQL

_SQL_BY_CODE = """
SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
       asset_class, geographic_focus, underlying
FROM catalog_product
WHERE code = $1 AND is_deleted = false
"""

# $1 producto (sin administrador/clase), $2 nombre completo, $3 administrador, $4 moneda BD.
_SQL_FUZZY = """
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
LIMIT 1
"""

_SQL_SERIES = """
SELECT id, series, management_fee_ter, return_min, return_max, flows_min, flows_max,
       entry_minimum_usd, min_permanence_months, early_exit, penalty_pct,
       has_insurance, maturity_date
FROM catalog_product_series
WHERE product_code = $1 AND is_deleted = false
ORDER BY series
"""

_SQL_ADMIN = """
SELECT id, series, administrator, custody_fee, buy_commission, sell_commission,
       billing_currency, minimum_usd, min_commission_usd, fixed_sale_cost_usd
FROM catalog_product_series_admin
WHERE product_code = $1 AND is_deleted = false
ORDER BY series, administrator
"""


def _card_desde_bd(prod, serie, arow, valor_usd, web: ProductoWeb | None,
                   similitud: float | None = None, nombre_ficha: str | None = None) -> dict:
    return {
        "origen": "bd",
        "codigo": prod["code"],
        "similitud": similitud,
        "nombre_ficha": nombre_ficha,
        "ids": {
            "product": prod["id"],
            "series": serie["id"] if serie else None,
            "admin": arow["id"] if arow else None,
        },
        "campos": editar.campos_de_card(prod, serie, arow),
        "administrador": prod["manager"],
        "producto": _limpiar_nombre(prod["name"], prod["manager"]),
        "serie": _serie_display(serie["series"]) if serie else None,
        "custodio": arow["administrator"] if arow else None,
        "tipo": _tipo(prod["asset_class"], prod["investment_horizon"]),
        "moneda": prod["currency"],
        "rendimiento": (_rango_rendimiento(serie["return_min"], serie["return_max"]) if serie else None)
        or (web.rendimiento if web else None),
        "comision": (_pct(serie["management_fee_ter"]) if serie else None)
        or (web.comision if web else None),
        "descripcion": _descripcion(prod["asset_class"], prod["geographic_focus"], prod["underlying"])
        or (web.descripcion if web else None),
        "valor_usd": valor_usd,
        "fuentes": web.fuentes if web else [],
    }


async def _buscar_uno(conn, item: ItemFicha) -> dict:
    admin, prod, clase = separar(item.nombre_completo)
    mdb = moneda_bd(item.moneda)

    row = None
    score: float | None = None
    if item.codigo:
        row = await conn.fetchrow(_SQL_BY_CODE, item.codigo.strip())
    if row is None:
        frow = await conn.fetchrow(_SQL_FUZZY, prod, item.nombre_completo, admin or "", mdb or "")
        if frow is not None and float(frow["score"]) >= UMBRAL:
            row, score = frow, float(frow["score"])

    base = {
        "entrada": item.model_dump(),
        "administrador_ficha": admin,
        "producto_ficha": prod,
        "serie_ficha": clase,
        "score": round(score, 3) if score is not None else ("por_codigo" if row else None),
    }
    if row is None:
        return {**base, "encontrado": False, "requiere_web": True}

    series_rows = await conn.fetch(_SQL_SERIES, row["code"])
    admin_rows = await conn.fetch(_SQL_ADMIN, row["code"])
    serie = _elegir_serie(series_rows, clase, mdb, admin_rows)
    arow = None
    if serie is not None:
        cands = [a for a in admin_rows if a["series"] == serie["series"]]
        arow = next((a for a in cands if a["billing_currency"] == mdb), cands[0] if cands else None)

    sim = 100 if score is None else round(score * 100)
    card = _card_desde_bd(row, serie, arow, item.valor_usd, None, similitud=sim)
    # A missing class ('-') is normal for single-class products; don't report it.
    faltan = [k for k in ("rendimiento", "comision") if card.get(k) is None]
    return {
        **base,
        "encontrado": True,
        "bd": card,
        "faltantes": faltan,
        # Web only when the core financials are both missing; descripcion is synthesized.
        "requiere_web": card["rendimiento"] is None and card["comision"] is None,
    }


# --------------------------------------------------------------------- public


async def buscar_productos_ficha(items: list[ItemFicha]) -> dict:
    """Match every ficha row against the catalog in one pooled connection."""
    if not items:
        return {"total": 0, "encontrados": 0, "requieren_web": [], "resultados": []}
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        resultados = [await _buscar_uno(conn, it) for it in items]
    return {
        "total": len(resultados),
        "encontrados": sum(r["encontrado"] for r in resultados),
        "requieren_web": [
            r["entrada"]["nombre_completo"] for r in resultados if r["requiere_web"]
        ],
        "resultados": resultados,
    }


async def _cargar_por_codes(codes: list[str]) -> dict[str, dict]:
    """Load product + series + admin for a set of codes in one connection."""
    codes = [c for c in {*codes} if c]
    if not codes:
        return {}
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        prod_rows = await conn.fetch(
            """
            SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
                   asset_class, geographic_focus, underlying
            FROM catalog_product
            WHERE code = ANY($1::text[]) AND is_deleted = false
            """,
            codes,
        )
        series_rows = await conn.fetch(
            """
            SELECT id, product_code, series, management_fee_ter, return_min, return_max,
                   flows_min, flows_max, entry_minimum_usd, min_permanence_months,
                   early_exit, penalty_pct, has_insurance, maturity_date
            FROM catalog_product_series
            WHERE product_code = ANY($1::text[]) AND is_deleted = false
            ORDER BY series
            """,
            codes,
        )
        admin_rows = await conn.fetch(
            """
            SELECT id, product_code, series, administrator, custody_fee, buy_commission,
                   sell_commission, billing_currency, minimum_usd, min_commission_usd,
                   fixed_sale_cost_usd
            FROM catalog_product_series_admin
            WHERE product_code = ANY($1::text[]) AND is_deleted = false
            ORDER BY series, administrator
            """,
            codes,
        )
    out: dict[str, dict] = {
        r["code"]: {"product": r, "series": [], "admin": []} for r in prod_rows
    }
    for s in series_rows:
        if s["product_code"] in out:
            out[s["product_code"]]["series"].append(s)
    for a in admin_rows:
        if a["product_code"] in out:
            out[a["product_code"]]["admin"].append(a)
    return out


async def construir_cards(
    productos_bd: list[ItemBD], productos_web: list[ProductoWeb]
) -> tuple[list[dict], float]:
    """Build the card list (BD + web) and the total USD for mostrar_fichas."""
    cargado = await _cargar_por_codes([p.code for p in productos_bd])
    cards: list[dict] = []
    for p in productos_bd:
        info = cargado.get(p.code)
        if not info:
            continue
        prod = info["product"]
        series_rows = info["series"]
        admin_rows = info["admin"]
        serie = None
        if p.serie:
            serie = next(
                (s for s in series_rows if s["series"].strip().lower() == p.serie.strip().lower()),
                None,
            )
        if serie is None:
            serie = series_rows[0] if series_rows else None
        arow = None
        if serie is not None:
            cands = [a for a in admin_rows if a["series"] == serie["series"]]
            arow = cands[0] if cands else None
        cards.append(
            _card_desde_bd(prod, serie, arow, p.valor_usd, p.complemento_web,
                           p.similitud, p.nombre_ficha)
        )

    for w in productos_web:
        prefill: dict[str, str] = {}
        if w.producto:
            prefill["name"] = w.producto
        if w.administrador:
            prefill["manager"] = w.administrador
        mdb = moneda_bd(w.moneda)
        if mdb:
            prefill["currency"] = mdb
        if w.serie:
            prefill["series"] = w.serie
        rmin, rmax = _rango_pct_texto(w.rendimiento)
        if rmin:
            prefill["return_min"] = rmin
        if rmax:
            prefill["return_max"] = rmax
        cfee = _pct_uno_texto(w.comision)
        if cfee:
            prefill["management_fee_ter"] = cfee
        if w.clase_activo:
            prefill["asset_class"] = w.clase_activo
        if w.foco_geografico:
            prefill["geographic_focus"] = w.foco_geografico
        if w.subyacente:
            prefill["underlying"] = w.subyacente
        # Campos nuevos de serie/admin buscados en la web.
        if w.monto_minimo_ingreso:
            prefill["entry_minimum_usd"] = w.monto_minimo_ingreso
        if w.permanencia_minima:
            prefill["min_permanence_months"] = w.permanencia_minima
        if w.salida_antes_plazo:
            prefill["early_exit"] = w.salida_antes_plazo
        pen = _pct_uno_texto(w.penalidad)
        if pen:
            prefill["penalty_pct"] = pen
        if w.tiene_seguro:
            prefill["has_insurance"] = w.tiene_seguro
        if w.fecha_vencimiento:
            prefill["maturity_date"] = w.fecha_vencimiento
        if w.costo_fijo_venta:
            prefill["fixed_sale_cost_usd"] = w.costo_fijo_venta
        campos = editar.campos_prefill(prefill)
        conf_col = _confianza_por_columna(w.confianza)
        for campo in campos:
            c = conf_col.get(campo["key"])
            if c is not None:
                campo["confianza"] = c
        cards.append(
            {
                "origen": "web",
                "codigo": None,
                "similitud": 0,
                "ids": {"product": None, "series": None, "admin": None},
                "campos": campos,
                "confianza": w.confianza or {},
                "administrador": w.administrador,
                "producto": w.producto,
                "serie": w.serie,
                "custodio": None,
                "tipo": w.tipo,
                "moneda": w.moneda,
                "rendimiento": w.rendimiento,
                "comision": w.comision,
                "descripcion": w.descripcion,
                "valor_usd": w.valor_usd,
                "fuentes": w.fuentes,
            }
        )

    total = sum((c.get("valor_usd") or 0) for c in cards)
    return cards, float(total)


_COLS_ALLOC = ("asset_class", "geographic_focus", "underlying")


async def opciones_alloc() -> dict[str, list[str]]:
    """Distinct names used across the catalog for each jsonb allocation column.

    Feeds the dropdowns of the Activo / Geografía / Subyacente fields in the UI.
    Column names come only from _COLS_ALLOC (fixed), never from user input.
    """
    pool = await db.get_pool()
    out: dict[str, list[str]] = {}
    async with pool.acquire() as conn:
        for col in _COLS_ALLOC:
            rows = await conn.fetch(
                f"SELECT DISTINCT e->>'name' AS name "
                f"FROM catalog_product p, LATERAL jsonb_array_elements(p.{col}) e "
                f"WHERE p.is_deleted = false AND e->>'name' IS NOT NULL AND e->>'name' <> '' "
                f"ORDER BY name"
            )
            out[col] = [r["name"] for r in rows]
    return out


async def refrescar_card(
    product_id: int,
    series_id: int | None,
    admin_id: int | None,
    valor_usd: float | None,
) -> dict | None:
    """Rebuild a single card from the live rows (used after an edit is saved)."""
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        prod = await conn.fetchrow(
            """
            SELECT id, code, name, ticker_isin, manager, currency, investment_horizon,
                   asset_class, geographic_focus, underlying
            FROM catalog_product WHERE id = $1 AND is_deleted = false
            """,
            product_id,
        )
        if prod is None:
            return None
        serie = None
        if series_id is not None:
            serie = await conn.fetchrow(
                """
                SELECT id, series, management_fee_ter, return_min, return_max,
                       flows_min, flows_max, entry_minimum_usd, min_permanence_months,
                       early_exit, penalty_pct, has_insurance, maturity_date
                FROM catalog_product_series WHERE id = $1 AND is_deleted = false
                """,
                series_id,
            )
        arow = None
        if admin_id is not None:
            arow = await conn.fetchrow(
                """
                SELECT id, series, administrator, custody_fee, buy_commission,
                       sell_commission, billing_currency, minimum_usd, min_commission_usd,
                       fixed_sale_cost_usd
                FROM catalog_product_series_admin WHERE id = $1 AND is_deleted = false
                """,
                admin_id,
            )
    return _card_desde_bd(prod, serie, arow, valor_usd, None, similitud=100)
