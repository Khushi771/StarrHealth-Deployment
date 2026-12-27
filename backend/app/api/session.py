"""Short-lived, revocable sessions for one API process."""

import asyncio
import os
import secrets
from time import monotonic

from argon2.exceptions import VerificationError
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, SecretStr

from app.core.accounts import HASHER

COOKIE = "__Host-starr"
TTL = 30 * 60
router = APIRouter(prefix="/api/session")


demo_router = APIRouter(prefix="/api/session")


@demo_router.get("")
async def demo_identity():
    return {"role": "demo", "user": "Demo"}


class Credentials(BaseModel):
    user: str = Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
    password: SecretStr = Field(min_length=1, max_length=256)


class Sessions:
    def __init__(self, accounts):
        self.accounts = accounts
        self.active = {}
        self.slots = asyncio.Semaphore(2)

    def user(self, request):
        token = request.cookies.get(COOKIE)
        user, expiry = self.active.get(token, (None, 0))
        return user if expiry > monotonic() else None

    async def sign_in(self, credentials):
        account = self.accounts.get(credentials.user)
        # Verify even on unknown IDs to avoid an obvious fast failure.
        encoded = (account or next(iter(self.accounts.values())))["hash"]
        async with self.slots:
            try:
                await asyncio.to_thread(
                    HASHER.verify, encoded, credentials.password.get_secret_value()
                )
            except VerificationError:
                account = None
        if not account:
            raise HTTPException(401, "Invalid sign-in")
        token = secrets.token_urlsafe(32)
        # A fresh login revokes this account's previous session.
        self.active = {
            t: (u, e)
            for t, (u, e) in self.active.items()
            if e > monotonic() and u != credentials.user
        }
        self.active[token] = (credentials.user, monotonic() + TTL)
        return token


async def protect(request: Request, call_next):
    path = request.url.path
    if path != "/health":
        if (
            request.method not in {"GET", "HEAD"}
            and request.headers.get("origin") != os.environ["PUBLIC_ORIGIN"]
        ):
            return JSONResponse({"detail": "Untrusted origin"}, 403)
        sessions = request.app.state.sessions
        user = sessions.user(request)
        if path != "/api/session":
            if not user:
                return JSONResponse({"detail": "Sign in required"}, 401)
            if (
                request.method not in {"GET", "HEAD"}
                and sessions.accounts[user]["role"] != "officer"
            ):
                return JSONResponse({"detail": "Read-only account"}, 403)
            if request.headers.get("X-Officer-ID", user) != user:
                return JSONResponse({"detail": "Officer identity mismatch"}, 403)
            request.state.officer = user
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    return response


@router.get("")
async def current(request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    sessions = getattr(request.app.state, "sessions", None)
    if sessions is None:
        return {"role": "local", "user": None}
    user = sessions.user(request)
    if not user:
        raise HTTPException(401, "Sign in required")
    return {"role": sessions.accounts[user]["role"], "user": user}


@router.post("")
async def login(credentials: Credentials, request: Request, response: Response):
    sessions = getattr(request.app.state, "sessions", None)
    if sessions is None:
        raise HTTPException(404)
    token = await sessions.sign_in(credentials)
    response.set_cookie(COOKIE, token, secure=True, httponly=True, samesite="strict", max_age=TTL)
    return {"user": credentials.user, "role": sessions.accounts[credentials.user]["role"]}


@router.delete("", status_code=204)
async def logout(request: Request, response: Response):
    sessions = getattr(request.app.state, "sessions", None)
    if sessions:
        sessions.active.pop(request.cookies.get(COOKIE), None)
    response.delete_cookie(COOKIE, secure=True, httponly=True, samesite="strict")
