"""FastMCP server exposing the product catalog as tools (the MCP port)."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Annotated, Any

from fastmcp import FastMCP
from fastmcp.apps import AppConfig, ResourceCSP
from fastmcp.tools import ToolResult
from pydantic import Field

from boba_fett_mcp import editar, ficha, llm_search, repository
from boba_fett_mcp import inmuebles as inmuebles_mod
from boba_fett_mcp.config import (
    get_allowed_hosts,
    get_host_origin_protection,
    get_http_host,
    get_http_path,
    get_http_port,
    get_transport,
)
from boba_fett_mcp.ficha import ItemBD, ItemFicha, ProductoWeb
from boba_fett_mcp.inmuebles import ItemInmueble
from boba_fett_mcp.models import BuscarResultado, ProductDetail, ProductSummary

_UI_PATH = Path(__file__).parent / "cards.html"
# La URI del recurso UI se versiona con un hash del contenido de cards.html. El
# cliente MCP (claude.ai) cachea la App por su URI; si la URI no cambia, sigue
# mostrando el HTML viejo aunque el server sirva el nuevo. Con el hash, cada cambio
# de cards.html produce una URI nueva y el cliente vuelve a pedir el recurso. Se
# calcula al importar: reiniciar el server tras editar la UI basta para invalidar.
_UI_VER = hashlib.sha1(_UI_PATH.read_bytes()).hexdigest()[:8]
UI_URI = f"ui://fichas/cards.{_UI_VER}.html"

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
1. Lee el archivo con tu herramienta de código. Hay DOS tablas que debes procesar
   (IGNORA solo la tabla de "Deudas"):
   a) ACTIVOS FINANCIEROS: encabezado "Códigos" + "Cuenta bancaria y nombre exacto de la
      inversión". Cada fila hasta "Total" es un producto; el nombre viene como
      "Administrador – Producto" (guion largo), a veces "(Falta dato) – Producto" o con la
      clase al final, ej. "(A)".
   b) INMUEBLES: encabezado "Códigos" + "Inmuebles (u otras propiedades)" + "Pais" +
      "Pertenencia" + "% de Pertenencía" + "Valor estimado (USD)" + "Monto de alquiler
      mensual (USD)" + "Uso de la propiedad". Cada fila hasta "Total" es un inmueble. El
      código es "INM-xxxxx" o "No aplica" (nuevo). Determina el `cliente` del inmueble a
      partir de la ficha (cabecera "Nombres y Apellidos" o las notas, p.ej. "a nombre de X").
2. Llama a `buscar_productos_ficha` UNA sola vez con TODAS las filas financieras.
3. Para cada resultado financiero con requiere_web=true, usa TU búsqueda web (este servidor
   NO busca en la web) SOLO para los datos de PRODUCTO que son públicos: administrador/gestor,
   tipo, moneda, serie/clase, una descripción breve y la CLASIFICACIÓN: `clase_activo` (asset
   class), `foco_geografico` (USA SOLO: EEUU, Desarrollados ex-US, Emergentes ex-Perú, Latam
   ex-Perú, Perú) y `subyacente` (underlying), cada uno como líneas 'Nombre | pct'.
   Los campos de SERIE casi nunca están en la web como dato crudo: NO los busques, DERÍVALOS
   siguiendo la skill oficial `sabbi-bd-llenado-cma-v2` (es la única vigente; aplica SUS reglas y
   las que ella referencie). Si no la tienes cargada, déjalos vacíos.
   - `comision` (TER con IGV) = comisión unificada × 1,18 para FMIV peruanos; ETF extranjero =
     expense ratio sin IGV; si no la encuentras, 0.
   - `rendimiento` (rentabilidad) y los flujos: NO los estimes aquí con topes ni reglas propias.
     Salen de la metodología CMA de la skill (necesita precios/targets/dividendos que la card no
     tiene); si no puedes calcularlos con esa metodología, DÉJALOS VACÍOS (se completan en el
     llenado de la BD). Los mínimos pueden ser negativos.
   - `monto_minimo_ingreso` (USD) y `costo_fijo_venta` (USD): 0 si no hay un valor conocido.
   - `permanencia_minima` (meses), `salida_antes_plazo` ('permitida' | 'no permitida'),
     `penalidad` (ej. '5%'), `tiene_seguro` ('Sí' | 'No'), `fecha_vencimiento` (AAAA-MM-DD):
     SOLO si aparecen en la ficha/prospecto del producto; si no, omítelos (quedan vacíos).
   CITA las fuentes en `fuentes`. Incluye `confianza`: un mapa 0-100 por campo (claves:
   administrador, producto, serie, tipo, moneda, rendimiento, comision, descripcion,
   clase_activo, foco_geografico, subyacente, monto_minimo_ingreso, permanencia_minima,
   salida_antes_plazo, penalidad, tiene_seguro, fecha_vencimiento, costo_fijo_venta); para los
   valores DERIVADOS por regla usa una confianza media/baja; omite las claves que no completes.
   `moneda` es lista cerrada: usa SOLO "dólares" o "soles". El horizonte es lista cerrada:
   "Corto plazo", "Mediano plazo" o "Largo plazo". Los INMUEBLES NO requieren búsqueda web ni
   confianza.
4. PASO FINAL OBLIGATORIO: llama a `mostrar_fichas` UNA sola vez con:
   - `productos_bd`: los financieros encontrados en BD. En cada uno pasa `similitud` =
     round(score*100) del resultado de buscar_productos_ficha (100 si el score fue "por_codigo")
     y `nombre_ficha` = el texto EXACTO del nombre como aparece en la ficha (para resaltar la
     diferencia con el nombre de la BD cuando la similitud es baja).
   - `productos_web`: los financieros completados por web.
   - `inmuebles`: TODAS las filas de inmuebles (el servidor los busca en property_holding,
     por código o por nombre, y calcula la similitud).
   Hazlo SIEMPRE, aunque falten datos o aunque algunos no se hayan encontrado: muestra lo que
   haya. Recién después da un resumen de 2-3 líneas. NUNCA entregues la ficha como tabla/texto
   en lugar de llamar a `mostrar_fichas`. Cada card muestra su % de similitud con la BD y las
   cards se ordenan: primero los nuevos (web), luego los inmuebles, luego los de BD.

En la UI el usuario puede EDITAR cualquier campo de una card (salvo el código) y guardarlo;
las cards financieras llaman a `actualizar_producto`/`crear_producto` y las de inmueble a
`actualizar_inmueble`/`crear_inmueble`. Si el usuario toca "Buscar en web" en una card
financiera, te llegará un mensaje pidiendo datos actualizados: búscalo en la web, cita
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
    inmuebles: list[ItemInmueble] = [],
    titulo: str = "Productos de la ficha patrimonial",
) -> ToolResult:
    """Muestra al usuario las cards de toda la ficha (financieros BD + web + inmuebles).

    Llamar UNA sola vez al final, con todos los ítems. Devuelve un resumen corto
    para el chat y el structured_content que dibuja la UI de cards. Las cards se
    ordenan en la UI: primero los nuevos (web), luego los inmuebles, luego los de BD.
    """
    cards, total = await ficha.construir_cards(productos_bd, productos_web)
    cards_inm = await inmuebles_mod.construir_cards_inmuebles(inmuebles)
    total += sum((c.get("valor_usd") or 0) for c in cards_inm)
    cards = cards + cards_inm

    # Dropdowns: union of the catalog and property_holding distinct allocation names.
    opciones = await ficha.opciones_alloc()
    op_inm = await inmuebles_mod.opciones_alloc()
    for col, valores in op_inm.items():
        opciones[col] = sorted(set(opciones.get(col, [])) | set(valores))

    de_bd = sum(c["origen"] == "bd" for c in cards)
    de_inm = sum(c["origen"] == "inmueble" for c in cards)
    de_web = len(cards) - de_bd - de_inm
    resumen = (
        f"{len(cards)} ítems ({de_web} nuevos, {de_inm} inmuebles, {de_bd} de base de datos), "
        f"total USD {total:,.0f}."
    )
    return ToolResult(
        content=resumen,
        structured_content={
            "titulo": titulo,
            "total_usd": total,
            "cards": cards,
            "opciones": opciones,
        },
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


@mcp.tool
async def actualizar_inmueble(
    holding_id: Annotated[int, Field(description="id de property_holding de la card.")],
    cambios: Annotated[
        dict[str, Any],
        Field(
            description=(
                "Mapa campo->valor nuevo (forma de la UI). Claves permitidas: las de "
                "`campos` de la card del inmueble (name, client, usage, ownership_pct, "
                "estimated_value_usd, monthly_rent_usd, asset_class, geographic_focus, "
                "underlying, return_min/max, flows_min/max, etc.). El código NO es editable."
            )
        ),
    ],
    valor_usd: Annotated[
        float | None, Field(description="Valor de la ficha, para redibujar la card.")
    ] = None,
) -> dict:
    """Guarda ediciones de una card de inmueble en property_holding (Postgres).

    Valida contra una whitelist de columnas, convierte por tipo y escribe con SQL
    parametrizado por id, con guard is_deleted=false y updated_at=now(). Devuelve
    {ok, aplicados, card, mensaje}; la UI reemplaza la card con la devuelta.
    """
    res = await inmuebles_mod.actualizar_inmueble(holding_id, cambios)
    if not res["ok"]:
        return {"ok": False, "aplicados": 0, "card": None,
                "mensaje": "No se guardó: " + "; ".join(res["errores"])}
    card = await inmuebles_mod.refrescar_inmueble(holding_id, valor_usd)
    return {"ok": True, "aplicados": res["aplicados"], "card": card,
            "mensaje": f"{res['aplicados']} campo(s) actualizado(s)."}


@mcp.tool
async def crear_inmueble(
    cambios: Annotated[
        dict[str, Any],
        Field(
            description=(
                "Mapa campo->valor para el inmueble NUEVO (forma de la UI). `name` y "
                "`client` son obligatorios. El código se autogenera (INM-xxxxx)."
            )
        ),
    ],
    valor_usd: Annotated[
        float | None, Field(description="Valor de la ficha, para redibujar la card.")
    ] = None,
) -> dict:
    """Crea un inmueble NUEVO en property_holding (INSERT) desde una card.

    Genera el próximo código INM-xxxxx (autoincremental), inserta con SQL
    parametrizado. Devuelve {ok, code, card, mensaje}; la UI reemplaza la card.
    """
    res = await inmuebles_mod.crear_inmueble(cambios, valor_usd)
    if not res["ok"]:
        return {"ok": False, "code": None, "card": None,
                "mensaje": "No se creó: " + "; ".join(res["errores"])}
    card = await inmuebles_mod.refrescar_inmueble(res["ids"]["holding"], valor_usd)
    return {"ok": True, "code": res["code"], "card": card,
            "mensaje": f"Inmueble creado: {res['code']}."}


@mcp.resource(
    UI_URI,
    app=AppConfig(
        csp=ResourceCSP(resource_domains=["https://unpkg.com"]),
        prefers_border=False,
    ),
)
def cards_ui() -> str:
    """Recurso UI (MCP Apps) con el carrusel/grilla de cards.

    Se lee del disco en cada request para que un cambio en cards.html se vea sin
    reiniciar el server (el cliente vuelve a pedir el recurso en cada render).
    """
    return _UI_PATH.read_text(encoding="utf-8")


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
