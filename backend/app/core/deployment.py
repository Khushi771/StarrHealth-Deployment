"""Deployment boundaries shared by the web process and queue worker."""

import os
from pathlib import Path
from urllib.parse import urlsplit

from app.core.gemini_constants import GEMINI_URL


def mode():
    value = os.getenv("APP_MODE", "local")
    if value not in {"local", "demo", "evaluation", "production"}:
        raise RuntimeError("Invalid APP_MODE")
    return value


def enabled(name):
    return os.getenv(name, "").lower() in {"1", "true"}


def secret(name):
    path = os.getenv(name + "_FILE")
    if path:
        return Path(path).read_text().strip()
    return os.getenv(name, "")


def https_url(name, *, origin=False):
    value = os.getenv(name, "")
    url = urlsplit(value)
    if (
        not value.startswith("https://")
        or not url.hostname
        or url.username is not None
        or url.query
        or url.fragment
        or (origin and url.path)
        or any(ch.isspace() or ch in "{}\\" for ch in value)
    ):
        raise RuntimeError(f"Set a valid HTTPS endpoint for {name}")
    return url.hostname


def validate_deployment():
    if mode() == "demo" and os.getenv("SOAP_ENDPOINT_URL") != (
        "https://d1zpa9eaxy19y4.cloudfront.net/core"
    ):
        raise RuntimeError("Public demo requires the SOAP sandbox")
    if mode() == "evaluation" and not enabled("ENABLE_EVAL"):
        raise RuntimeError("Evaluation mode requires ENABLE_EVAL")
    if mode() != "production":
        return
    if enabled("ENABLE_EVAL"):
        raise RuntimeError("The evaluation hook is forbidden in production")
    if not enabled("INDIA_RESIDENCY_VERIFIED"):
        raise RuntimeError("Verify India residency before production startup")
    https_url("PUBLIC_ORIGIN", origin=True)
    allowed = {name.strip().lower() for name in os.getenv("APPROVED_INDIA_HOSTS", "").split(",")}
    for name in ("SOAP_ENDPOINT_URL", "MODEL_GATEWAY_ORIGIN"):
        host = https_url(name, origin=name == "MODEL_GATEWAY_ORIGIN")
        if host not in allowed or host in {
            "generativelanguage.googleapis.com",
            "d1zpa9eaxy19y4.cloudfront.net",
        }:
            raise RuntimeError(f"Unapproved production host for {name}")
    for key in ("POSTGRES_PASSWORD", "SOAP_PASSWORD", "GEMINI_KEY"):
        if not os.getenv(key + "_FILE") or not secret(key):
            raise RuntimeError(f"Production requires a mounted {key}_FILE")
    if not os.getenv("SOAP_USERNAME") or not os.getenv("GEMINI_MODEL"):
        raise RuntimeError("Missing production provider configuration")


def model_url(model):
    if mode() == "production":
        return os.environ["MODEL_GATEWAY_ORIGIN"] + f"/v1beta/models/{model}:generateContent"
    return GEMINI_URL.format(model=model)


async def check_database(pool):
    """Prevent a worker or API from adopting a database from another mode."""
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT pg_advisory_xact_lock(9846231)")
        await conn.execute("""
            CREATE TABLE IF NOT EXISTS deployment_identity (
              singleton boolean PRIMARY KEY CHECK (singleton), mode text NOT NULL
            )
        """)
        current = await conn.fetchval("SELECT mode FROM deployment_identity")
        if current is None:
            if mode() != "local" and await conn.fetchval(
                "SELECT to_regclass('claim_jobs') IS NOT NULL"
            ):
                raise RuntimeError("Use a separate fresh database for this deployment")
            await conn.execute("INSERT INTO deployment_identity VALUES (true,$1)", mode())
        elif current != mode():
            raise RuntimeError("Database belongs to another deployment mode")
