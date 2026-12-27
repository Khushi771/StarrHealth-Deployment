import os
import unittest
from unittest.mock import patch

import httpx

from app.api.session import HASHER, Sessions
from app.core.deployment import check_database, validate_deployment
from app.db import claims
from app.main import create_app
from tests.database import DatabaseTest
from tests.test_fraud import png

ORIGIN = "https://workbench.example.in"
PASSWORD = "synthetic-only-passphrase"


class Modes(unittest.TestCase):
    def test_evaluation_has_no_officer_routes(self):
        with patch.dict(os.environ, APP_MODE="evaluation", ENABLE_EVAL="true"):
            self.assertEqual(
                {route.path for route in create_app().routes},
                {"/health", "/api/eval/claims", "/api/eval/claims/{claim_id}"},
            )
        with patch.dict(os.environ, APP_MODE="evaluation", ENABLE_EVAL="false"):
            with self.assertRaises(RuntimeError):
                validate_deployment()

    def test_production_fails_closed(self):
        with patch.dict(os.environ, APP_MODE="production", ENABLE_EVAL="true"):
            with self.assertRaisesRegex(RuntimeError, "evaluation"):
                validate_deployment()
            os.environ.update(ENABLE_EVAL="false", INDIA_RESIDENCY_VERIFIED="false")
            with self.assertRaisesRegex(RuntimeError, "residency"):
                validate_deployment()
            os.environ.update(
                INDIA_RESIDENCY_VERIFIED="true",
                PUBLIC_ORIGIN=ORIGIN,
                SOAP_ENDPOINT_URL="https://d1zpa9eaxy19y4.cloudfront.net/core",
                APPROVED_INDIA_HOSTS="d1zpa9eaxy19y4.cloudfront.net",
            )
            with self.assertRaisesRegex(RuntimeError, "Unapproved"):
                validate_deployment()
            self.assertFalse(
                any(
                    route.path.startswith(("/api/eval", "/docs", "/openapi"))
                    for route in create_app().routes
                )
            )


class DemoTests(unittest.IsolatedAsyncioTestCase):
    async def test_open_demo(self):
        with patch.dict(
            os.environ,
            APP_MODE="demo",
            ENABLE_EVAL="true",
            SOAP_ENDPOINT_URL="https://d1zpa9eaxy19y4.cloudfront.net/core",
        ):
            validate_deployment()
            app = create_app()
            paths = {route.path for route in app.routes}
            self.assertIn("/api/claims", paths)
            self.assertIn("/api/eval/claims", paths)
            self.assertNotIn("/docs", paths)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN
            ) as client:
                response = await client.get("/api/session")
                self.assertEqual(response.json(), {"role": "demo", "user": "Demo"})
                self.assertEqual((await client.post("/api/session")).status_code, 405)
            os.environ["SOAP_ENDPOINT_URL"] = ORIGIN
            with self.assertRaisesRegex(RuntimeError, "sandbox"):
                validate_deployment()


class AccessTests(DatabaseTest):
    async def asyncSetUp(self):
        await super().asyncSetUp()
        self.enterContext(
            patch.dict(os.environ, APP_MODE="production", PUBLIC_ORIGIN=ORIGIN, ENABLE_EVAL="false")
        )
        app = create_app()
        app.state.pool = self.pool
        encoded = HASHER.hash(PASSWORD)
        app.state.sessions = Sessions(
            {
                key: dict(role=role, hash=encoded)
                for key, role in (("one", "officer"), ("two", "officer"), ("audit", "auditor"))
            }
        )
        self.client = await self.enterAsyncContext(
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers={"Origin": ORIGIN}
            )
        )
        await claims.enqueue(self.pool, "A", "P", True, "digest", [png()], [])

    async def login(self, user):
        response = await self.client.post("/api/session", json=dict(user=user, password=PASSWORD))
        self.assertEqual(response.status_code, 200)
        cookie = response.headers["set-cookie"].lower()
        for flag in ("secure", "httponly", "samesite=strict"):
            self.assertIn(flag, cookie)

    async def test_session_and_auditor(self):
        path = "/api/claims/A"
        self.assertEqual((await self.client.get(path)).status_code, 401)
        invalid = await self.client.post("/api/session", json=dict(user="!", password=PASSWORD))
        self.assertNotIn(PASSWORD, invalid.text)
        self.assertEqual(invalid.status_code, 422)
        self.assertEqual(
            (
                await self.client.post("/api/session", json=dict(user="one", password="bad"))
            ).status_code,
            401,
        )
        await self.login("audit")
        self.assertEqual((await self.client.get(path)).status_code, 200)
        self.assertEqual((await self.client.post(path + "/retry")).status_code, 403)
        self.assertEqual((await self.client.delete("/api/session")).status_code, 204)
        self.assertEqual((await self.client.get(path)).status_code, 401)

    async def test_authoritative_identity(self):
        await self.login("one")
        path = "/api/claims/A/owner"
        body = dict(owner="one", expected_owner=None)
        for headers in ({"Origin": "https://other.invalid"}, {"X-Officer-ID": "two"}):
            self.assertEqual(
                (await self.client.patch(path, headers=headers, json=body)).status_code, 403
            )
        self.assertEqual(
            (await self.client.patch(path, json=dict(body, owner="two"))).status_code, 403
        )
        self.assertEqual(
            (
                await self.client.post(
                    "/api/claims/A/review", json=dict(action="approve", revision=0)
                )
            ).status_code,
            403,
        )
        self.assertEqual((await self.client.patch(path, json=body)).status_code, 200)
        self.assertEqual(
            await self.pool.fetchval(
                "SELECT actor_id FROM claim_events WHERE event_type='owner_changed'"
            ),
            "one",
        )
        await self.login("two")
        self.assertEqual(
            (
                await self.client.patch(path, json=dict(owner="two", expected_owner="one"))
            ).status_code,
            403,
        )

    async def test_database_boundary(self):
        with self.assertRaises(RuntimeError):
            await check_database(self.pool)
        with patch.dict(os.environ, APP_MODE="local"):
            await check_database(self.pool)
        with self.assertRaisesRegex(RuntimeError, "another deployment"):
            await check_database(self.pool)
