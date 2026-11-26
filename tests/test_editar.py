"""Runnable checks for the editable-cards feature (no pytest needed).

    uv run python tests/test_editar.py

Covers:
  - coercion round-trips (text / pct / num / alloc) and the column whitelist;
  - actualizar_producto rejects unknown fields without writing;
  - in-memory fastmcp.Client registers actualizar_producto;
  - LIVE round-trip against the real DB: edit a real row through the tool, read it
    back, then REVERT every change (no permanent test mutation).
"""

from __future__ import annotations

import asyncio
import json
import sys

from fastmcp import Client

from boba_fett_mcp import editar, ficha
from boba_fett_mcp.database import close_pool, get_pool
from boba_fett_mcp.server import mcp

_failures: list[str] = []


def check(cond: bool, label: str) -> None:
    print(f"  {'PASS' if cond else 'FAIL'}  {label}")
    if not cond:
        _failures.append(label)


def test_coercion() -> None:
    print("coercion:")
    check(editar.coerce("text", "  hola ") == "hola", "text strip")
    check(editar.coerce("text", "") is None, "text vacío -> None")
    check(abs(editar.coerce("pct", "2.01%") - 0.0201) < 1e-9, "pct '2.01%' -> 0.0201")
    check(abs(editar.coerce("pct", "10") - 0.10) < 1e-9, "pct '10' -> 0.10")
    check(editar.coerce("num", "1,250,000") == 1250000.0, "num con comas")
    allocs = json.loads(editar.coerce("alloc", "Renta Fija | 60\nCash | 40"))
    check(
        len(allocs) == 2 and allocs[0]["name"] == "Renta Fija"
        and allocs[0]["percentage"] == 60 and allocs[0]["slugs"] == ["renta-fija"],
        "alloc parsea name|pct + slug",
    )
    check(editar.format_alloc(editar.coerce("alloc", "Cash | 100")) == "Cash | 100",
          "alloc round-trip")
    try:
        editar.coerce("pct", "abc")
        check(False, "pct inválido lanza")
    except editar.CoercionError:
        check(True, "pct inválido lanza CoercionError")


def test_whitelist() -> None:
    print("whitelist:")
    check("code" not in editar.FIELDS, "code NO es editable")
    check("name" in editar.FIELDS and "management_fee_ter" in editar.FIELDS,
          "campos esperados presentes")


def test_geo_focus_enum() -> None:
    print("geographic_focus (whitelist cerrada):")
    valido = editar.coerce("alloc", "Perú | 100")
    check(editar.validar_alloc_enum("geographic_focus", valido) is None, "Perú válido")
    invalido = editar.coerce("alloc", "Chile | 100")
    check(editar.validar_alloc_enum("geographic_focus", invalido) is not None, "Chile inválido")
    multi = editar.coerce("alloc", "EEUU | 60\nMarte | 40")
    err = editar.validar_alloc_enum("geographic_focus", multi)
    check(err is not None and "Marte" in err, "reporta el valor fuera de lista (Marte)")
    # Columnas sin whitelist siempre pasan.
    libre = editar.coerce("alloc", "Cualquier cosa | 100")
    check(editar.validar_alloc_enum("asset_class", libre) is None, "asset_class sin whitelist pasa")
    check(editar.validar_alloc_enum("underlying", libre) is None, "underlying sin whitelist pasa")
    # Las descriptors marcan estricto en geographic_focus (UI -> <select>).
    campos = {c["key"]: c for c in editar.campos_prefill({})}
    check(campos["geographic_focus"]["estricto"] is True, "geographic_focus estricto=True")
    check(campos["asset_class"]["estricto"] is False, "asset_class estricto=False")
    # En productos financieros underlying es LIBRE (muchos subyacentes), no cerrado.
    check(campos["underlying"]["estricto"] is False, "underlying financiero estricto=False")
    check(editar.validar_alloc_enum("underlying", libre) is None, "underlying financiero libre pasa")


async def test_rechazo_geo() -> None:
    print("actualizar_producto OBLIGA la whitelist de geographic_focus:")
    out = await editar.actualizar_producto(1, None, None, {"geographic_focus": "Chile | 100"})
    check(out["ok"] is False and out["aplicados"] == 0, "ok=false, nada aplicado")
    check(any("geographic_focus" in e.lower() or "Geografía" in e for e in out["errores"]),
          "reporta el campo geográfico inválido")


async def test_rechazo() -> None:
    print("actualizar_producto rechaza campos no permitidos (sin escribir):")
    out = await editar.actualizar_producto(1, None, None, {"code": "HACK", "foo": "bar"})
    check(out["ok"] is False and out["aplicados"] == 0, "ok=false, nada aplicado")
    check(any("code" in e for e in out["errores"]), "reporta 'code' no editable")


async def test_client() -> None:
    print("fastmcp.Client (en memoria):")
    async with Client(mcp) as c:
        names = {t.name for t in await c.list_tools()}
        check("actualizar_producto" in names, "actualizar_producto registrada")


async def test_live_roundtrip() -> None:
    print("round-trip real contra la BD (con revert):")
    pool = await get_pool()
    async with pool.acquire() as conn:
        base = await conn.fetchrow(
            """
            SELECT a.id AS admin_id, a.custody_fee,
                   s.id AS series_id, s.return_min,
                   p.id AS product_id, p.name
            FROM catalog_product_series_admin a
            JOIN catalog_product_series s
              ON s.product_code = a.product_code AND s.series = a.series
            JOIN catalog_product p ON p.code = a.product_code
            WHERE a.is_deleted = false AND s.is_deleted = false AND p.is_deleted = false
            LIMIT 1
            """
        )
    if base is None:
        check(False, "no hay fila product+series+admin para probar")
        return

    pid, sid, aid = base["product_id"], base["series_id"], base["admin_id"]
    orig_name, orig_rmin, orig_cust = base["name"], base["return_min"], base["custody_fee"]
    try:
        out = await editar.actualizar_producto(
            pid, sid, aid,
            {"name": f"{orig_name} [TEST]", "return_min": "7.77", "custody_fee": "1.23"},
        )
        check(out["ok"] and out["aplicados"] == 3, f"3 campos escritos ({out})")

        card = await ficha.refrescar_card(pid, sid, aid, 1000.0)
        check(card is not None and card["ids"]["product"] == pid, "refrescar_card devuelve la card")

        pool2 = await get_pool()
        async with pool2.acquire() as conn:
            chk = await conn.fetchrow(
                "SELECT p.name, s.return_min, a.custody_fee "
                "FROM catalog_product p "
                "JOIN catalog_product_series s ON s.id = $2 "
                "JOIN catalog_product_series_admin a ON a.id = $3 "
                "WHERE p.id = $1",
                pid, sid, aid,
            )
        check(chk["name"].endswith("[TEST]"), "name actualizado en BD")
        check(abs(float(chk["return_min"]) - 0.0777) < 1e-9, "return_min 7.77% -> 0.0777")
        check(abs(float(chk["custody_fee"]) - 0.0123) < 1e-9, "custody_fee 1.23% -> 0.0123")
    finally:
        # REVERT — restore the original values no matter what.
        pool3 = await get_pool()
        async with pool3.acquire() as conn:
            await conn.execute("UPDATE catalog_product SET name = $2 WHERE id = $1", pid, orig_name)
            await conn.execute("UPDATE catalog_product_series SET return_min = $2 WHERE id = $1", sid, orig_rmin)
            await conn.execute("UPDATE catalog_product_series_admin SET custody_fee = $2 WHERE id = $1", aid, orig_cust)
            back = await conn.fetchrow("SELECT name FROM catalog_product WHERE id = $1", pid)
        check(back["name"] == orig_name, "revert OK (name restaurado)")


async def test_live_crear() -> None:
    print("crear_producto real contra la BD (con cleanup):")
    out = await editar.crear_producto(
        {
            "name": "TEST Nuevo Producto Web",
            "manager": "Vanguard",
            "currency": "dólares",
            "management_fee_ter": "0.03",
            "return_min": "12",
            "administrator": "Interactive Brokers",
        },
        valor_usd=3850.0,
    )
    check(out["ok"] and out["code"].startswith("BD-"), f"creado con código ({out})")
    if not out["ok"]:
        return
    ids = out["ids"]
    card = await ficha.refrescar_card(ids["product"], ids["series"], ids["admin"], 3850.0)
    ok_card = card and card["origen"] == "bd" and card["rendimiento"] == "12.00%" and card["comision"] == "0.03%"
    check(bool(ok_card), "card de BD con rendimiento/comisión del INSERT")
    # name obligatorio
    sin_nombre = await editar.crear_producto({"manager": "X"})
    check(sin_nombre["ok"] is False, "sin name -> no crea")
    # CLEANUP: hard-delete the created rows (test fixture, not real data).
    pool = await get_pool()
    async with pool.acquire() as conn:
        if ids["admin"]:
            await conn.execute("DELETE FROM catalog_product_series_admin WHERE id = $1", ids["admin"])
        if ids["series"]:
            await conn.execute("DELETE FROM catalog_product_series WHERE id = $1", ids["series"])
        await conn.execute("DELETE FROM catalog_product WHERE id = $1", ids["product"])
        gone = await conn.fetchrow("SELECT 1 FROM catalog_product WHERE id = $1", ids["product"])
    check(gone is None, "cleanup OK (producto de prueba borrado)")


async def main() -> None:
    test_coercion()
    test_whitelist()
    test_geo_focus_enum()
    await test_rechazo()
    await test_rechazo_geo()
    await test_client()
    await test_live_roundtrip()
    await test_live_crear()
    await close_pool()
    print()
    if _failures:
        print(f"{len(_failures)} FALLO(S):")
        for f in _failures:
            print("  -", f)
        sys.exit(1)
    print("TODOS LOS CHECKS PASARON")


if __name__ == "__main__":
    asyncio.run(main())
