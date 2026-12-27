"""Read a single revision. Questions and responses are not persisted."""

import asyncio

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from app.core.chat import MAX_TOPICS
from app.db import queue
from app.services.chat import answer
from app.services.chat_topics import out_of_scope, route_topics
from app.services.review import preview

router = APIRouter(prefix="/api/claims")


class Question(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    question: str = Field(min_length=1, max_length=500)
    revision: int = Field(ge=0)
    previous_topics: list[str] = Field(default_factory=list, max_length=MAX_TOPICS)


@router.post("/{claim_id}/chat")
async def chat(claim_id: str, body: Question, request: Request, response: Response):
    response.headers["Cache-Control"] = "no-store"
    item = await queue.details(request.app.state.pool, claim_id)
    if not item:
        raise HTTPException(404, "Unknown claim")
    if item["status"] != "ready" or item["revision"] != body.revision:
        raise HTTPException(409, "Refresh the claim before asking a question.")
    report = await asyncio.to_thread(preview, item, include_pending=True) or item["result"]
    if out_of_scope(body.question, claim_id):
        topics, mode = [], "local"
    else:
        topics, mode = await route_topics(body.question, body.previous_topics)
    result = await asyncio.to_thread(answer, item, report, topics)
    return dict(**result, mode=mode, revision=item["revision"])
