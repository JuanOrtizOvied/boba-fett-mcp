"""Quick local check for the buscar_producto tool.

Usage:
    uv run python scripts/try_buscar.py "oportunidd sabi clase a"
    uv run python scripts/try_buscar.py "fondo bbva en soles" 5

Reads DATABASE_URL and ANTHROPIC_API_KEY from the environment / .env.
Each run makes one real (paid) Anthropic API call.
"""

import asyncio
import sys

from boba_fett_mcp import llm_search
from boba_fett_mcp.database import close_pool


async def main() -> None:
    texto = sys.argv[1] if len(sys.argv) > 1 else "oportunidd sabi clase a"
    top_k = int(sys.argv[2]) if len(sys.argv) > 2 else 3

    result = await llm_search.buscar_producto(texto, top_k)
    print(f"\nTexto: {texto!r}  (top_k={top_k})")
    print(f"Mensaje: {result.mensaje}\n")
    for m in result.resultados:
        d = m.detalle
        print(f"  [{m.score:.2f}] id={m.producto_id} {d.code} — {d.name}")
        print(
            f"        administradora: {d.manager}  moneda: {d.currency}  "
            f"horizonte: {d.investment_horizon}  isin: {d.ticker_isin}"
        )
        if d.asset_class:
            print(f"        activo: {', '.join(a.name for a in d.asset_class)}")
        for s in d.series:
            print(
                f"        serie {s.series}: TER={s.management_fee_ter} "
                f"retorno=[{s.return_min}, {s.return_max}]"
            )
        for a in d.admin_series:
            print(
                f"        admin {a.series} / {a.administrator}: "
                f"custodia={a.custody_fee} compra={a.buy_commission} "
                f"venta={a.sell_commission}"
            )
        print(f"        razón: {m.razon}")
    await close_pool()


if __name__ == "__main__":
    asyncio.run(main())
