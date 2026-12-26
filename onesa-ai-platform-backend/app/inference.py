"""Provider-independent interface and explicitly deterministic test backend."""

import asyncio
import json
import re
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Literal, Protocol

import httpx
from pydantic import BaseModel, Field

from app import provider_budget
from app.config import Settings

FAILURE_REASONS = frozenset(
    {
        "provider_stream_error",
        "invalid_stream_json",
        "invalid_stream_utf8",
        "invalid_stream_shape",
        "invalid_stream_delta",
        "stream_terminated_early",
        "incomplete_response",
        "empty_model_response",
        "response_size_limit",
        "generation_lease_lost",
    }
)


class InferenceError(ValueError):
    def __init__(
        self,
        code: str = "inference_unavailable",
        *,
        reason: str | None = None,
        provider_error_code: int | None = None,
    ):
        super().__init__("Inference temporarily unavailable")
        self.code = code
        # Provider messages may contain private request details. Expose only
        # fixed categories and a bounded numeric code, never their text.
        self.reason = reason if isinstance(reason, str) and reason in FAILURE_REASONS else None
        self.provider_error_code = (
            provider_error_code
            if type(provider_error_code) is int and 0 <= provider_error_code <= 999999
            else None
        )


@dataclass
class GenerationStats:
    retrieval_latency_ms: int | None = None
    generation_latency_ms: int | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    total_seconds: float | None = None
    first_token_seconds: float | None = None
    finish_reason: str | None = None
    # Milli-neurons this call finally costs in the account-wide ledger. None means that the
    # call ended without a known cost, so the ledger keeps the whole reservation.
    account_charge: int | None = 0


active_stats: ContextVar[GenerationStats | None] = ContextVar("generation_stats", default=None)

MAX_PROVIDER_METADATA_BYTES = 1024 * 1024


async def bounded_provider_json(response: httpx.Response) -> dict[str, Any]:
    """Read a provider catalogue response with strict media, encoding and byte bounds."""
    response.raise_for_status()
    if (
        response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
        or response.headers.get("content-encoding", "identity").lower() != "identity"
    ):
        raise InferenceError("invalid_inference_response")
    content = bytearray()
    async for part in response.aiter_bytes(chunk_size=64 * 1024):
        if len(content) + len(part) > MAX_PROVIDER_METADATA_BYTES:
            raise InferenceError("invalid_inference_response")
        content.extend(part)
    try:
        payload = json.loads(content)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise InferenceError("invalid_inference_response") from exc
    if not isinstance(payload, dict):
        raise InferenceError("invalid_inference_response")
    return payload


MAX_SSE_LINE_BYTES = 1024 * 1024


async def bounded_sse_lines(response: httpx.Response) -> AsyncIterator[str]:
    """Decode SSE incrementally and reject an overlong line before buffering it."""
    pending = bytearray()
    skip_lf = False
    async for chunk in response.aiter_bytes():
        cursor = 1 if skip_lf and chunk.startswith(b"\n") else 0
        skip_lf = False
        while cursor < len(chunk):
            lf = chunk.find(b"\n", cursor)
            cr = chunk.find(b"\r", cursor)
            delimiters = [position for position in (lf, cr) if position >= 0]
            delimiter = min(delimiters) if delimiters else -1
            end = len(chunk) if delimiter < 0 else delimiter
            part = chunk[cursor:end]
            if len(pending) + len(part) > MAX_SSE_LINE_BYTES:
                raise InferenceError("invalid_inference_response")
            pending.extend(part)
            if delimiter < 0:
                break
            try:
                line = pending.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise InferenceError("generation_failed", reason="invalid_stream_utf8") from exc
            pending.clear()
            if chunk[delimiter] == 13:
                if delimiter + 1 < len(chunk) and chunk[delimiter + 1] == 10:
                    cursor = delimiter + 2
                else:
                    cursor = delimiter + 1
                    if cursor == len(chunk):
                        skip_lf = True
            else:
                cursor = delimiter + 1
            yield line
    if pending:
        try:
            yield pending.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise InferenceError("generation_failed", reason="invalid_stream_utf8") from exc


@contextmanager
def observe_generation(stats: GenerationStats) -> Iterator[None]:
    token = active_stats.set(stats)
    try:
        yield
    finally:
        active_stats.reset(token)


def read_usage(value: Any, observed: dict[str, int] | None = None) -> None:
    if value is None:
        return
    if not isinstance(value, dict):
        raise InferenceError("invalid_inference_response")
    stats = active_stats.get()
    for key, attribute in (
        ("prompt_tokens", "input_tokens"),
        ("completion_tokens", "output_tokens"),
    ):
        count = value.get(key)
        if count is not None:
            if type(count) is not int or count < 0:
                raise InferenceError("invalid_inference_response")
            if stats is not None:
                setattr(stats, attribute, count)
            if observed is not None:
                observed[key] = count


MAX_MODEL_MESSAGE_CHARS = 32000


class ModelMessage(BaseModel):
    role: Literal["system", "user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_MODEL_MESSAGE_CHARS)


class ModelClient(Protocol):
    async def healthy(self) -> bool: ...

    def stream(self, messages: Sequence[ModelMessage]) -> AsyncIterator[str]: ...


class MockModelClient:
    async def healthy(self) -> bool:
        return True

    async def stream(self, messages: Sequence[ModelMessage]) -> AsyncIterator[str]:
        if not messages or messages[-1].role != "user":
            raise ValueError("The last message must be a user message")
        response = "[Mock response — no AI inference] " + messages[-1].content
        for message in messages:
            if message.role == "system" and message.content.startswith("SOURCE_CONTEXT_JSON:"):
                sources = json.loads(message.content.split(":", 1)[1])
                response += "\n\nRetrieved excerpts (mock, not a generated answer):\n" + "\n".join(
                    f"[{source['title']}] {source['text']}" for source in sources
                )
        for start in range(0, len(response), 24):
            await asyncio.sleep(0)  # Cooperative scheduling and cancellation.
            yield response[start : start + 24]


class OpenAIModelClient:
    """Private local OpenAI-compatible serving, never a silent mock fallback."""

    def __init__(self, settings: "Settings", transport: "httpx.AsyncBaseTransport | None" = None):
        self.settings = settings
        self.transport = transport

    def connection(self) -> "httpx.AsyncClient":
        if not self.settings.model_base_url:
            raise InferenceError()
        return httpx.AsyncClient(
            base_url=self.settings.model_base_url.rstrip("/") + "/",
            timeout=httpx.Timeout(self.settings.generation_timeout, connect=3),
            headers={
                **(
                    {"Authorization": "Bearer " + self.settings.model_api_key}
                    if self.settings.model_api_key
                    else {}
                ),
                "Accept-Encoding": "identity",
            },
            trust_env=False,
            transport=self.transport,
        )

    async def healthy(self) -> bool:
        async with self.connection() as client:
            async with client.stream("GET", "models") as response:
                payload = await bounded_provider_json(response)
            rows = payload.get("data")
            return isinstance(rows, list) and any(
                isinstance(row, dict) and row.get("id") == self.settings.model_name for row in rows
            )

    def completion_url(self) -> str:
        return "chat/completions"

    def completion_payload(self, messages: Sequence[ModelMessage]) -> dict[str, Any]:
        return {
            "model": self.settings.model_name,
            "messages": [m.model_dump() for m in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": self.settings.model_max_output_tokens,
            "temperature": self.settings.model_temperature,
        }

    def stream(self, messages: Sequence[ModelMessage]) -> AsyncIterator[str]:
        return self.provider_stream(messages)

    async def provider_stream(
        self, messages: Sequence[ModelMessage], observed: dict[str, int] | None = None
    ) -> AsyncIterator[str]:
        """Stream one provider call; `observed` receives its HTTP status and usage."""
        try:
            async with (
                self.connection() as client,
                client.stream(
                    "POST",
                    self.completion_url(),
                    json=self.completion_payload(messages),
                ) as response,
            ):
                if observed is not None:
                    observed["status"] = response.status_code
                if response.status_code == 404:
                    raise InferenceError("model_not_available")
                response.raise_for_status()
                if response.headers.get("content-encoding", "identity").lower() != "identity":
                    raise InferenceError("invalid_inference_response")
                ended = False
                finished = False
                async for line in bounded_sse_lines(response):
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        ended = True
                        break
                    if len(payload) > 1024 * 1024:
                        raise InferenceError("invalid_inference_response")
                    try:
                        data = json.loads(payload)
                    except json.JSONDecodeError as exc:
                        raise InferenceError(
                            "generation_failed", reason="invalid_stream_json"
                        ) from exc
                    if not isinstance(data, dict):
                        raise InferenceError("invalid_inference_response")
                    read_usage(data.get("usage"), observed)
                    if "error" in data:
                        error = data["error"]
                        raise InferenceError(
                            "generation_failed",
                            reason="provider_stream_error",
                            provider_error_code=error.get("code")
                            if isinstance(error, dict)
                            else None,
                        )
                    choices = data.get("choices", [])
                    if not isinstance(choices, list) or len(choices) > 1:
                        raise InferenceError("generation_failed", reason="invalid_stream_shape")
                    for choice in choices:
                        # A terminal choice is final. Later choices cannot
                        # replace an incomplete reason with success or append
                        # more text; a usage-only frame remains supported.
                        if finished:
                            raise InferenceError("generation_failed", reason="invalid_stream_shape")
                        if not isinstance(choice, dict) or not isinstance(
                            choice.get("delta", {}), dict
                        ):
                            raise InferenceError("generation_failed", reason="invalid_stream_shape")
                        content = choice.get("delta", {}).get("content")
                        reason = choice.get("finish_reason")
                        if reason is not None:
                            if not isinstance(reason, str) or reason not in {
                                "stop",
                                "length",
                                "content_filter",
                                "tool_calls",
                                "function_call",
                            }:
                                raise InferenceError("invalid_inference_response")
                            stats = active_stats.get()
                            if stats is not None:
                                stats.finish_reason = reason
                            finished = True
                        if content is not None:
                            if not isinstance(content, str):
                                raise InferenceError(
                                    "generation_failed", reason="invalid_stream_delta"
                                )
                            yield content
                if not ended:
                    raise InferenceError("generation_failed", reason="stream_terminated_early")
        except httpx.TimeoutException as exc:
            raise InferenceError("inference_timeout") from exc
        except httpx.HTTPError as exc:
            raise InferenceError() from exc


class VLLMModelClient(OpenAIModelClient):
    """NVIDIA/Linux serving using the shared OpenAI-compatible implementation."""


class CloudflareModelClient(OpenAIModelClient):
    """Workers AI native endpoint with strict text choices; no response coercion."""

    def completion_payload(self, messages: Sequence[ModelMessage]) -> dict[str, Any]:
        # Gemma 4 has a built-in thinking mode. Hidden reasoning would spend the
        # output allowance and free neurons without reaching the user, so request
        # direct answers, as Cloudflare's own Gemma 4 example does.
        return super().completion_payload(messages) | {
            "chat_template_kwargs": {"enable_thinking": False}
        }

    async def stream(self, messages: Sequence[ModelMessage]) -> AsyncIterator[str]:
        """Admit each Workers AI call against the daily free-allocation ledger."""
        try:
            budget = provider_budget.current(self.settings)
        except provider_budget.BudgetExhausted as exc:
            raise InferenceError("model_budget") from exc
        stats = active_stats.get()
        if budget is None:
            if stats is not None:
                stats.account_charge = None
            async for part in self.provider_stream(messages):
                yield part
            return
        rates = provider_budget.GENERATION_RATES.get(self.settings.model_name)
        if rates is None:
            raise InferenceError("model_budget")
        ceiling = provider_budget.milli_neurons(
            provider_budget.token_ceiling(m.content for m in messages), rates[0]
        ) + provider_budget.milli_neurons(self.settings.model_max_output_tokens, rates[1])
        try:
            reservation = await asyncio.to_thread(
                budget.reserve, self.settings.model_base_url, ceiling
            )
        except Exception as exc:  # An unavailable ledger cannot prove the call is free.
            raise InferenceError("model_budget") from exc
        if stats is not None:
            stats.account_charge = None
        observed: dict[str, int] = {}
        try:
            async for part in self.provider_stream(messages, observed):
                yield part
        except InferenceError:
            # A refused request generated nothing; anything else keeps its reservation.
            if observed.get("status", 0) >= 400:
                await self.settle(budget, reservation, 0)
            raise
        if "prompt_tokens" in observed and "completion_tokens" in observed:
            await self.settle(
                budget,
                reservation,
                provider_budget.milli_neurons(observed["prompt_tokens"], rates[0])
                + provider_budget.milli_neurons(observed["completion_tokens"], rates[1]),
            )

    @staticmethod
    async def settle(
        budget: provider_budget.NeuronBudget, reservation: provider_budget.Reservation, actual: int
    ) -> None:
        try:
            await asyncio.to_thread(budget.settle, reservation, actual)
        except Exception:
            return  # The full reservation remains counted, which is the safe direction.
        stats = active_stats.get()
        if stats is not None:
            stats.account_charge = actual

    def completion_url(self) -> str:
        # Earlier provider responses on the compatible endpoint emitted numeric
        # content deltas. Retain the native route and strict text choices across
        # reviewed model changes, including leading zeroes. A duplicate `response`
        # field is not a second output channel or a fallback; each model still
        # requires hosted streaming acceptance.
        return (
            self.settings.model_base_url.rstrip("/").removesuffix("/v1")
            + "/run/"
            + self.settings.model_name
        )

    async def healthy(self) -> bool:
        async with self.connection() as client:
            async with client.stream(
                "GET",
                self.settings.model_base_url.rstrip("/").removesuffix("/v1") + "/models/search",
                params={"search": self.settings.model_name, "per_page": 20},
            ) as response:
                data = await bounded_provider_json(response)
            rows = data.get("result")
            return (
                data.get("success") is True
                and isinstance(rows, list)
                and any(
                    isinstance(row, dict) and row.get("name") == self.settings.model_name
                    for row in rows
                )
            )


class OllamaModelClient(OpenAIModelClient):
    """Native host Ollama /v1; no model downloads, cloud routing or silent fallback."""


def build_model_client(settings: Settings) -> ModelClient:
    if settings.model_backend == "mock":
        return MockModelClient()
    if settings.model_backend == "cloudflare":
        return CloudflareModelClient(settings)
    if settings.model_backend == "ollama":
        return OllamaModelClient(settings)
    if settings.model_backend == "llamacpp":
        return OpenAIModelClient(settings)
    return VLLMModelClient(settings)


def model_metadata(settings: Settings) -> dict[str, Any]:
    identifier = settings.model_name
    if settings.model_backend == "mock":
        identifier = "deterministic-mock"
    elif "://" in identifier or not re.fullmatch(
        r"(?:@cf/)?[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}", identifier
    ):
        identifier = "configured-model"
    return {
        "id": "default",
        "name": "Onesa Chat",
        "backend": settings.model_backend,
        "model_identifier": identifier,
        "context_tokens": settings.model_context_length,
        "modalities": settings.model_modalities,
        "quantization": settings.model_quantization,
        "revision": settings.model_revision,
        "real_inference": settings.model_backend != "mock",
    }
