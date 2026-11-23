"""Calibrate the fuzzy threshold against the real DB.

    uv run python scripts/calibrar_ficha.py

Runs buscar_productos_ficha with representative ficha rows and prints, per item,
whether it matched, its score, and the resolved product/series — so the UMBRAL
(0.45) can be tuned with real data.
"""

from __future__ import annotations

import asyncio

from boba_fett_mcp import ficha
from boba_fett_mcp.database import close_pool
from boba_fett_mcp.ficha import ItemFicha

ITEMS = [
    ItemFicha(codigo="BD-00237", nombre_completo="Core Capital – Sabbi Oportunidad (Clase A)", moneda="Dólares", valor_usd=25000),
    ItemFicha(nombre_completo="Sabbi – Sabbi Oportunidad (A)", moneda="Dólares", valor_usd=25000),
    ItemFicha(nombre_completo="Santander – Ahorro Dólares", moneda="Dólares", valor_usd=10000),
    ItemFicha(nombre_completo="BBVA – Cuenta Independencia", moneda="Dólares", valor_usd=8000),
    ItemFicha(nombre_completo="(Falta dato) – iShares Core S&P 500 ETF", moneda="Dólares", valor_usd=12000),
    ItemFicha(nombre_completo="Citibank – Plaso Fijo Dolares", moneda="Dólares", valor_usd=5000),  # typo a propósito
]


async def main() -> None:
    out = await ficha.buscar_productos_ficha(ITEMS)
    print(f"UMBRAL actual = {ficha.UMBRAL}")
    print(f"total={out['total']}  encontrados={out['encontrados']}  requieren_web={len(out['requieren_web'])}\n")
    for r in out["resultados"]:
        ent = r["entrada"]["nombre_completo"]
        print(f"• {ent}")
        print(f"    score={r['score']}  encontrado={r['encontrado']}  requiere_web={r['requiere_web']}")
        if r["encontrado"]:
            b = r["bd"]
            print(f"    -> {b['codigo']} | {b['administrador']} | {b['producto']} | serie={b['serie']}")
            print(f"       moneda={b['moneda']} rendimiento={b['rendimiento']} comision={b['comision']} custodio={b['custodio']}")
        else:
            print("    -> (no encontrado; Claude lo completa por web)")
        print()
    await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
