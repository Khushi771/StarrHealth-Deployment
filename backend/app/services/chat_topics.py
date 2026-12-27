"""Route questions to an allowlist. Never render model output as an answer."""

import asyncio
import json
import os
import re

import httpx

from app.core.chat import MAX_TOPICS, PROMPT, TIMEOUT_SECONDS, TOPICS
from app.core.deployment import model_url, secret
from app.core.gemini import obj, payload, worker_settings
from app.core.gemini_constants import CATEGORIES

ALLOWED = (*TOPICS, "outside", *(name for name in CATEGORIES if name != "other"))


def is_outside_scenario(question):
    return bool(
        re.search(
            r"\b(what if|suppose|instead|would|were|if|assume|hypothetical)\b", question, re.I
        )
        and re.search(r"non[- ]?network|outside|out[- ]of[- ]network", question, re.I)
    )


def out_of_scope(question, claim_id):
    references = re.findall(r"\b[\w-]*CLM[-_]?\d+\b", question, re.I)
    if any(ref.casefold() != claim_id.casefold() for ref in references):
        return True
    return bool(
        re.search(
            r"\b(other|another|all|previous) claims?\b|^(?:please )?(approve|change|override|reject|submit|delete|assign)\b",
            question,
            re.I,
        )
    )


def local_topics(question):
    if is_outside_scenario(question):
        return ["outside"]
    if re.search(r"\b(what if|suppose|instead|assume)\b", question, re.I):
        return []
    categories = [
        c
        for c in CATEGORIES
        if c in ALLOWED and re.search(r"\b" + c.replace("_", " ") + r"\b", question, re.I)
    ]
    if "room" in question.lower() and "room_rent" not in categories:
        categories.append("room_rent")
    matches = [k for k, p in TOPICS.items() if re.search(rf"\b(?:{p})\b", question, re.I)]
    return (categories + matches)[:MAX_TOPICS]


async def route_topics(question, previous):
    if is_outside_scenario(question):
        return ["outside"], "rules"
    key = secret("GEMINI_KEY")
    if key and os.getenv("ENABLE_CLAIM_CHAT", "").lower() in {"true", "1"}:
        context = {"question": question, "previous_topics": [x for x in previous if x in ALLOWED]}
        schema = obj({"topics": {"type": "ARRAY", "items": {"type": "STRING", "enum": ALLOWED}}})
        body = payload([], prompt=PROMPT + json.dumps(context, ensure_ascii=False), schema=schema)
        body["generationConfig"]["temperature"] = 0
        try:
            async with (
                asyncio.timeout(TIMEOUT_SECONDS),
                httpx.AsyncClient(trust_env=False) as client,
            ):
                response = await client.post(
                    model_url(worker_settings().model),
                    headers={"x-goog-api-key": key},
                    json=body,
                    timeout=TIMEOUT_SECONDS,
                )
                response.raise_for_status()
                text = response.json()["candidates"][0]["content"]["parts"][-1]["text"]
                topics = json.loads(text)["topics"]
                if isinstance(topics, list) and all(t in ALLOWED for t in topics):
                    return list(dict.fromkeys(topics))[:MAX_TOPICS], "gemini"
        except (httpx.HTTPError, TimeoutError, ValueError, TypeError, IndexError, KeyError):
            pass
    return local_topics(question), "local"
