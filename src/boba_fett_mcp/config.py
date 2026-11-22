"""Configuration loaded from the environment."""

from __future__ import annotations

import os

from dotenv import load_dotenv

load_dotenv()


def get_database_url() -> str:
    """Return the PostgreSQL DSN, failing fast if it is not configured."""
    url = os.getenv("DATABASE_URL")
    if not url:
        raise RuntimeError(
            "DATABASE_URL is not set. Copy env.example to .env or export it."
        )
    return url


def get_anthropic_model() -> str:
    """Model used by buscar_producto. Haiku 5.5 by default (cheap classifier)."""
    return os.getenv("ANTHROPIC_MODEL", "claude-haiku-5-5")


def get_transport() -> str:
    """Transport to run: 'stdio' (local, default) or 'http' (remote connector)."""
    return os.getenv("MCP_TRANSPORT", "stdio").lower()


def get_http_host() -> str:
    # Use 0.0.0.0 when hosting so the container/VM accepts external traffic.
    return os.getenv("MCP_HOST", "127.0.0.1")


def get_http_port() -> int:
    return int(os.getenv("MCP_PORT", "8000"))


def get_http_path() -> str:
    return os.getenv("MCP_PATH", "/mcp")


def get_allowed_hosts() -> list[str] | None:
    """Hostnames allowed in the Host header (your public domain behind a proxy)."""
    raw = os.getenv("MCP_ALLOWED_HOSTS")
    if not raw:
        return None
    return [h.strip() for h in raw.split(",") if h.strip()]


def get_host_origin_protection() -> bool | str:
    """Host/Origin request guard: 'auto' (default), True (strict), or False (off).

    Behind a tunnel/proxy set it to False for a quick test, or True with
    MCP_ALLOWED_HOSTS=<your-domain> in production.
    """
    val = os.getenv("MCP_HOST_ORIGIN_PROTECTION", "auto").lower()
    if val == "true":
        return True
    if val == "false":
        return False
    return "auto"
