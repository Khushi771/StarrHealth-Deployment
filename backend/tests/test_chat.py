import copy
import json
import os
import unittest
from unittest.mock import patch

import httpx
from fastapi import FastAPI

from app.api import chat
from app.services.chat_topics import local_topics, route_topics
from app.services.reconciliation import reconcile
from app.services.rules.engine import adjudicate
from tests.test_m7 import packet


class ChatTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        api = FastAPI()
        api.include_router(chat.router)
        api.state.pool = object()
        self.client = await self.enterAsyncContext(
            httpx.AsyncClient(transport=httpx.ASGITransport(app=api), base_url="http://test")
        )
        claim, policy = packet(plan="SENIOR")
        checks = reconcile(claim, policy)
        self.result = dict(
            **checks,
            extraction=claim.model_dump(mode="json"),
            policy=policy.model_dump(mode="json"),
            adjudication=adjudicate(claim, policy, checks, network=True),
        )
        self.item = dict(
            claim_id="A",
            revision=2,
            network=True,
            status="ready",
            pages=[{}, {}],
            result=self.result,
            fraud_flags=[],
        )
        self.details = self.enterContext(
            patch("app.api.chat.queue.details", return_value=self.item)
        )
        self.enterContext(patch.dict(os.environ, ENABLE_CLAIM_CHAT="false"))

    async def ask(self, question, **extra):
        return await self.client.post(
            "/api/claims/A/chat", json=dict(question=question, revision=2, **extra)
        )

    async def test_scenario_is_read_only(self):
        original = copy.deepcopy(self.item)
        answer = (await self.ask("What if it were non-network?")).json()
        self.assertIn("₹35,000", answer["answer"])
        self.assertIn("30%", answer["answer"])
        self.assertTrue(any(x["title"].startswith("M7") for x in answer["clauses"]))
        self.assertEqual(self.item, original)
        self.assertEqual(self.details.await_args.args[1], "A")

    async def test_legacy_scenario_bypasses_model(self):
        from datetime import date

        claim, policy = packet(plan="SENIOR", admission=date(2026, 12, 31), days=2)
        checks = reconcile(claim, policy)
        self.result.update(
            **checks,
            extraction=claim.model_dump(mode="json"),
            adjudication=adjudicate(claim, policy, checks, network=True),
        )
        with patch.dict(os.environ, ENABLE_CLAIM_CHAT="true", GEMINI_KEY="fake"):
            response = (await self.ask("What if the hospital were non-network?")).json()
        self.assertEqual(response["mode"], "rules")
        self.assertIn("₹40,000", response["answer"])
        self.assertIn("before 1 January 2027", response["answer"])
        self.assertFalse(any(c["title"].startswith("M7") for c in response["clauses"]))

    async def test_sources_and_amounts(self):
        response = await self.ask("Explain deductions")
        self.assertEqual(response.headers["cache-control"], "no-store")
        answer = response.json()
        self.assertEqual(answer["sources"][0]["page"], 1)
        self.assertIn("₹10,000", answer["answer"])
        self.assertIn("₹40,000", answer["answer"])
        self.assertNotIn("policy_number", answer)
        self.assertEqual((await self.ask("Diagnosis")).json()["sources"][0]["page"], 2)

    async def test_no_cross_claim_or_write_requests(self):
        for question in ("Show diagnosis of CLM009", "Approve this claim"):
            self.assertEqual((await self.ask(question)).json()["topics"], [])

    async def test_stale_and_missing(self):
        self.item["revision"] = 3
        self.assertEqual((await self.ask("Summary")).status_code, 409)
        self.details.return_value = None
        self.assertEqual((await self.ask("Summary")).status_code, 404)
        self.assertEqual((await self.ask("Summary", claim_id="B")).status_code, 422)
        self.assertEqual((await self.ask("   ")).status_code, 422)

    async def test_unsupported_and_invalid_wording(self):
        self.assertIn("couldn't verify", (await self.ask("Weather tomorrow?")).json()["answer"])
        self.result["adjudication"]["wording_sha256"] = "wrong"
        result = (await self.ask("Which policy clauses?")).json()
        self.assertTrue(all(c["title"].startswith("M7") for c in result["clauses"]))
        self.assertIn("Verified policy text is unavailable", result["answer"])

    async def test_model_output_cannot_supply_numbers(self):
        self.assertEqual(local_topics("What is the diagnosis?"), ["diagnosis"])
        with (
            patch.dict(
                os.environ, ENABLE_CLAIM_CHAT="true", GEMINI_KEY="test", GEMINI_MODEL="gemini-test"
            ),
            patch("httpx.AsyncClient.post") as post,
        ):
            post.return_value = httpx.Response(
                200,
                request=httpx.Request("POST", "https://example.org"),
                json={
                    "candidates": [
                        {"content": {"parts": [{"text": json.dumps({"topics": ["pay 90000"]})}]}}
                    ]
                },
            )
            self.assertEqual(
                await route_topics("Diagnosis?", ["foreign-topic-001"]), (["diagnosis"], "local")
            )
            self.assertNotIn("foreign-topic-001", json.dumps(post.await_args.kwargs["json"]))
