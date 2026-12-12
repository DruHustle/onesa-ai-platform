"""Mocked transport coverage, not live Bedrock or production acceptance."""

import asyncio
import json

import httpx
import pytest

from app.config import Settings
from app.ergo_trial import (
    BASE_URL,
    EXPECTED,
    MODEL,
    OUTPUT_LIMIT,
    BedrockErgoTrialClient,
    evaluate,
)
from app.inference import InferenceError, ModelMessage, OpenAIModelClient

TOKEN = "fixture-only-ergo-token"


def event(data):
    return "data: " + json.dumps(data) + "\n\n"


def stream(answer=EXPECTED, finish="stop", usage=True, end=True):
    text = event({"choices": [{"delta": {"reasoning_content": "private reasoning"}}]})
    text += event({"choices": [{"delta": {"content": json.dumps(answer)}}]})
    text += event({"choices": [{"delta": {}, "finish_reason": finish}]})
    if usage:
        text += event({"choices": [], "usage": {"prompt_tokens": 92, "completion_tokens": 103}})
    if end:
        text += "data: [DONE]\n\n"
    return text


def test_trial_uses_exact_bedrock_route_and_existing_stream_parser():
    requests = []

    def handler(request):
        requests.append(request)
        assert request.method == "POST"
        assert str(request.url) == BASE_URL + "/chat/completions"
        assert request.headers["authorization"] == "Bearer " + TOKEN
        payload = json.loads(request.content)
        assert payload["model"] == MODEL
        assert payload["reasoning_effort"] == "low"
        assert payload["max_completion_tokens"] == OUTPUT_LIMIT
        assert "max_tokens" not in payload and "temperature" not in payload
        assert payload["stream"] is True
        assert payload["stream_options"] == {"include_usage": True}
        assert len(payload["messages"]) == 2
        return httpx.Response(200, text=stream())

    transport = httpx.MockTransport(handler)
    assert asyncio.run(BedrockErgoTrialClient(TOKEN, transport).healthy()) is False
    assert requests == []
    receipt = asyncio.run(evaluate(TOKEN, transport))
    assert len(requests) == 1
    assert receipt["status"] == "passed"
    assert receipt["model"] == MODEL
    assert receipt["input_tokens"] == 92
    assert receipt["output_tokens"] == 103
    assert TOKEN not in json.dumps(receipt)
    assert "private reasoning" not in json.dumps(receipt)


@pytest.mark.parametrize(
    "wire",
    [
        stream(end=False),
        stream(usage=False),
        stream(finish="length"),
        stream(answer={**EXPECTED, "leading_zero_check": 7}),
        stream(answer={**EXPECTED, "remaining_mb": 799}),
        stream(answer={**EXPECTED, "debit_twice": 0}),
    ],
)
def test_incomplete_or_wrong_result_does_not_pass(wire):
    with pytest.raises(InferenceError):
        asyncio.run(evaluate(TOKEN, httpx.MockTransport(lambda r: httpx.Response(200, text=wire))))


def test_forbidden_provider_request_is_not_retried():
    requests = []

    def deny(request):
        requests.append(request)
        return httpx.Response(403, json={"error": "fixture"})

    with pytest.raises(InferenceError):
        asyncio.run(evaluate(TOKEN, httpx.MockTransport(deny)))
    assert len(requests) == 1


@pytest.mark.parametrize("token", ["", "a" * 15, "invalid\nheader-value"])
def test_bad_token_fails_before_network(token):
    with pytest.raises(ValueError):
        BedrockErgoTrialClient(token)


def test_other_providers_retain_the_original_payload():
    settings = Settings.model_construct(
        model_name="existing-model", model_max_output_tokens=1024, model_temperature=0.7
    )
    message = ModelMessage(role="user", content="Synthetic")
    assert OpenAIModelClient(settings).completion_payload([message]) == {
        "model": "existing-model",
        "messages": [message.model_dump()],
        "stream": True,
        "stream_options": {"include_usage": True},
        "max_tokens": 1024,
        "temperature": 0.7,
    }
