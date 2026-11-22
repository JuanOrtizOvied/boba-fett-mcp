"""PostgreSQL adapter: turns catalog rows into domain models.

All queries are parameterized ($1, $2, ...) — never string-interpolated — and
exclude soft-deleted rows.
"""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any

import asyncpg

from boba_fett_mcp import database as db
from boba_fett_mcp.models import (
    AdminSeriesInfo,
    Allocation,
    CatalogItem,
    ProductDetail,
    ProductSummary,
    SeriesInfo,
)


def _to_float(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return float(value)
    return float(value)


def _parse_allocations(raw: Any) -> list[Allocation]:
    """Parse a JSONB array of {name, slugs, percentage} into Allocation list."""
    if raw is None:
        return []
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except (ValueError, TypeError):
            return []
    if not isinstance(raw, list):
        return []
    out: list[Allocation] = []
    for item in raw:
        if isinstance(item, dict):
            out.append(
                Allocation(
                    name=str(item.get("name", "")),
                    percentage=_to_float(item.get("percentage")),
                )
            )
    return out


def _summary_from_row(row: asyncpg.Record) -> ProductSummary:
    return ProductSummary(
        code=row["code"],
        name=row["name"],
        manager=row["manager"],
        currency=row["currency"],
        investment_horizon=row["investment_horizon"],
        asset_class=_parse_allocations(row["asset_class"]),
        geographic_focus=_parse_allocations(row["geographic_focus"]),
    )


async def find_products(
    query: str | None = None,
    manager: str | None = None,
    currency: str | None = None,
    asset_class: str | None = None,
    investment_horizon: str | None = None,
    limit: int = 20,
    min_similarity: float = 0.4,
) -> list[ProductSummary]:
    conditions = ["is_deleted = false"]
    args: list[Any] = []
    order_by = "name"

    if query:
        # Fuzzy match on name/manager/code: accent-insensitive, word-order and
        # typo tolerant via pg_trgm. Also matches when the stored name is a
        # substring of a longer label the user pasted.
        args.append(query)
        q = len(args)
        args.append(max(0.0, min(min_similarity, 1.0)))
        thr = len(args)
        conditions.append(
            f"""(
                word_similarity(unaccent(name), unaccent(${q})) >= ${thr}
                OR unaccent(name) ILIKE '%' || unaccent(${q}) || '%'
                OR unaccent(${q}) ILIKE '%' || unaccent(name) || '%'
                OR unaccent(coalesce(manager, '')) ILIKE '%' || unaccent(${q}) || '%'
                OR code ILIKE '%' || ${q} || '%'
            )"""
        )
        order_by = (
            f"GREATEST(word_similarity(unaccent(name), unaccent(${q})), "
            f"similarity(unaccent(name), unaccent(${q}))) DESC, name"
        )
    if manager:
        args.append(f"%{manager}%")
        conditions.append(f"manager ILIKE ${len(args)}")
    if currency:
        args.append(f"%{currency}%")
        conditions.append(f"currency ILIKE ${len(args)}")
    if asset_class:
        # Match against the name/slug text inside the JSONB array.
        args.append(f"%{asset_class}%")
        conditions.append(f"asset_class::text ILIKE ${len(args)}")
    if investment_horizon:
        args.append(f"%{investment_horizon}%")
        conditions.append(f"investment_horizon ILIKE ${len(args)}")

    args.append(max(1, min(limit, 100)))
    limit_idx = len(args)

    sql = f"""
        SELECT code, name, manager, currency, investment_horizon,
               asset_class, geographic_focus
        FROM catalog_product
        WHERE {' AND '.join(conditions)}
        ORDER BY {order_by}
        LIMIT ${limit_idx}
    """
    rows = await db.fetch(sql, *args)
    return [_summary_from_row(r) for r in rows]


async def fetch_catalog() -> list[CatalogItem]:
    """Return every active product with its series and administrators aggregated.

    One row per product (joins collapsed with array_agg), for building the
    compact catalog the LLM reasons over.
    """
    rows = await db.fetch(
        """
        SELECT
            p.id,
            p.code,
            p.name,
            p.manager,
            p.currency,
            p.investment_horizon,
            p.asset_class,
            COALESCE(
                array_agg(DISTINCT s.series)
                FILTER (WHERE s.series IS NOT NULL AND s.series <> '-'),
                '{}'
            ) AS series,
            COALESCE(
                array_agg(DISTINCT a.administrator)
                FILTER (WHERE a.administrator IS NOT NULL),
                '{}'
            ) AS administrators
        FROM catalog_product p
        LEFT JOIN catalog_product_series s
            ON s.product_code = p.code AND s.is_deleted = false
        LEFT JOIN catalog_product_series_admin a
            ON a.product_code = p.code AND a.is_deleted = false
        WHERE p.is_deleted = false
        GROUP BY p.id, p.code, p.name, p.manager, p.currency,
                 p.investment_horizon, p.asset_class
        ORDER BY p.name
        """
    )
    return [
        CatalogItem(
            producto_id=r["id"],
            code=r["code"],
            nombre=r["name"],
            manager=r["manager"],
            currency=r["currency"],
            investment_horizon=r["investment_horizon"],
            asset_class=[a.name for a in _parse_allocations(r["asset_class"])],
            series=list(r["series"]),
            administradores=list(r["administrators"]),
        )
        for r in rows
    ]


async def get_product(code: str) -> ProductDetail | None:
    product = await db.fetchrow(
        """
        SELECT code, name, manager, currency, investment_horizon, ticker_isin,
               asset_class, geographic_focus, underlying
        FROM catalog_product
        WHERE code = $1 AND is_deleted = false
        """,
        code,
    )
    if product is None:
        return None

    series_rows = await db.fetch(
        """
        SELECT series, management_fee_ter, flows_min, flows_max,
               return_min, return_max
        FROM catalog_product_series
        WHERE product_code = $1 AND is_deleted = false
        ORDER BY series
        """,
        code,
    )
    admin_rows = await db.fetch(
        """
        SELECT series, administrator, custody_fee, buy_commission,
               sell_commission, billing_currency, minimum_usd, min_commission_usd
        FROM catalog_product_series_admin
        WHERE product_code = $1 AND is_deleted = false
        ORDER BY series, administrator
        """,
        code,
    )

    return ProductDetail(
        code=product["code"],
        name=product["name"],
        manager=product["manager"],
        currency=product["currency"],
        investment_horizon=product["investment_horizon"],
        ticker_isin=product["ticker_isin"],
        asset_class=_parse_allocations(product["asset_class"]),
        geographic_focus=_parse_allocations(product["geographic_focus"]),
        underlying=_parse_allocations(product["underlying"]),
        series=[
            SeriesInfo(
                series=r["series"],
                management_fee_ter=_to_float(r["management_fee_ter"]),
                flows_min=_to_float(r["flows_min"]),
                flows_max=_to_float(r["flows_max"]),
                return_min=_to_float(r["return_min"]),
                return_max=_to_float(r["return_max"]),
            )
            for r in series_rows
        ],
        admin_series=[
            AdminSeriesInfo(
                series=r["series"],
                administrator=r["administrator"],
                custody_fee=_to_float(r["custody_fee"]),
                buy_commission=_to_float(r["buy_commission"]),
                sell_commission=_to_float(r["sell_commission"]),
                billing_currency=r["billing_currency"],
                minimum_usd=_to_float(r["minimum_usd"]),
                min_commission_usd=_to_float(r["min_commission_usd"]),
            )
            for r in admin_rows
        ],
    )
