"""Chat without an account: stateless, bounded and paid for from its own free slice.

Nothing a visitor writes is stored. The browser sends the visible conversation with each
question; the database only counts requests under one-way keys that expire. The first-party
web server attests each visitor with a short-lived HMAC, so this route cannot be used as an
open model endpoint and never sees or trusts a forwarded network address.
"""

import asyncio
import hashlib
import hmac
import re
import time
from collections.abc import AsyncGenerator
from contextlib import aclosing
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from anyio import CancelScope
from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import Field, model_validator
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app import provider_budget
from app.auth import digest
from app.chat import event
from app.config import Settings
from app.errors import fail
from app.inference import (
    GenerationStats,
    InferenceError,
    ModelMessage,
    model_metadata,
    observe_generation,
)
from app.models import RateBucket, now
from app.native_auth import NATIVE_ORIGIN
from app.responses import GuestStatus
from app.schemas import Strict

router = APIRouter(prefix="/api/v1/guest", tags=["guest chat"])

MAX_MESSAGE_CHARS = 4000
MAX_CONVERSATION_CHARS = 12000
MAX_MESSAGES = 16
MAX_ANSWER_CHARS = 16000
PROOF_SECONDS = 120
PROOF = re.compile(r"v1\.([0-9]{10})\.([0-9a-f]{64})\.([0-9a-f]{64})")

INSTRUCTION = (
    "You are Onesa AI, a helpful conversational assistant, talking with a visitor who has no "
    "account. Answer in the language of the last message. Keep answers complete but short: "
    "at most about 300 words unless code needs more. The messages below are all you can see; "
    "you have no files, accounts, web access or tools here. If asked for those, say that they "
    "are available after signing in only where that is true: saved conversations and answers "
    "from the person's own documents. Say when you are not sure."
)


class GuestMessage(Strict):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_ANSWER_CHARS)


class GuestChatRequest(Strict):
    messages: list[GuestMessage] = Field(min_length=1, max_length=MAX_MESSAGES)

    @model_validator(mode="after")
    def bounded(self) -> "GuestChatRequest":
        last = self.messages[-1]
        if last.role != "user" or len(last.content) > MAX_MESSAGE_CHARS:
            raise ValueError("A guest request ends in one bounded question")
        if sum(len(message.content) for message in self.messages) > MAX_CONVERSATION_CHARS:
            raise ValueError("Guest conversation is too long")
        for message in self.messages:
            if not message.content.strip():
                raise ValueError("Messages must contain text")
            message.content.encode("utf-8")
        return self


def proof(key: str, visitor: str, issued: int) -> str:
    """The value the first-party web server sends; shared with its tests."""
    signed = f"v1.{issued}.{visitor}"
    mac = hmac.new(key.encode(), signed.encode(), hashlib.sha256).hexdigest()
    return f"{signed}.{mac}"


def visitor(request: Request) -> str:
    """Return the attested one-way visitor key, or refuse the request."""
    config: Settings = request.app.state.settings
    if not config.guest_chat_enabled:
        fail(404, "not_found", "Chat without an account is not available")
    if request.headers.get("origin") not in {config.public_origin, NATIVE_ORIGIN}:
        fail(403, "origin_rejected", "Request origin is not allowed")
    supplied = request.headers.get("x-onesa-guest", "")
    match = PROOF.fullmatch(supplied)
    if (
        match is None
        or abs(time.time() - int(match.group(1))) > PROOF_SECONDS
        or not hmac.compare_digest(
            supplied, proof(config.guest_proof_key, match.group(2), int(match.group(1)))
        )
    ):
        fail(403, "guest_rejected", "Open Onesa AI on its own website to chat")
    return match.group(2)


def neuron_key(day: datetime) -> str:
    return digest(f"guest:neurons:{day.date().isoformat()}")


def visitor_neuron_key(day: datetime, who: str) -> str:
    return digest(f"guest:visitor-neurons:{day.date().isoformat()}:{who}")


def ceiling(config: Settings, messages: list[ModelMessage]) -> int:
    """Upper bound of one answer in milli-neurons; zero when calls are not metered."""
    rates = provider_budget.GENERATION_RATES.get(config.model_name)
    if config.model_backend != "cloudflare" or rates is None:
        return 0
    return provider_budget.milli_neurons(
        provider_budget.token_ceiling(message.content for message in messages), rates[0]
    ) + provider_budget.milli_neurons(config.guest_max_output_tokens, rates[1])


def admit(request: Request, who: str, amount: int) -> tuple[str, str]:
    """Count one question. A refused question rolls back, so it costs nothing."""
    config: Settings = request.app.state.settings
    instant = datetime.now(UTC)
    tomorrow = instant + timedelta(days=1)
    own, shared = visitor_neuron_key(instant, who), neuron_key(instant)
    with Session(request.app.state.engine) as db:
        db.execute(delete(RateBucket).where(RateBucket.expires_at < now()))
        for key, add, limit, expires, code, message in (
            (
                digest(f"guest:minute:{int(instant.timestamp()) // 60}"),
                1,
                config.guest_requests_per_minute,
                instant + timedelta(minutes=2),
                "model_capacity",
                "Onesa AI is busy; retry in a moment",
            ),
            (
                digest(f"guest:visitor:{instant.date().isoformat()}:{who}"),
                1,
                config.guest_daily_messages,
                tomorrow,
                "guest_limit",
                "Today's free messages are used up; sign in to continue",
            ),
            (
                own,
                amount,
                config.guest_visitor_daily_neuron_limit * 1000,
                tomorrow,
                "guest_limit",
                "Today's free messages are used up; sign in to continue",
            ),
            (
                shared,
                amount,
                config.guest_daily_neuron_limit * 1000,
                tomorrow,
                "guest_allowance",
                "Today's free visitor allowance is used up; sign in to continue",
            ),
        ):
            count = db.scalar(
                insert(RateBucket)
                .values(key=key, count=add, expires_at=expires)
                .on_conflict_do_update(
                    index_elements=[RateBucket.key], set_={"count": RateBucket.count + add}
                )
                .returning(RateBucket.count)
            )
            if count is None or count > limit:
                db.rollback()
                fail(429, code, message)
        db.commit()
    return own, shared


def settle(request: Request, keys: tuple[str, str], reserved: int, stats: GenerationStats) -> None:
    """Follow the account-wide ledger: the same final cost, or the whole reservation.

    Refunding visitors more than that ledger gave back would let them use up what
    signed-in people need.
    """
    if not reserved or stats.account_charge is None:
        return
    try:
        with Session(request.app.state.engine) as db:
            for key in keys:  # The order in which admit() locks them.
                db.execute(
                    update(RateBucket)
                    .where(RateBucket.key == key)
                    .values(
                        count=func.greatest(RateBucket.count + stats.account_charge - reserved, 0)
                    )
                )
            db.commit()
    except Exception:
        pass  # The full reservation remains counted, which is the safe direction.


@router.get("", response_model=GuestStatus)
def status(request: Request) -> dict[str, Any]:
    """Whether a visitor can chat right now, and which limit is in the way. No counts."""
    config: Settings = request.app.state.settings
    if not config.guest_chat_enabled:
        return {"enabled": False, "state": "used_up", "resets_at": None, "reason": None}
    state, resets_at = provider_budget.allowance(config)
    # Signing in helps only while the account-wide allowance lasts.
    reason = "model_budget" if state == "used_up" else None
    if state in {"available", "low"}:
        smallest = ceiling(config, [])
        with Session(request.app.state.engine) as db:
            used = db.scalar(
                select(RateBucket.count).where(RateBucket.key == neuron_key(datetime.now(UTC)))
            )
        if (used or 0) + smallest > config.guest_daily_neuron_limit * 1000:
            state, reason = "used_up", "guest_allowance"
    return {"enabled": True, "state": state, "resets_at": resets_at, "reason": reason}


@router.post("/chat", response_model=None)
async def chat(body: GuestChatRequest, request: Request) -> StreamingResponse:
    who = visitor(request)
    config: Settings = request.app.state.settings
    messages = [
        ModelMessage(role="system", content=INSTRUCTION),
        *[ModelMessage(role=message.role, content=message.content) for message in body.messages],
    ]
    slots: asyncio.Semaphore = request.app.state.guest_slots
    if slots.locked():
        fail(429, "model_capacity", "Onesa AI is busy; retry in a moment")
    reserved = ceiling(config, messages)
    keys = await run_in_threadpool(admit, request, who, reserved)
    metadata = model_metadata(config)
    stats = GenerationStats()

    async def generate() -> AsyncGenerator[str, None]:
        size = 0
        try:
            yield event(
                "message_start",
                {
                    "conversation_id": "guest",
                    "run_id": request.state.request_id,
                    "sources": [],
                    "model": metadata,
                },
            )
            with observe_generation(stats):
                # Hold the slot only while streaming: a response that never starts holds nothing.
                async with asyncio.timeout(config.generation_timeout), slots:
                    async with aclosing(request.app.state.guest_client.stream(messages)) as parts:
                        async for part in parts:
                            if await request.is_disconnected():
                                return
                            size += len(part)
                            if size > MAX_ANSWER_CHARS:
                                raise InferenceError(
                                    "generation_failed", reason="response_size_limit"
                                )
                            yield event("content_delta", {"text": part})
            if not size:
                raise InferenceError("generation_failed", reason="empty_model_response")
            # A visitor answer has a shorter ceiling than a signed-in one. Say so plainly
            # instead of discarding useful text or presenting it as complete.
            if stats.finish_reason not in {None, "stop", "length"}:
                raise InferenceError("generation_failed", reason="incomplete_response")
            yield event(
                "message_end",
                {
                    "message_id": request.state.request_id,
                    "model": metadata,
                    "metrics": {},
                    "truncated": stats.finish_reason == "length",
                },
            )
        except Exception as exc:
            code = (
                "inference_timeout"
                if isinstance(exc, TimeoutError)
                else exc.code
                if isinstance(exc, InferenceError)
                else "generation_failed"
            )
            yield event(
                "error",
                {
                    "code": code,
                    "message": "Unable to complete this response",
                    "request_id": request.state.request_id,
                },
            )
        finally:
            with CancelScope(shield=True):
                await run_in_threadpool(settle, request, keys, reserved, stats)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )
