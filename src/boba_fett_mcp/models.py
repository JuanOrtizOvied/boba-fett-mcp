"""Domain models returned by the MCP tools.

Returning dataclasses lets FastMCP generate an output schema and structured
content automatically, so Claude receives real data instead of a pre-rendered
string.
"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Allocation:
    """One slice of an asset_class / geographic_focus / underlying array."""

    name: str
    percentage: float | None = None


@dataclass
class ProductSummary:
    code: str
    name: str
    manager: str | None
    currency: str | None
    investment_horizon: str | None
    asset_class: list[Allocation] = field(default_factory=list)
    geographic_focus: list[Allocation] = field(default_factory=list)


@dataclass
class SeriesInfo:
    series: str
    management_fee_ter: float | None = None
    flows_min: float | None = None
    flows_max: float | None = None
    return_min: float | None = None
    return_max: float | None = None


@dataclass
class AdminSeriesInfo:
    series: str
    administrator: str
    custody_fee: float | None = None
    buy_commission: float | None = None
    sell_commission: float | None = None
    billing_currency: str | None = None
    minimum_usd: float | None = None
    min_commission_usd: float | None = None


@dataclass
class CatalogItem:
    """Compact product record used to build the LLM search catalog."""

    producto_id: int
    code: str
    nombre: str
    manager: str | None
    currency: str | None
    investment_horizon: str | None
    asset_class: list[str] = field(default_factory=list)
    series: list[str] = field(default_factory=list)
    administradores: list[str] = field(default_factory=list)


@dataclass
class ProductDetail:
    code: str
    name: str
    manager: str | None
    currency: str | None
    investment_horizon: str | None
    ticker_isin: str | None
    asset_class: list[Allocation] = field(default_factory=list)
    geographic_focus: list[Allocation] = field(default_factory=list)
    underlying: list[Allocation] = field(default_factory=list)
    series: list[SeriesInfo] = field(default_factory=list)
    admin_series: list[AdminSeriesInfo] = field(default_factory=list)


@dataclass
class ProductoMatch:
    """One product chosen by the LLM.

    `score`/`razon` come from the model's ranking; `detalle` carries the full,
    trustworthy record read straight from the three catalog tables
    (catalog_product + catalog_product_series + catalog_product_series_admin),
    so nothing in the returned data is hallucinated.
    """

    producto_id: int
    score: float
    razon: str
    detalle: ProductDetail


@dataclass
class BuscarResultado:
    """Result of buscar_producto: ranked matches plus a human-readable message."""

    resultados: list[ProductoMatch]
    mensaje: str
