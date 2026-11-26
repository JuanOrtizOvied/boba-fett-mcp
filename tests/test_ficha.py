"""Runnable checks for the ficha feature (no pytest needed).

    uv run python tests/test_ficha.py

Covers:
  - separar() on the four real ficha strings;
  - in-memory fastmcp.Client: mostrar_fichas carries _meta.ui.resourceUri,
    resources/read returns the HTML with the mcp-app mime, and mostrar_fichas
    returns structured_content (web-only path, so no DB is required).
"""

from __future__ import annotations

import asyncio
import sys

from fastmcp import Client

from boba_fett_mcp.ficha import ProductoWeb, separar
from boba_fett_mcp.server import UI_URI, mcp

_failures: list[str] = []


def check(cond: bool, label: str) -> None:
    print(f"  {'PASS' if cond else 'FAIL'}  {label}")
    if not cond:
        _failures.append(label)


def test_separar() -> None:
    print("separar():")
    casos = {
        "Sabbi – Fondo Edifica Core VI (A)": ("Sabbi", "Fondo Edifica Core VI", "A"),
        "(Falta dato) – iShares Core S&P 500 ETF": (None, "iShares Core S&P 500 ETF", None),
        "BBVA Sociedad Titulizadora – Bonos BEST Vigésimo Tercera Emisión (CLN23LIA)": (
            "BBVA Sociedad Titulizadora",
            "Bonos BEST Vigésimo Tercera Emisión (CLN23LIA)",
            None,  # 8-char code is NOT a class; stays in the product name
        ),
        "Credicorp Capital – CC Conservador Mediano Plazo Soles FMVI": (
            "Credicorp Capital",
            "CC Conservador Mediano Plazo Soles FMVI",
            None,
        ),
    }
    for entrada, esperado in casos.items():
        got = separar(entrada)
        check(got == esperado, f"{entrada!r} -> {got}")


def _meta_resource_uri(tool) -> str | None:
    meta = getattr(tool, "meta", None) or {}
    ui = meta.get("ui") if isinstance(meta, dict) else None
    return ui.get("resourceUri") if isinstance(ui, dict) else None


async def test_client() -> None:
    print("fastmcp.Client (en memoria):")
    async with Client(mcp) as c:
        tools = {t.name: t for t in await c.list_tools()}
        check("mostrar_fichas" in tools, "mostrar_fichas registrada")
        check("buscar_productos_ficha" in tools, "buscar_productos_ficha registrada")
        check(
            _meta_resource_uri(tools["mostrar_fichas"]) == UI_URI,
            "mostrar_fichas._meta.ui.resourceUri == " + UI_URI,
        )

        res = await c.read_resource(UI_URI)
        content = res[0]
        mime = getattr(content, "mimeType", "") or ""
        html = getattr(content, "text", "") or ""
        check("text/html" in mime, f"mime text/html ({mime})")
        check("mcp-app" in mime, f"mime profile mcp-app ({mime})")
        check("<html" in html.lower(), "el recurso devuelve HTML")

        out = await c.call_tool(
            "mostrar_fichas",
            {
                "productos_web": [
                    ProductoWeb(
                        nombre_completo="(Falta dato) – iShares Core S&P 500 ETF",
                        producto="iShares Core S&P 500 ETF",
                        administrador="BlackRock",
                        moneda="Dólares",
                        rendimiento="~10% anual",
                        clase_activo="Renta Variable | 100",
                        foco_geografico="EEUU | 100",
                        subyacente="US Large Cap | 100",
                        valor_usd=12000.0,
                        fuentes=["https://www.ishares.com"],
                        confianza={
                            "producto": 95, "administrador": 90,
                            "moneda": 80, "rendimiento": 60,
                            "clase_activo": 70, "foco_geografico": 85, "subyacente": 55,
                        },
                    ).model_dump()
                ]
            },
        )
        sc = out.structured_content
        check(isinstance(sc, dict) and "cards" in sc, "structured_content tiene cards")
        check(sc.get("total_usd") == 12000.0, "total_usd calculado")
        card0 = sc["cards"][0]
        check(card0["origen"] == "web", "card de origen web")
        # La confianza semántica viaja en la card (vista de lectura).
        check(card0.get("confianza", {}).get("producto") == 95, "card.confianza.producto 95")
        # Y se proyecta a las columnas editables (vista de edición).
        campos = {c["key"]: c for c in card0["campos"]}
        check(campos["name"].get("confianza") == 95, "campo name confianza 95 (producto)")
        check(campos["manager"].get("confianza") == 90, "campo manager confianza 90 (administrador)")
        check(campos["currency"].get("confianza") == 80, "campo currency confianza 80 (moneda)")
        # 'rendimiento' aplica a ambos extremos del rango.
        check(campos["return_min"].get("confianza") == 60, "campo return_min confianza 60")
        check(campos["return_max"].get("confianza") == 60, "campo return_max confianza 60")
        # Clasificación web: valor prefilled + confianza en asset_class/geo/underlying.
        check(campos["asset_class"]["value"] == "Renta Variable | 100", "asset_class prefilled")
        check(campos["asset_class"].get("confianza") == 70, "asset_class confianza 70 (clase_activo)")
        check(campos["geographic_focus"].get("confianza") == 85, "geographic_focus confianza 85")
        check(campos["underlying"].get("confianza") == 55, "underlying confianza 55 (subyacente)")
        # Campos sin confianza declarada no la inventan.
        check("confianza" not in campos["ticker_isin"], "campo sin dato web no trae confianza")


async def main() -> None:
    test_separar()
    await test_client()
    print()
    if _failures:
        print(f"{len(_failures)} FALLO(S):")
        for f in _failures:
            print("  -", f)
        sys.exit(1)
    print("TODOS LOS CHECKS PASARON")


if __name__ == "__main__":
    asyncio.run(main())
