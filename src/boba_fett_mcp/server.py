"""FastMCP server exposing the product catalog as tools (the MCP port)."""

from __future__ import annotations

from typing import Annotated

from fastmcp import FastMCP
from pydantic import Field

from boba_fett_mcp import llm_search, repository
from boba_fett_mcp.config import (
    get_allowed_hosts,
    get_host_origin_protection,
    get_http_host,
    get_http_path,
    get_http_port,
    get_transport,
)
from boba_fett_mcp.models import BuscarResultado, ProductDetail, ProductSummary

mcp = FastMCP(
    name="boba-fett-mcp",
    instructions=(
        "Search and inspect the boba-fett-backend catalog of investment products. "
        "Use find_products to search; use get_product for full detail including "
        "series fees, returns, custody and commissions."
    ),
)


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
