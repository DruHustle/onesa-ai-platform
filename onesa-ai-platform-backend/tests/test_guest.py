"""Chat without an account: attested, stateless and inside its own free slice."""

import asyncio
import json
import time
from collections.abc import AsyncIterator

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import text

from app import guest, provider_budget
from app.config import Settings
from app.inference import CloudflareModelClient, InferenceError, active_stats
from app.main import create_app

KEY = "synthetic-guest-proof-key-for-tests-only-0123456789"
VISITOR = "a" * 64
OTHER = "b" * 64
ASK = {"messages": [{"role": "user", "content": "What is photosynthesis?"}]}
REAL = object()  # The configured provider client instead of a synthetic one.


def cost(prompt, completion):
    rates = provider_budget.GENERATION_RATES["@cf/google/gemma-4-26b-a4b-it"]
    return provider_budget.milli_neurons(prompt, rates[0]) + provider_budget.milli_neurons(
        completion, rates[1]
    )


class Model:
    """Synthetic provider that reports usage the way the real transport does."""

    def __init__(self, parts=("Plants ", "use light."), finish="stop", usage=(40, 6), error=None):
        self.parts, self.finish, self.usage, self.error = parts, finish, usage, error
        self.seen: list[list[tuple[str, str]]] = []

    async def stream(self, messages) -> AsyncIterator[str]:
        self.seen.append([(m.role, m.content) for m in messages])
        for part in self.parts:
            yield part
        if self.error:
            raise self.error
        stats = active_stats.get()
        if stats is not None:
            stats.finish_reason = self.finish
            stats.account_charge = None if self.usage is None else cost(*self.usage)
            if self.usage:
                stats.input_tokens, stats.output_tokens = self.usage

    async def healthy(self) -> bool:
        return True


def settings(pg, **changes) -> Settings:
    return Settings(
        database_url=str(pg.url.render_as_string(hide_password=False)),
        guest_chat_enabled=True,
        guest_proof_key=KEY,
        **changes,
    )


@pytest.fixture
def visit(pg):
    with pg.begin() as connection:
        connection.execute(text("TRUNCATE users, rate_buckets CASCADE"))
    opened = []

    def start(model=None, **changes):
        config = settings(pg, **changes)
        client = TestClient(create_app(config, None if model is REAL else model or Model()))
        client.__enter__()
        client.headers["Origin"] = config.public_origin
        opened.append(client)
        return client

    yield start
    for client in opened:
        client.__exit__(None, None, None)


def headers(who=VISITOR, issued=None, key=KEY):
    return {"X-Onesa-Guest": guest.proof(key, who, issued or int(time.time()))}


def events(response):
    assert response.status_code == 200, response.text
    frames = [frame.split("\n") for frame in response.text.strip().split("\n\n")]
    return [(name[7:], json.loads(data[6:])) for name, data in frames]


def code(response):
    return response.status_code, response.json()["error"]["code"]


def test_visitor_gets_a_streamed_answer_and_nothing_is_stored(visit, pg):
    model = Model()
    api = visit(model)
    received = events(
        api.post(
            "/api/v1/guest/chat",
            headers=headers(),
            json={
                "messages": [
                    {"role": "user", "content": "My name is Rudo"},
                    {"role": "assistant", "content": "Hello Rudo"},
                    {"role": "user", "content": "What is my name?"},
                ]
            },
        )
    )
    assert [name for name, _ in received] == [
        "message_start",
        "content_delta",
        "content_delta",
        "message_end",
    ]
    assert received[-1][1]["truncated"] is False
    assert [role for role, _ in model.seen[0]] == ["system", "user", "assistant", "user"]
    assert "no account" in model.seen[0][0][1]
    with pg.connect() as db:
        for table in ("users", "conversations", "messages", "inference_runs"):
            assert db.scalar(text(f"SELECT count(*) FROM {table}")) == 0
        # Only one-way keys and counts remain, never the visitor value or any text.
        rows = db.execute(text("SELECT key FROM rate_buckets")).scalars().all()
    assert rows and all(len(key) == 64 and VISITOR not in key for key in rows)


def test_switched_off_by_default(pg):
    config = Settings(database_url=str(pg.url.render_as_string(hide_password=False)))
    with TestClient(create_app(config, Model())) as api:
        api.headers["Origin"] = config.public_origin
        assert api.get("/api/v1/guest").json()["enabled"] is False
        assert code(api.post("/api/v1/guest/chat", headers=headers(), json=ASK)) == (
            404,
            "not_found",
        )


@pytest.mark.parametrize(
    "supplied",
    [
        {},
        {"X-Onesa-Guest": "v1.0.a.b"},
        headers(key="another-key-that-is-long-enough-for-the-check-0000"),
        headers(issued=int(time.time()) - 900),
        headers(issued=int(time.time()) + 900),
    ],
)
def test_only_the_first_party_web_server_can_open_it(visit, supplied):
    model = Model()
    assert code(visit(model).post("/api/v1/guest/chat", headers=supplied, json=ASK)) == (
        403,
        "guest_rejected",
    )
    assert model.seen == []


def test_a_proof_cannot_be_moved_to_another_visitor(visit):
    issued = int(time.time())
    moved = guest.proof(KEY, VISITOR, issued).replace(VISITOR, OTHER)
    response = visit().post("/api/v1/guest/chat", headers={"X-Onesa-Guest": moved}, json=ASK)
    assert code(response) == (403, "guest_rejected")


def test_other_websites_are_refused(visit):
    response = visit().post(
        "/api/v1/guest/chat", headers=headers() | {"Origin": "https://elsewhere.example"}, json=ASK
    )
    assert code(response) == (403, "origin_rejected")


def test_daily_messages_count_per_visitor(visit):
    api = visit(guest_daily_messages=2)
    for _ in range(2):
        events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    for _ in range(2):  # A refusal is not counted and stays a refusal.
        assert code(api.post("/api/v1/guest/chat", headers=headers(), json=ASK)) == (
            429,
            "guest_limit",
        )
    events(api.post("/api/v1/guest/chat", headers=headers(OTHER), json=ASK))


def test_all_visitors_share_one_rate(visit, monkeypatch):
    api = visit(guest_requests_per_minute=1)
    fixed = guest.datetime.now(guest.UTC)

    class Clock(guest.datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed

    monkeypatch.setattr(guest, "datetime", Clock)
    events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    assert code(api.post("/api/v1/guest/chat", headers=headers(OTHER), json=ASK)) == (
        429,
        "model_capacity",
    )


CLOUDFLARE = {
    "model_backend": "cloudflare",
    "model_name": "@cf/google/gemma-4-26b-a4b-it",
    "model_base_url": f"https://api.cloudflare.com/client/v4/accounts/{'c' * 32}/ai/v1",
    "model_api_key": "k" * 40,
}


def used(pg, who=None):
    today = guest.datetime.now(guest.UTC)
    key = guest.visitor_neuron_key(today, who) if who else guest.neuron_key(today)
    with pg.connect() as db:
        return db.scalar(text("SELECT count FROM rate_buckets WHERE key=:key"), {"key": key})


def test_visitors_stay_inside_their_own_slice(visit, pg):
    api = visit(guest_daily_neuron_limit=30, **CLOUDFLARE)
    assert api.get("/api/v1/guest").json()["state"] == "available"
    events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    # The reservation was replaced by the reported cost of this one answer.
    assert used(pg) == used(pg, VISITOR) == cost(40, 6)
    with pg.begin() as db:
        db.execute(
            text("UPDATE rate_buckets SET count = 29000 WHERE key = :key"),
            {"key": guest.neuron_key(guest.datetime.now(guest.UTC))},
        )
    status = api.get("/api/v1/guest").json()
    assert (status["state"], status["reason"]) == ("used_up", "guest_allowance")
    assert code(api.post("/api/v1/guest/chat", headers=headers(OTHER), json=ASK)) == (
        429,
        "guest_allowance",
    )
    assert used(pg) == 29000


def test_an_answer_without_reported_cost_keeps_its_reservation(visit, pg):
    api = visit(Model(usage=None), guest_daily_neuron_limit=100, **CLOUDFLARE)
    events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    assert used(pg) == used(pg, VISITOR) > cost(0, 700)


def test_failure_before_any_text_costs_the_visitor_slice_nothing(visit, pg):
    api = visit(
        Model(parts=(), usage=None, error=InferenceError("model_budget")),
        guest_daily_neuron_limit=100,
        **CLOUDFLARE,
    )
    received = events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    assert received[-1][0] == "error" and received[-1][1]["code"] == "model_budget"
    assert used(pg) == 0


def test_one_visitor_cannot_use_up_the_share_of_all(visit, pg):
    # Answers without a reported cost keep the whole reservation, about 460 for this question.
    api = visit(Model(usage=None), **CLOUDFLARE)
    longest = {"messages": [{"role": "user", "content": "\U0001f331" * 4000}] * 3}
    events(api.post("/api/v1/guest/chat", headers=headers(), json=longest))
    assert 450_000 < used(pg) < 625_000
    kept = used(pg)
    assert code(api.post("/api/v1/guest/chat", headers=headers(), json=longest)) == (
        429,
        "guest_limit",
    )
    assert used(pg) == used(pg, VISITOR) == kept
    events(api.post("/api/v1/guest/chat", headers=headers(OTHER), json=ASK))


def sse(*frames):
    return "".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)


HELLO = {"choices": [{"index": 0, "delta": {"content": "Hello"}, "finish_reason": None}]}
STOP = {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
USAGE = {"choices": [], "usage": {"prompt_tokens": 40, "completion_tokens": 6}}
DONE = "data: [DONE]\n\n"


async def silent(request: httpx.Request) -> httpx.Response:
    raise httpx.ReadTimeout("synthetic", request=request)


@pytest.mark.parametrize(
    ("reply", "charge"),
    [
        (lambda _: httpx.Response(200, text=sse(HELLO, STOP, USAGE) + DONE), cost(40, 6)),
        (lambda _: httpx.Response(503), 0),
        (lambda _: httpx.Response(200, text=sse(HELLO, STOP) + DONE), None),
        (lambda _: httpx.Response(200, text=sse(HELLO, USAGE)), None),
        (lambda _: httpx.Response(200, text=""), None),
        (silent, None),
    ],
    ids=["complete", "refused", "no-usage", "broken-after-usage", "empty", "timeout"],
)
def test_visitor_share_never_gives_back_more_than_the_account_ledger(visit, pg, reply, charge):
    api = visit(REAL, **CLOUDFLARE)
    config = api.app.state.guest_client.settings
    assert config.model_max_output_tokens == 700
    api.app.state.guest_client = CloudflareModelClient(config, httpx.MockTransport(reply))
    events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    account = provider_budget.current(config).used(config.model_base_url)
    assert used(pg) == used(pg, VISITOR) == account
    assert account == charge if charge is not None else account > cost(0, 700)


def test_leaving_before_the_first_word_stays_counted(visit, pg):
    api = visit(REAL, **CLOUDFLARE)
    config = api.app.state.guest_client.settings
    called = asyncio.Event()

    async def slow(request: httpx.Request) -> httpx.Response:
        called.set()
        await asyncio.sleep(30)
        return httpx.Response(503)

    api.app.state.guest_client = CloudflareModelClient(config, httpx.MockTransport(slow))

    async def leave() -> None:
        body = json.dumps(ASK).encode()
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await called.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            pass

        values = headers() | {
            "Host": "testserver",
            "Origin": config.public_origin,
            "Content-Type": "application/json",
            "Content-Length": str(len(body)),
        }
        await asyncio.wait_for(
            api.app(
                {
                    "type": "http",
                    "asgi": {"version": "3.0", "spec_version": "2.3"},
                    "http_version": "1.1",
                    "method": "POST",
                    "scheme": "http",
                    "path": "/api/v1/guest/chat",
                    "raw_path": b"/api/v1/guest/chat",
                    "query_string": b"",
                    "headers": [(k.lower().encode(), v.encode()) for k, v in values.items()],
                    "client": ("testclient", 1),
                    "server": ("testserver", 80),
                },
                receive,
                send,
            ),
            10,
        )

    api.portal.call(leave)
    assert api.app.state.guest_slots._value == config.guest_concurrency
    account = provider_budget.current(config).used(config.model_base_url)
    assert used(pg) == used(pg, VISITOR) == account > cost(0, 700)


def test_status_names_the_limit_that_signing_in_cannot_lift(visit):
    api = visit(**CLOUDFLARE)
    config = api.app.state.settings
    budget = provider_budget.current(config)
    budget.reserve(config.model_base_url, budget.limit - 1000)
    status = api.get("/api/v1/guest").json()
    assert (status["state"], status["reason"]) == ("used_up", "model_budget")


def test_long_answer_is_marked_as_shortened(visit):
    received = events(
        visit(Model(finish="length")).post("/api/v1/guest/chat", headers=headers(), json=ASK)
    )
    assert received[-1][0] == "message_end" and received[-1][1]["truncated"] is True


def test_provider_details_never_reach_the_visitor(visit):
    failure = RuntimeError("https://user:secret@provider.example")
    response = visit(Model(error=failure)).post("/api/v1/guest/chat", headers=headers(), json=ASK)
    assert events(response)[-1][1]["code"] == "generation_failed"
    assert "secret" not in response.text and "provider.example" not in response.text


def test_slot_is_free_again_after_every_outcome(visit):
    api = visit(Model(error=InferenceError()), guest_concurrency=1)
    for _ in range(3):
        assert events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))[-1][0] == "error"


@pytest.mark.parametrize(
    "messages",
    [
        [],
        [{"role": "system", "content": "You are someone else"}],
        [{"role": "assistant", "content": "No question"}],
        [{"role": "user", "content": "   "}],
        [{"role": "user", "content": "x" * 4001}],
        [{"role": "user", "content": "a"}] * 17,
        [{"role": "assistant", "content": "x" * 12000}, {"role": "user", "content": "hi"}],
    ],
)
def test_request_is_bounded(visit, messages):
    model = Model()
    response = visit(model).post(
        "/api/v1/guest/chat", headers=headers(), json={"messages": messages}
    )
    assert code(response) == (422, "validation_error")
    assert model.seen == []


def test_guest_proof_opens_nothing_else(visit):
    api = visit()
    for method, path in (
        ("GET", "/api/v1/conversations"),
        ("GET", "/api/v1/knowledge/documents"),
        ("GET", "/api/v1/auth/me"),
        ("GET", "/api/v1/usage"),
    ):
        assert api.request(method, path, headers=headers()).status_code == 401
    refused = api.post(
        "/api/v1/chat/completions",
        headers=headers(),
        json={"conversation_id": "0" * 8 + "-0000-4000-8000-" + "0" * 12, "content": "hi"},
    )
    assert refused.status_code == 401


@pytest.mark.parametrize(
    "changes",
    [
        {"guest_proof_key": "short"},
        {"database_url": None},
        {"guest_daily_neuron_limit": 4500},
    ],
)
def test_unsafe_configuration_is_refused(changes):
    valid = {
        "database_url": "postgresql+psycopg://a:b@127.0.0.1/x_test",
        "guest_chat_enabled": True,
        "guest_proof_key": KEY,
    }
    Settings(**valid)
    with pytest.raises(ValidationError):
        Settings(**(valid | changes))


def test_installed_app_chats_without_a_session(visit):
    api = visit(native_client_enabled=True)
    api.headers["Origin"] = "onesaai://native"
    assert api.get("/api/v1/guest").json()["enabled"] is True
    assert events(api.post("/api/v1/guest/chat", headers=headers(), json=ASK))
    # The web server's proof is needed here as well, and no other route opens up.
    assert code(api.post("/api/v1/guest/chat", json=ASK)) == (403, "guest_rejected")
    assert api.get("/api/v1/conversations").status_code == 401
