"""FastMCP server exposing the product catalog as tools (the MCP port)."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated, Any

from fastmcp import FastMCP
from fastmcp.apps import AppConfig, ResourceCSP
from fastmcp.tools import ToolResult
from pydantic import Field

from boba_fett_mcp import editar, ficha, llm_search, repository
from boba_fett_mcp.config import (
    get_allowed_hosts,
    get_host_origin_protection,
    get_http_host,
    get_http_path,
    get_http_port,
    get_transport,
)
from boba_fett_mcp.ficha import ItemBD, ItemFicha, ProductoWeb
from boba_fett_mcp.models import BuscarResultado, ProductDetail, ProductSummary

UI_URI = "ui://fichas/cards.html"
UI_HTML = (Path(__file__).parent / "cards.html").read_text(encoding="utf-8")

_INSTRUCCIONES = """\
Catálogo de productos de inversión organizados por ADMINISTRADOR -> PRODUCTO -> SERIE.

Herramientas de búsqueda general:
- find_products: búsqueda por texto libre (nombre/administradora/código), con filtros.
- get_product(code): detalle completo de un producto (series y comisiones).
- buscar_producto: búsqueda asistida por LLM sobre todo el catálogo.

REGLA PRINCIPAL (OBLIGATORIA): cada vez que el usuario suba un Excel/archivo con una
tabla cuyo encabezado incluya "Códigos" y "Cuenta bancaria y nombre exacto de la
inversión", DEBES ejecutar el flujo de ficha completo y SIEMPRE terminar llamando a
`mostrar_fichas`. El entregable para el usuario son las CARDS: un resumen de texto o una
tabla en el chat NO reemplaza a `mostrar_fichas`. No pidas confirmación para mostrarlas.

FLUJO PARA UNA FICHA PATRIMONIAL (Excel que sube el usuario) — en este orden:
1. Lee el archivo con tu herramienta de código. Ubica la tabla de inversiones cuyo
   encabezado empieza con "Códigos" y "Cuenta bancaria y nombre exacto de la inversión".
   Cada fila hasta "Total" es un producto; el nombre viene como "Administrador – Producto"
   (guion largo) y a veces "(Falta dato) – Producto" o con la clase al final, ej. "(A)".
   IGNORA inmuebles y deudas.
2. Llama a `buscar_productos_ficha` UNA sola vez con TODAS las filas.
3. Para cada resultado con requiere_web=true, usa TU búsqueda web (este servidor NO busca
   en la web) para obtener administrador, tipo, moneda, serie/clase, comisión, rendimiento y
   una descripción breve. CITA las fuentes en `fuentes`.
4. PASO FINAL OBLIGATORIO: llama a `mostrar_fichas` UNA sola vez con los productos de BD
   encontrados (por código) y los completados por web. Hazlo SIEMPRE, aunque falten datos o
   aunque algunos no se hayan encontrado: muestra lo que haya. Recién después da un resumen
   de 2-3 líneas. NUNCA entregues la ficha como tabla/texto en lugar de llamar a `mostrar_fichas`.

En la UI el usuario puede EDITAR cualquier campo de una card (salvo el código) y guardarlo;
la card llama sola a `actualizar_producto`. Si el usuario toca "Buscar en web" en una card,
te llegará un mensaje pidiendo datos actualizados de ese producto: búscalo en la web, cita
fuentes y vuelve a llamar `mostrar_fichas` con el dato corregido.
"""

mcp = FastMCP(name="boba-fett-mcp", instructions=_INSTRUCCIONES)


@mcp.tool
async def find_products(
    query: Annotated[
        str | None,
        Field(
            description=(
                "Free text matched by fuzzy similarity against product name, "
                "manager or code (accent-, order- and typo-tolerant). You can "
                "paste a full label; the closest products rank first."
            )
        ),
    ] = None,
    manager: Annotated[
        str | None, Field(description="Filter by fund manager, e.g. 'BBVA'.")
    ] = None,
    currency: Annotated[
        str | None, Field(description="Filter by currency: 'dólares' or 'soles'.")
    ] = None,
    asset_class: Annotated[
        str | None,
        Field(description="Filter by asset class name/slug, e.g. 'Cash y Otros'."),
    ] = None,
    investment_horizon: Annotated[
        str | None,
        Field(description="Filter by horizon, e.g. 'Corto plazo', 'Largo plazo'."),
    ] = None,
    limit: Annotated[
        int, Field(description="Max results (1-100).", ge=1, le=100)
    ] = 20,
    min_similarity: Annotated[
        float,
        Field(
            description="Fuzzy match threshold for `query` (0-1). Lower = more "
            "permissive. Default 0.4.",
            ge=0.0,
            le=1.0,
        ),
    ] = 0.4,
) -> list[ProductSummary]:
    """Search investment products in the catalog. All filters are optional."""
    return await repository.find_products(
        query=query,
        manager=manager,
        currency=currency,
        asset_class=asset_class,
        investment_horizon=investment_horizon,
        limit=limit,
        min_similarity=min_similarity,
    )


@mcp.tool
async def get_product(
    code: Annotated[str, Field(description="Product code, e.g. 'BD-00314'.")],
) -> ProductDetail | None:
    """Get full detail for one product: series fees/returns and admin commissions."""
    return await repository.get_product(code)


@mcp.tool
async def buscar_producto(
    texto: Annotated[
        str,
        Field(
            description=(
                "Texto libre a buscar. Puede tener errores de escritura, "
                "sinónimos, abreviaturas, o referirse a una serie o a un "
                "administrador en vez del nombre del producto."
            )
        ),
    ],
    top_k: Annotated[
        int, Field(description="Máximo de productos a devolver (1-10).", ge=1, le=10)
    ] = 3,
) -> BuscarResultado:
    """Busca productos con razonamiento de un LLM sobre el catálogo completo.

    Devuelve coincidencias validadas (ids verificados contra el catálogo, sin
    productos inventados) con score y razón. Si ninguno es apropiado, devuelve
    una lista vacía con un mensaje claro.
    """
    return await llm_search.buscar_producto(texto, top_k)


@mcp.tool(annotations={"readOnlyHint": True})
async def buscar_productos_ficha(items: list[ItemFicha]) -> dict:
    """Busca en la base TODOS los productos de una ficha patrimonial en una sola llamada.

    Por cada item: busca por código BD-xxxxx si viene; si no, separa
    "Administrador – Producto", quita la clase "(A)" y busca por similitud
    (pg_trgm), con más puntaje si coincide el administrador, y elige la serie
    según la moneda o la clase. Devuelve, por item, si se encontró (con datos de
    BD), los campos faltantes y requiere_web=true cuando Claude debe completarlo
    con búsqueda web. Llamar UNA sola vez con todas las filas.
    """
    return await ficha.buscar_productos_ficha(items)


@mcp.tool(
    app=AppConfig(resource_uri=UI_URI),
    annotations={"readOnlyHint": True},
)
async def mostrar_fichas(
    productos_bd: list[ItemBD] = [],
    productos_web: list[ProductoWeb] = [],
    titulo: str = "Productos de la ficha patrimonial",
) -> ToolResult:
    """Muestra al usuario las cards de todos los productos de la ficha (BD + web).

    Llamar UNA sola vez al final, con todos los productos. Devuelve un resumen
    corto para el chat y el structured_content que dibuja la UI de cards.
    """
    cards, total = await ficha.construir_cards(productos_bd, productos_web)
    de_bd = sum(c["origen"] == "bd" for c in cards)
    resumen = (
        f"{len(cards)} productos ({de_bd} de base de datos, {len(cards) - de_bd} de web), "
        f"total USD {total:,.0f}."
    )
    return ToolResult(
        content=resumen,
        structured_content={"titulo": titulo, "total_usd": total, "cards": cards},
    )


@mcp.tool
async def actualizar_producto(
    product_id: Annotated[int, Field(description="id de catalog_product de la card.")],
    cambios: Annotated[
        dict[str, Any],
        Field(
            description=(
                "Mapa campo->valor nuevo (forma de la UI). Claves permitidas: las "
                "de `campos` de la card (name, manager, currency, asset_class, "
                "management_fee_ter, return_min/max, administrator, custody_fee, etc.). "
                "El código NO es editable."
            )
        ),
    ],
    series_id: Annotated[
        int | None, Field(description="id de la serie, si se editan campos de serie.")
    ] = None,
    admin_id: Annotated[
        int | None, Field(description="id del custodio, si se editan campos de admin.")
    ] = None,
    valor_usd: Annotated[
        float | None, Field(description="Valor de la ficha, para redibujar la card.")
    ] = None,
) -> dict:
    """Guarda ediciones de una card en el catálogo (Postgres).

    Valida contra una whitelist de columnas, convierte por tipo (porcentaje, número,
    texto, allocation jsonb) y escribe con SQL parametrizado por id, con guard
    is_deleted=false. Devuelve {ok, aplicados, card, mensaje}; si algo no valida,
    ok=false y no escribe nada. La UI reemplaza la card con la devuelta.
    """
    res = await editar.actualizar_producto(product_id, series_id, admin_id, cambios)
    if not res["ok"]:
        return {
            "ok": False,
            "aplicados": 0,
            "card": None,
            "mensaje": "No se guardó: " + "; ".join(res["errores"]),
        }
    card = await ficha.refrescar_card(product_id, series_id, admin_id, valor_usd)
    return {
        "ok": True,
        "aplicados": res["aplicados"],
        "card": card,
        "mensaje": f"{res['aplicados']} campo(s) actualizado(s).",
    }


@mcp.tool
async def crear_producto(
    cambios: Annotated[
        dict[str, Any],
        Field(
            description=(
                "Mapa campo->valor para el producto NUEVO (forma de la UI). `name` es "
                "obligatorio. Se crea una serie si hay campos de serie y un custodio si "
                "hay campos de admin. El código se autogenera (BD-xxxxx)."
            )
        ),
    ],
    valor_usd: Annotated[
        float | None, Field(description="Valor de la ficha, para redibujar la card.")
    ] = None,
) -> dict:
    """Crea un producto NUEVO en el catálogo (INSERT) desde una card web.

    Genera el próximo código BD-xxxxx (autoincremental), inserta en catalog_product
    (+ serie + custodio si se completaron esos campos), todo con SQL parametrizado.
    Devuelve {ok, code, card, mensaje}; la UI reemplaza la card web por la de BD.
    """
    res = await editar.crear_producto(cambios, valor_usd)
    if not res["ok"]:
        return {"ok": False, "code": None, "card": None,
                "mensaje": "No se creó: " + "; ".join(res["errores"])}
    ids = res["ids"]
    card = await ficha.refrescar_card(ids["product"], ids["series"], ids["admin"], valor_usd)
    return {"ok": True, "code": res["code"], "card": card,
            "mensaje": f"Producto creado: {res['code']}."}


@mcp.resource(
    UI_URI,
    app=AppConfig(
        csp=ResourceCSP(resource_domains=["https://unpkg.com"]),
        prefers_border=False,
    ),
)
def cards_ui() -> str:
    """Recurso UI (MCP Apps) con el carrusel/grilla de cards."""
    return UI_HTML


def main() -> None:
    """Entrypoint.

    Local (Claude Desktop/Code): stdio, the default.
    Remote (claude.ai web connector): set MCP_TRANSPORT=http.
    """
    transport = get_transport()
    if transport == "stdio":
        mcp.run()
    else:
        mcp.run(
            transport=transport,  # "http" (streamable) — recommended for remote
            host=get_http_host(),
            port=get_http_port(),
            path=get_http_path(),
            host_origin_protection=get_host_origin_protection(),
            allowed_hosts=get_allowed_hosts(),
        )


if __name__ == "__main__":
    main()
