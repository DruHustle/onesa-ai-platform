"""Isolated Amazon Bedrock Ergo protocol trial; not a production provider.

Uses only a fixed synthetic prompt, the existing application stream parser,
a short-lived server-side credential and the documented cross-region profile.
No application database, user content, provider fallback or readiness claim.
"""

import asyncio
import json
import re
import time
from collections.abc import Sequence
from typing import Any

import httpx

from app.config import Settings
from app.inference import (
    GenerationStats,
    InferenceError,
    ModelMessage,
    OpenAIModelClient,
    observe_generation,
)

MODEL = "global.amazon.ergo-1.0"
BASE_URL = "https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1"
OUTPUT_LIMIT = 8192
MAX_ANSWER_BYTES = 4096
TIME_LIMIT = 90
EXPECTED = {
    "remaining_mb": 800,
    "debit_twice": False,
    "leading_zero_check": "0007",
    "marker": "ONESA_ERGO_SMOKE",
}
PROMPT = (
    "A fictitious data bundle starts with 1200 MB and uses 275 MB and 125 MB. "
    "A disconnected device retries the same transaction ID; assume an idempotent service. "
    "Return only a JSON object with remaining_mb (integer), debit_twice (boolean), "
    "leading_zero_check (string exactly 0007), marker (string exactly ONESA_ERGO_SMOKE)."
)


class BedrockErgoTrialClient(OpenAIModelClient):
    """Reuse the application's strict text/usage parser, not its /models check."""

    def __init__(self, token: str, transport: httpx.AsyncBaseTransport | None = None) -> None:
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]{16,8192}", token):
            raise ValueError("A valid Bedrock trial credential is required")
        # No ONESA_* environment is loaded: this is a fixed transport-only
        # configuration, not an app Settings instance from a deployment.
        settings = Settings.model_construct(
            model_name=MODEL,
            model_base_url=BASE_URL,
            model_api_key=token,
            model_max_output_tokens=OUTPUT_LIMIT,
            model_context_length=32768,
            generation_timeout=TIME_LIMIT,
        )
        super().__init__(settings, transport)

    async def healthy(self) -> bool:
        # bedrock-runtime does not expose GET /models. A trial client is never
        # admitted as production readiness, and no paid probe is run on health.
        return False

    def completion_payload(self, messages: Sequence[ModelMessage]) -> dict[str, Any]:
        return {
            "model": MODEL,
            "messages": [message.model_dump() for message in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
            "reasoning_effort": "low",
            "max_completion_tokens": OUTPUT_LIMIT,
        }


async def evaluate(
    token: str, transport: httpx.AsyncBaseTransport | None = None
) -> dict[str, str | int | float | bool | None]:
    client = BedrockErgoTrialClient(token, transport)
    stats = GenerationStats()
    answer = []
    size = 0
    start = time.monotonic()
    first_token = None
    with observe_generation(stats):
        async with asyncio.timeout(TIME_LIMIT):
            async for chunk in client.stream(
                [
                    ModelMessage(role="system", content="Return only the requested JSON."),
                    ModelMessage(role="user", content=PROMPT),
                ]
            ):
                if chunk and first_token is None:
                    first_token = time.monotonic() - start
                size += len(chunk.encode("utf-8"))
                if size > MAX_ANSWER_BYTES:
                    raise InferenceError("generation_failed", reason="response_size_limit")
                answer.append(chunk)
    result = json.loads("".join(answer))
    if (
        not isinstance(result, dict)
        or set(result) != set(EXPECTED)
        or type(result["remaining_mb"]) is not int
        or type(result["debit_twice"]) is not bool
        or result != EXPECTED
        or stats.finish_reason != "stop"
        or type(stats.input_tokens) is not int
        or not 1 <= stats.input_tokens <= 4096
        or type(stats.output_tokens) is not int
        or not 1 <= stats.output_tokens <= OUTPUT_LIMIT
    ):
        raise InferenceError("generation_failed", reason="incomplete_response")
    return {
        "status": "passed",
        "model": MODEL,
        "endpoint_region": "eu-central-1",
        "processing_scope": "global-cross-region",
        "synthetic_only": True,
        "first_token_seconds": round(first_token, 3) if first_token is not None else None,
        "elapsed_seconds": round(time.monotonic() - start, 3),
        "input_tokens": stats.input_tokens,
        "output_tokens": stats.output_tokens,
        "estimated_uncached_usd": round(
            stats.input_tokens * 0.000001 + stats.output_tokens * 0.000003, 8
        ),
    }
