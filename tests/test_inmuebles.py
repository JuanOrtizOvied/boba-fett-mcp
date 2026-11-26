"""Runnable checks for the inmuebles (property_holding) feature (no pytest).

    uv run python tests/test_inmuebles.py

Covers:
  - _prefill_desde_item(): country-derived jsonb classification + pct display;
  - _coerce_cambios(): whitelist rejects unknown fields, pct/num coercion;
  - in-memory fastmcp.Client: actualizar_inmueble / crear_inmueble registered and
    mostrar_fichas accepts the `inmuebles` argument;
  - LIVE DB: match INM-00055 by code (similitud 100), a non-match -> new card,
    update round-trip on INM-00055 (reverted), and create + hard-delete cleanup.
"""

from __future__ import annotations

import asyncio
import sys

from fastmcp import Client

from boba_fett_mcp import database as db
from boba_fett_mcp import editar as editar_mod
from boba_fett_mcp import inmuebles as m
from boba_fett_mcp.inmuebles import ItemInmueble
from boba_fett_mcp.server import mcp

_failures: list[str] = []


def check(cond: bool, label: str) -> None:
    print(f"  {'PASS' if cond else 'FAIL'}  {label}")
    if not cond:
        _failures.append(label)


def test_prefill() -> None:
    print("_prefill_desde_item():")
    it = ItemInmueble(
        nombre="Casa X", cliente="Juan", pais="Perú", uso="Renta",
        ownership_pct=0.5, valor_usd=100000, alquiler_mensual_usd=500,
    )
    pre = m._prefill_desde_item(it)
    check(pre["name"] == "Casa X", "name")
    check(pre["client"] == "Juan", "client")
    check(pre["ownership_pct"] == "50", f"ownership_pct 0.5 -> '50' ({pre['ownership_pct']})")
    check(pre["asset_class"] == "Inmobiliario Directo | 100", "asset_class derivado")
    check(pre["geographic_focus"] == "Perú | 100", "geographic_focus = Perú (bucket)")
    check(pre["underlying"] == "Propiedades Directas Perú | 100", "underlying derivado")
    check(pre["currency"] == "dólares", "currency por defecto")

    # geographic_focus se mapea a la whitelist, no al país crudo.
    check(m.geo_focus_de_pais("Estados Unidos") == "EEUU", "Estados Unidos -> EEUU")
    check(m.geo_focus_de_pais("ee.uu.") == "EEUU", "ee.uu. -> EEUU")
    check(m.geo_focus_de_pais("Chile") == "Latam ex-Perú", "Chile -> Latam ex-Perú")
    check(m.geo_focus_de_pais("España") == "Desarrollados ex-US", "España -> Desarrollados ex-US")
    check(m.geo_focus_de_pais("China") == "Emergentes ex-Perú", "China -> Emergentes ex-Perú")
    check(m.geo_focus_de_pais("Narnia") is None, "país desconocido -> None")
    # Todos los buckets producidos están en la whitelist.
    check(
        all(g in m.GEO_FOCUS_PERMITIDOS for g in m._PAIS_A_GEO.values()),
        "todos los buckets del mapa están permitidos",
    )
    # País reconocido no-Perú: el prefill usa el bucket, el underlying el país crudo.
    us = m._prefill_desde_item(ItemInmueble(nombre="Loft NY", cliente="Juan", pais="Estados Unidos"))
    check(us["geographic_focus"] == "EEUU | 100", "prefill geographic_focus = EEUU | 100")
    # underlying binario: no-Perú -> Exterior.
    check(us["underlying"] == "Propiedades Directas Exterior | 100", "underlying no-Perú -> Exterior")
    # Perú -> underlying Perú.
    pe = m._prefill_desde_item(ItemInmueble(nombre="Depa Lima", cliente="Juan", pais="Perú"))
    check(pe["underlying"] == "Propiedades Directas Perú | 100", "underlying Perú -> Perú")
    # Gestor y administrador: binario Perú vs Exterior, mismo valor (texto exacto de BD).
    check(pe["manager"] == m._GESTOR_PERU and pe["administrator"] == m._GESTOR_PERU,
          "Perú -> gestor/administrador empresas Peru")
    check(us["manager"] == m._GESTOR_EXTERIOR and us["administrator"] == m._GESTOR_EXTERIOR,
          "no-Perú -> gestor/administrador fuera de peru")
    # País desconocido: geographic_focus vacío, pero underlying cuenta como Exterior.
    unk = m._prefill_desde_item(ItemInmueble(nombre="Casa Z", cliente="Juan", pais="Narnia"))
    check("geographic_focus" not in unk, "país desconocido -> sin geographic_focus en prefill")
    check(unk["underlying"] == "Propiedades Directas Exterior | 100", "país desconocido -> underlying Exterior")
    check(unk["asset_class"] == "Inmobiliario Directo | 100", "asset_class igual se setea")


def test_coerce() -> None:
    print("_coerce_cambios():")
    cols, err = m._coerce_cambios({"ownership_pct": "50", "estimated_value_usd": "100000", "code": "INM-1"})
    check("code" not in cols, "code NO editable (rechazado)")
    check(any("code" in e for e in err), "error menciona code")
    check(abs(cols["ownership_pct"] - 0.5) < 1e-9, f"pct 50 -> 0.5 ({cols['ownership_pct']})")
    check(cols["estimated_value_usd"] == 100000.0, "num 100000")
    cols2, err2 = m._coerce_cambios({"monthly_rent_usd": "no-num"})
    check(bool(err2), "num inválido produce error")

    # geographic_focus: el server OBLIGA la whitelist (no solo guía en la UI).
    ok_cols, ok_err = m._coerce_cambios({"geographic_focus": "Perú | 100"})
    check(not ok_err, "geographic_focus válido pasa")
    bad_cols, bad_err = m._coerce_cambios({"geographic_focus": "Chile | 100"})
    check(any("geographic_focus" in e for e in bad_err), "geographic_focus fuera de lista -> error")
    check("geographic_focus" not in bad_cols, "no escribe geographic_focus inválido")
    # asset_class NO es whitelist: texto libre pasa.
    _, ac_err = m._coerce_cambios({"asset_class": "Inmobiliario Directo | 100"})
    check(not ac_err, "asset_class libre pasa")

    # moneda y horizonte: listas cerradas (texto), con canonicalización.
    cur_cols, cur_err = m._coerce_cambios({"currency": "Dólares"})
    check(not cur_err and cur_cols["currency"] == "dólares", "currency 'Dólares' -> 'dólares'")
    _, cur_bad = m._coerce_cambios({"currency": "euros"})
    check(any("currency" in e for e in cur_bad), "currency fuera de lista -> error")
    h_cols, h_err = m._coerce_cambios({"investment_horizon": "corto plazo"})
    check(not h_err and h_cols["investment_horizon"] == "Corto plazo",
          "horizonte 'corto plazo' -> 'Corto plazo'")
    _, h_bad = m._coerce_cambios({"investment_horizon": "eterno"})
    check(any("investment_horizon" in e for e in h_bad), "horizonte fuera de lista -> error")
    check(campos_text := {c["key"]: c for c in m.campos_prefill_inmueble({})},
          "campos_prefill_inmueble no vacío")
    check(campos_text["currency"]["estricto"] is True and
          campos_text["currency"]["opciones"] == list(editar_mod.MONEDA_PERMITIDAS),
          "currency estricto + opciones = moneda")
    check(campos_text["investment_horizon"]["estricto"] is True and
          campos_text["investment_horizon"]["opciones"] == list(editar_mod.HORIZONTE_PERMITIDOS),
          "investment_horizon estricto + opciones = horizonte")

    # underlying en inmuebles TAMBIÉN es cerrado: Perú o Exterior.
    _, u_ok = m._coerce_cambios({"underlying": "Propiedades Directas Exterior | 100"})
    check(not u_ok, "underlying Exterior válido pasa")
    _, u_ok2 = m._coerce_cambios({"underlying": "Propiedades Directas Perú | 100"})
    check(not u_ok2, "underlying Perú válido pasa")
    u_cols, u_err = m._coerce_cambios({"underlying": "Propiedades Directas Lima | 100"})
    check(any("underlying" in e for e in u_err), "underlying fuera de lista -> error")
    check("underlying" not in u_cols, "no escribe underlying inválido")

    # Las descriptors marcan estricto + opciones (UI -> <select>).
    campos = {c["key"]: c for c in m.campos_prefill_inmueble({})}
    check(campos["geographic_focus"]["estricto"] is True, "geographic_focus estricto=True")
    check(campos["geographic_focus"]["opciones"] == list(m.GEO_FOCUS_PERMITIDOS),
          "geographic_focus opciones = whitelist")
    check(campos["underlying"]["estricto"] is True, "underlying estricto=True")
    check(campos["underlying"]["opciones"] == list(m.UNDERLYING_INMUEBLE_PERMITIDOS),
          "underlying opciones = Perú/Exterior")
    check(campos["asset_class"]["estricto"] is False, "asset_class estricto=False")
    check("opciones" not in campos["asset_class"], "asset_class sin opciones (libre)")


async def test_client() -> None:
    print("fastmcp.Client (en memoria):")
    async with Client(mcp) as c:
        tools = {t.name for t in await c.list_tools()}
        check("actualizar_inmueble" in tools, "actualizar_inmueble registrada")
        check("crear_inmueble" in tools, "crear_inmueble registrada")
        mf = next(t for t in await c.list_tools() if t.name == "mostrar_fichas")
        props = (getattr(mf, "input_schema", None) or mf.inputSchema or {}).get("properties", {})
        check("inmuebles" in props, "mostrar_fichas acepta `inmuebles`")


async def test_live() -> None:
    print("LIVE DB:")
    # match by code
    cards = await m.construir_cards_inmuebles([
        ItemInmueble(codigo="INM-00055", nombre="Departamento Calle Van der Gen", cliente="Pedro de Zavala")
    ])
    c = cards[0]
    check(c["origen"] == "inmueble", "origen inmueble")
    check(c["codigo"] == "INM-00055", "match por código INM-00055")
    check(c["similitud"] == 100, "similitud 100 por código")
    check(c["nombre_ficha"] == "Departamento Calle Van der Gen", "card lleva nombre_ficha")
    check(c["ids"]["holding"] is not None, "ids.holding presente")
    hid = c["ids"]["holding"]

    # non-match -> new
    nuevos = await m.construir_cards_inmuebles([
        ItemInmueble(codigo="No aplica", nombre="Zzqwx inexistente 9999", cliente="Pedro de Zavala")
    ])
    n = nuevos[0]
    check(n["ids"]["holding"] is None, "no-match -> holding None (nuevo)")
    check(n["similitud"] == 0, "nuevo similitud 0")
    check(any(k["key"] == "client" for k in n["campos"]), "campos prefill incluye client")

    # update round-trip (revert)
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        before = await conn.fetchval("SELECT monthly_rent_usd FROM property_holding WHERE id=$1", hid)
    res = await m.actualizar_inmueble(hid, {"monthly_rent_usd": "4321"})
    check(res["ok"] and res["aplicados"] == 1, "actualizar_inmueble ok")
    async with pool.acquire() as conn:
        after = await conn.fetchval("SELECT monthly_rent_usd FROM property_holding WHERE id=$1", hid)
        check(float(after) == 4321.0, f"escribió monthly_rent_usd ({after})")
        await conn.execute("UPDATE property_holding SET monthly_rent_usd=$2 WHERE id=$1", hid, before)
        reverted = await conn.fetchval("SELECT monthly_rent_usd FROM property_holding WHERE id=$1", hid)
    check((reverted is None and before is None) or float(reverted) == float(before), "revert OK")

    # create + hard-delete cleanup
    cr = await m.crear_inmueble({
        "name": "TEST inmueble borrar", "client": "QA Bot",
        "geographic_focus": "Perú | 100", "estimated_value_usd": "123456",
    })
    check(cr["ok"] and cr["code"].startswith("INM-"), f"crear_inmueble code ({cr.get('code')})")
    new_id = cr["ids"]["holding"] if cr["ok"] else None
    if new_id is not None:
        async with pool.acquire() as conn:
            got = await conn.fetchrow("SELECT code, name, client FROM property_holding WHERE id=$1", new_id)
            check(got["name"] == "TEST inmueble borrar" and got["client"] == "QA Bot", "fila creada correcta")
            await conn.execute("DELETE FROM property_holding WHERE id=$1", new_id)
            gone = await conn.fetchval("SELECT count(*) FROM property_holding WHERE id=$1", new_id)
            check(gone == 0, "cleanup: fila eliminada")

    # name/client required
    bad = await m.crear_inmueble({"name": "sin cliente"})
    check(not bad["ok"] and any("cliente" in e for e in bad["errores"]), "create exige client")
    await db.close_pool()


async def main() -> None:
    test_prefill()
    test_coerce()
    await test_client()
    await test_live()
    print()
    if _failures:
        print(f"{len(_failures)} FALLO(S):")
        for f in _failures:
            print("  -", f)
        sys.exit(1)
    print("TODOS LOS CHECKS PASARON")


if __name__ == "__main__":
    asyncio.run(main())
