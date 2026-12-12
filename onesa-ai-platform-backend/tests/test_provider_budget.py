"""Daily Workers AI neuron ledger on real PostgreSQL; synthetic provider responses only."""

import asyncio
import json
import secrets
from collections.abc import Iterator
from datetime import UTC, datetime, time, timedelta

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, select, text
from sqlalchemy.orm import Session

from app import provider_budget
from app.cloudflare import embeddings
from app.config import Settings
from app.inference import CloudflareModelClient, InferenceError, ModelMessage
from app.main import create_app
from app.models import RateBucket

ACCOUNT = "b" * 32
GEMMA = "@cf/google/gemma-4-26b-a4b-it"


def settings(pg: Engine, **changes: object) -> Settings:
    values: dict[str, object] = dict(
        database_url=str(pg.url.render_as_string(hide_password=False)),
        model_backend="cloudflare",
        model_name=GEMMA,
        model_base_url=f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/ai/v1",
        model_api_key=secrets.token_hex(24),
        model_max_output_tokens=100,
        embedding_backend="cloudflare",
        embedding_name="@cf/qwen/qwen3-embedding-0.6b",
        embedding_base_url=f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/ai",
        embedding_api_key=secrets.token_hex(24),
        embedding_revision="cf-qwen3-mrl256-v1",
    )
    return Settings(**(values | changes))


@pytest.fixture
def ledger(pg: Engine) -> Iterator[Engine]:
    with pg.begin() as connection:
        connection.execute(text("TRUNCATE rate_buckets"))
    yield pg


def used(pg: Engine) -> int:
    with Session(pg) as db:
        return sum(db.scalars(select(RateBucket.count)).all())


def stream(config: Settings, handler) -> list[str]:  # type: ignore[no-untyped-def]
    async def run() -> list[str]:
        client = CloudflareModelClient(config, httpx.MockTransport(handler))
        return [x async for x in client.stream([ModelMessage(role="user", content="Hi")])]

    return asyncio.run(run())


def sse(*frames: dict[str, object]) -> str:
    return "".join("data: " + json.dumps(f) + "\n\n" for f in frames) + "data: [DONE]\n\n"


def test_reservation_is_refused_past_the_ceiling_and_rolled_back(ledger: Engine) -> None:
    config = settings(ledger, cloudflare_daily_neuron_limit=1)
    budget = provider_budget.NeuronBudget(ledger, config)
    first = budget.reserve(config.model_base_url, 600)
    with pytest.raises(provider_budget.BudgetExhausted):
        budget.reserve(config.model_base_url, 401)
    assert used(ledger) == 600
    budget.reserve(config.model_base_url, 400)
    assert used(ledger) == 1000
    budget.settle(first, 100)
    assert used(ledger) == 500
    with pytest.raises(provider_budget.BudgetExhausted):
        budget.reserve("https://api.cloudflare.com/client/v4/accounts/unknown/ai", 1)


def test_completed_generation_settles_to_reported_usage(ledger: Engine) -> None:
    config = settings(ledger)
    provider_budget.attach(config, ledger)
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        # The reservation is committed before the provider is called.
        seen.append(used(ledger))
        return httpx.Response(
            200,
            text=sse(
                {"choices": [{"delta": {"content": "Synthetic"}}]},
                {"choices": [], "usage": {"prompt_tokens": 1000, "completion_tokens": 100}},
            ),
        )

    assert stream(config, handler) == ["Synthetic"]
    ceiling = provider_budget.milli_neurons(
        provider_budget.token_ceiling(["Hi"]), 9_091
    ) + provider_budget.milli_neurons(100, 27_273)
    assert seen == [ceiling]
    assert used(ledger) == 9_091 + 2_728


def test_refused_provider_request_releases_its_reservation(ledger: Engine) -> None:
    config = settings(ledger)
    provider_budget.attach(config, ledger)
    with pytest.raises(InferenceError):
        stream(config, lambda request: httpx.Response(429, json={"errors": []}))
    assert used(ledger) == 0


def test_interrupted_stream_without_usage_keeps_the_full_reservation(ledger: Engine) -> None:
    config = settings(ledger)
    provider_budget.attach(config, ledger)
    with pytest.raises(InferenceError):
        stream(
            config,
            lambda request: httpx.Response(
                200, text="data: " + json.dumps({"choices": [{"delta": {"content": "x"}}]})
            ),
        )
    assert used(ledger) > 0


def test_exhausted_day_refuses_generation_and_embeddings_before_the_provider(
    ledger: Engine,
) -> None:
    config = settings(ledger, cloudflare_daily_neuron_limit=0)
    provider_budget.attach(config, ledger)

    def unexpected(request: httpx.Request) -> httpx.Response:
        pytest.fail("A call past the free ceiling must not reach Cloudflare")

    with pytest.raises(InferenceError) as error:
        stream(config, unexpected)
    assert error.value.code == "model_budget"
    with pytest.raises(ValueError):
        embeddings(["Synthetic input"], config, transport=httpx.MockTransport(unexpected))
    assert used(ledger) == 0


def test_embeddings_reserve_a_conservative_bound(ledger: Engine) -> None:
    config = settings(ledger)
    provider_budget.attach(config, ledger)
    body = {"success": True, "errors": [], "result": {"shape": [1, 1024], "data": [[1.0] * 1024]}}
    embeddings(
        ["Synthetic input"],
        config,
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=body)),
    )
    assert used(ledger) == provider_budget.milli_neurons(
        provider_budget.token_ceiling(["Synthetic input"]), 1_075
    )
    with pytest.raises(httpx.HTTPStatusError):
        embeddings(
            ["Synthetic input"],
            config,
            transport=httpx.MockTransport(lambda request: httpx.Response(503)),
        )
    assert used(ledger) == provider_budget.milli_neurons(
        provider_budget.token_ceiling(["Synthetic input"]), 1_075
    )


def test_application_factory_meters_the_configured_cloudflare_client(ledger: Engine) -> None:
    config = settings(ledger)
    application = create_app(config)
    assert isinstance(provider_budget.current(config), provider_budget.NeuronBudget)
    assert application.state.model_client.settings is config


def next_midnight() -> datetime:
    return datetime.combine(datetime.now(UTC).date() + timedelta(days=1), time(), UTC)


def test_allowance_state_follows_what_a_send_would_meet(ledger: Engine) -> None:
    config = settings(ledger, cloudflare_daily_neuron_limit=1000)
    provider_budget.attach(config, ledger)
    budget = provider_budget.current(config)
    assert budget is not None
    endpoint = config.model_base_url
    smallest = provider_budget.milli_neurons(
        provider_budget.TEMPLATE_TOKENS_PER_REQUEST, provider_budget.GENERATION_RATES[GEMMA][0]
    ) + provider_budget.milli_neurons(
        config.model_max_output_tokens, provider_budget.GENERATION_RATES[GEMMA][1]
    )
    assert provider_budget.allowance(config) == ("available", next_midnight())
    # Leave just under a fifth of the day's ceiling.
    budget.reserve(endpoint, budget.limit - budget.limit // 5 + 1)
    assert provider_budget.allowance(config) == ("low", next_midnight())
    # Leave one milli-neuron less than the smallest reply: a send is refused now.
    budget.reserve(endpoint, budget.limit // 5 - smallest)
    assert provider_budget.allowance(config) == ("used_up", next_midnight())
    with pytest.raises(provider_budget.BudgetExhausted):
        budget.reserve(endpoint, smallest)
    # Embeddings share the same account row, so they count against the same state.
    assert budget.used(config.embedding_base_url + "/") == budget.used(endpoint)


def test_allowance_is_unmetered_off_cloudflare_or_without_a_development_ledger(
    ledger: Engine,
) -> None:
    assert provider_budget.allowance(Settings()) == ("unmetered", None)
    config = settings(ledger)
    assert provider_budget.current(config) is None
    assert provider_budget.allowance(config) == ("unmetered", None)


def test_protected_environment_without_a_ledger_reads_as_used_up(ledger: Engine) -> None:
    config = settings(ledger).model_copy(update={"environment": "staging"})
    assert provider_budget.allowance(config) == ("used_up", next_midnight())


def test_usage_requires_sign_in_and_returns_only_a_coarse_state(ledger: Engine) -> None:
    with ledger.begin() as connection:
        connection.execute(text("TRUNCATE users CASCADE"))
    config = settings(ledger, auth_rate_limit=100)
    with TestClient(create_app(config)) as client:
        client.headers["Origin"] = config.public_origin
        assert client.get("/api/v1/usage").status_code == 401
        response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "allowance@example.com",
                "password": "correct-horse-123!",
                "display_name": "Allowance",
            },
        )
        assert response.status_code == 201, response.text
        response = client.get("/api/v1/usage")
    assert response.status_code == 200, response.text
    assert response.json() == {
        "state": "available",
        "resets_at": next_midnight().isoformat().replace("+00:00", "Z"),
    }
