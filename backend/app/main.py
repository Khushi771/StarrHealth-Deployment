import os
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.api import audit, chat, evaluation, network, queue, review, session, submissions
from app.api.claims import router as claims_router
from app.api.health import router
from app.api.policies import router as policy_router
from app.core.accounts import load_accounts
from app.core.config import SoapSettings
from app.core.deployment import check_database, enabled, mode, validate_deployment
from app.db.claims import initialize
from app.db.connection import create_pool
from app.services.policies import PolicyClient


@asynccontextmanager
async def lifespan(app: FastAPI):
    validate_deployment()
    if mode() == "production":
        app.state.sessions = session.Sessions(load_accounts(os.environ["ACCOUNTS_FILE"]))
    settings = SoapSettings.from_env()
    pool = await create_pool()
    app.state.pool = pool
    try:
        await check_database(pool)
        if mode() == "demo":
            # Hosted pgvector images lack the Compose database init mount.
            await pool.execute("CREATE EXTENSION IF NOT EXISTS vector")
        await initialize(pool)
        async with httpx.AsyncClient(trust_env=False, timeout=settings.timeout_seconds) as http:
            app.state.policies = PolicyClient(http, settings)
            yield
    finally:
        await pool.close()


async def invalid_input(request, exc):
    return JSONResponse({"detail": "Invalid request fields"}, 422)


def create_app():
    local = mode() == "local"
    app = FastAPI(
        title="StarrHealth", lifespan=lifespan, openapi_url="/openapi.json" if local else None
    )
    app.include_router(router)
    if not local:
        app.add_exception_handler(RequestValidationError, invalid_input)
    if mode() == "production":
        app.middleware("http")(session.protect)
    if mode() != "evaluation":
        for routes in (
            session.demo_router if mode() == "demo" else session.router,
            policy_router,
            claims_router,
            network.router,
            queue.router,
            chat.router,
            audit.router,
            review.router,
            submissions.router,
        ):
            app.include_router(routes)
    if mode() != "production" and enabled("ENABLE_EVAL"):
        app.include_router(evaluation.router)
    return app


app = create_app()
