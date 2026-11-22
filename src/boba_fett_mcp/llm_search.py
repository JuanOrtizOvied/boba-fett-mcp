"""LLM-assisted product search.

Pipeline:
  1. Read the full catalog (products + series + administrators) from Postgres.
  2. Ask an Anthropic model to pick the best matches for a free-text query,
     tolerating typos, synonyms, abbreviations and references to a series or an
     administrator instead of the product name.
  3. Validate the model's JSON with Pydantic, discard any producto_id that is not
     in the catalog, and rebuild the trustworthy fields (nombre/series/
     administradores) from the catalog so nothing is hallucinated.
"""

from __future__ import annotations

import json
import logging
import os

from anthropic import AnthropicError, APIStatusError, AsyncAnthropic
from pydantic import BaseModel, Field, ValidationError

from boba_fett_mcp import repository
from boba_fett_mcp.config import get_anthropic_model
from boba_fett_mcp.models import BuscarResultado, CatalogItem, ProductoMatch

logger = logging.getLogger(__name__)

_SYSTEM_INSTRUCTIONS = (
    "Eres un asistente que selecciona productos de inversión de un catálogo. "
    "Recibes un catálogo (una línea por producto) y un texto de búsqueda. "
    "Elegís el o los productos más apropiados aunque el texto tenga errores de "
    "escritura, sinónimos, abreviaturas, o se refiera a una SERIE o a un "
    "ADMINISTRADOR en lugar del nombre del producto.\n\n"
    "Reglas estrictas:\n"
    "- Usá SOLO productos del catálogo. Nunca inventes un producto ni un id.\n"
    "- Respondé ÚNICAMENTE con un array JSON válido, sin texto ni markdown.\n"
    "- Cada elemento: {\"producto_id\": <int del catálogo>, \"nombre\": <str>, "
    "\"series\": [<str>], \"administradores\": [<str>], \"score\": <0..1>, "
    "\"razon\": <str breve>}.\n"
    "- Ordená de mayor a menor score. Devolvé como mucho top_k elementos.\n"
    "- Si ninguno es razonable, respondé con un array vacío: []."
)


class _LLMMatch(BaseModel):
    """Schema the model's JSON must satisfy (internal validation only)."""

    producto_id: int
    nombre: str = ""
    series: list[str] = Field(default_factory=list)
    administradores: list[str] = Field(default_factory=list)
    score: float = Field(ge=0.0, le=1.0)
    razon: str = ""


def _format_catalog(catalog: list[CatalogItem]) -> str:
    """One compact line per product for the prompt."""
    lines = []
    for c in catalog:
        parts = [f"id={c.producto_id}", f"nombre={c.nombre}"]
        if c.manager:
            parts.append(f"administradora={c.manager}")
        if c.asset_class:
            parts.append(f"activo={'/'.join(c.asset_class)}")
        if c.currency:
            parts.append(f"moneda={c.currency}")
        if c.investment_horizon:
            parts.append(f"horizonte={c.investment_horizon}")
        if c.series:
            parts.append(f"series={'/'.join(c.series)}")
        if c.administradores:
            parts.append(f"administradores={'/'.join(c.administradores)}")
        lines.append(" | ".join(parts))
    return "\n".join(lines)


def _extract_json_array(text: str) -> list:
    """Parse a JSON array from the model output, tolerating code fences."""
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.split("```", 2)[1]
        if cleaned.startswith("json"):
            cleaned = cleaned[4:]
        cleaned = cleaned.strip()
    start, end = cleaned.find("["), cleaned.rfind("]")
    if start == -1 or end == -1 or end < start:
        raise ValueError("no JSON array found in model output")
    return json.loads(cleaned[start : end + 1])


async def buscar_producto(texto: str, top_k: int = 3) -> BuscarResultado:
    texto = (texto or "").strip()
    if not texto:
        return BuscarResultado(resultados=[], mensaje="El texto de búsqueda está vacío.")

    top_k = max(1, min(top_k, 10))

    if not (os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN")):
        return BuscarResultado(
            resultados=[],
            mensaje="Falta configurar ANTHROPIC_API_KEY para la búsqueda con LLM.",
        )

    catalog = await repository.fetch_catalog()
    if not catalog:
        return BuscarResultado(resultados=[], mensaje="El catálogo está vacío.")
    by_id = {c.producto_id: c for c in catalog}

    try:
        client = AsyncAnthropic()  # reads ANTHROPIC_API_KEY from the environment
        response = await client.messages.create(
            model=get_anthropic_model(),
            max_tokens=1500,
            output_config={"effort": "low"},
            system=[
                {"type": "text", "text": _SYSTEM_INSTRUCTIONS},
                {
                    "type": "text",
                    "text": "CATÁLOGO:\n" + _format_catalog(catalog),
                    "cache_control": {"type": "ephemeral"},  # reuse across calls
                },
            ],
            messages=[
                {
                    "role": "user",
                    "content": f"top_k={top_k}\nTexto de búsqueda: {texto}",
                }
            ],
        )
    except APIStatusError as exc:
        if exc.status_code in (401, 403):
            return BuscarResultado(
                resultados=[],
                mensaje="No se pudo autenticar con Anthropic. Revisá ANTHROPIC_API_KEY.",
            )
        logger.warning("Anthropic API error: %s", exc)
        return BuscarResultado(
            resultados=[], mensaje="El servicio de búsqueda no está disponible ahora."
        )
    except AnthropicError as exc:
        # Connection errors and other SDK-level failures.
        logger.warning("Anthropic error: %s", exc)
        return BuscarResultado(
            resultados=[], mensaje="El servicio de búsqueda no está disponible ahora."
        )
    except Exception as exc:  # tool boundary: never propagate a raw crash
        logger.warning("Unexpected error in buscar_producto: %s", exc)
        return BuscarResultado(
            resultados=[], mensaje="El servicio de búsqueda no está disponible ahora."
        )

    raw_text = "".join(b.text for b in response.content if b.type == "text")
    try:
        items = _extract_json_array(raw_text)
    except (ValueError, json.JSONDecodeError):
        logger.warning("Could not parse LLM JSON: %r", raw_text[:200])
        return BuscarResultado(
            resultados=[], mensaje="No se pudo interpretar la respuesta del modelo."
        )

    # Validate the model's JSON into a de-duplicated, ranked shortlist. Only the
    # id/score/razon are trusted from the LLM; verify every id against the catalog
    # to discard hallucinations.
    shortlist: list[tuple[int, str, float, str]] = []  # (producto_id, code, score, razon)
    seen: set[int] = set()
    for item in items:
        try:
            match = _LLMMatch.model_validate(item)
        except ValidationError:
            continue  # skip malformed entries instead of failing the whole call
        catalog_item = by_id.get(match.producto_id)
        if catalog_item is None or match.producto_id in seen:
            continue  # drop hallucinated or duplicate ids
        seen.add(match.producto_id)
        shortlist.append(
            (catalog_item.producto_id, catalog_item.code, match.score, match.razon)
        )

    shortlist.sort(key=lambda t: t[2], reverse=True)
    shortlist = shortlist[:top_k]

    # Enrich only the final top_k matches with the full detail from the three
    # tables (product + series + admin_series). This is a deterministic DB read,
    # so the returned data is authoritative, not model-generated.
    resultados: list[ProductoMatch] = []
    for producto_id, code, score, razon in shortlist:
        detalle = await repository.get_product(code)
        if detalle is None:
            continue  # product was deleted between the catalog read and now
        resultados.append(
            ProductoMatch(
                producto_id=producto_id,
                score=score,
                razon=razon,
                detalle=detalle,
            )
        )

    if not resultados:
        return BuscarResultado(
            resultados=[],
            mensaje=f"No se encontró ningún producto apropiado para: {texto!r}.",
        )
    return BuscarResultado(
        resultados=resultados,
        mensaje=f"{len(resultados)} producto(s) encontrado(s) para: {texto!r}.",
    )
