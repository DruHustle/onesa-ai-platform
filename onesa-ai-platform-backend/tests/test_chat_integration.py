from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.chat import CONTINUE_REQUESTS, CONVERSATION_INSTRUCTION, TRUNCATED_CONVERSATION_NOTICE
from app.inference import InferenceError, MockModelClient
from app.models import AuthSession, Conversation, InferenceRun, Message, User, now
from tests.conftest import signup


def new(api: TestClient) -> str:
    response = api.post("/api/v1/conversations", json={"title": "My chat"})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def test_auth_csrf_rotation_logout(api: TestClient, pg: Engine) -> None:
    signup(api)
    token = api.cookies["onesa_session"]
    assert api.get("/api/v1/auth/me").status_code == 200
    with Session(pg) as db:
        row = db.scalar(select(AuthSession))
        assert row is not None and row.token_hash != token
        user = db.scalar(select(User))
        assert user is not None and user.password_hash.startswith("$argon2id$")
    api.headers.pop("X-CSRF-Token")
    assert api.post("/api/v1/conversations", json={}).status_code == 403
    api.headers["X-CSRF-Token"] = api.cookies["onesa_csrf"]
    assert api.post("/api/v1/auth/refresh").status_code == 200
    assert token != api.cookies["onesa_session"]
    api.headers["X-CSRF-Token"] = api.cookies["onesa_csrf"]
    assert api.post("/api/v1/auth/logout").status_code == 204
    assert api.get("/api/v1/auth/me").status_code == 401
    api.cookies.set("onesa_session", token)
    assert api.get("/api/v1/auth/me").status_code == 401


def test_login_and_expiry(api: TestClient, pg: Engine) -> None:
    signup(api)
    assert api.post("/api/v1/auth/logout").status_code == 204
    data = {"email": "USER@example.com", "password": "wrong-password-123"}
    assert api.post("/api/v1/auth/login", json=data).status_code == 401
    data["password"] = "correct-horse-123!"
    assert api.post("/api/v1/auth/login", json=data).status_code == 200
    with Session(pg) as db:
        for row in db.scalars(select(AuthSession)):
            row.expires_at = now() - timedelta(seconds=1)
        db.commit()
    assert api.get("/api/v1/auth/me").status_code == 401


def test_origin_and_rate_limit(api: TestClient, fixed_auth_window) -> None:
    data = {"email": "nobody@example.com", "password": "wrong-password-123"}
    api.headers["Origin"] = "https://attacker.invalid"
    assert api.post("/api/v1/auth/login", json=data).status_code == 403
    api.headers["Origin"] = "http://localhost:3000"
    api.app.state.settings.auth_rate_limit = 1
    assert api.post("/api/v1/auth/login", json=data).status_code == 401
    assert api.post("/api/v1/auth/login", json=data).status_code == 429


def test_chat_persistence_crud_and_ownership(api: TestClient, pg: Engine) -> None:
    signup(api)
    identifier = new(api)
    payload = {"conversation_id": identifier, "content": "Mhoro 🌍"}
    response = api.post("/api/v1/chat/completions", json=payload)
    assert response.status_code == 200
    assert "event: message_start" in response.text and "event: message_end" in response.text
    assert "event: content_delta" in response.text
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [m["sequence"] for m in history] == [1, 2]
    assert history[1]["content"]["text"].endswith("Mhoro 🌍")
    payload.update(content="Second turn", stream=False)
    assert api.post("/api/v1/chat/completions", json=payload).json()["message_id"]
    assert (
        api.patch(f"/api/v1/conversations/{identifier}", json={"title": "Renamed"}).status_code
        == 200
    )
    assert api.get("/api/v1/conversations?limit=1").json()["total"] == 1
    owner_cookies = dict(api.cookies)
    signup(api, "other@example.com")
    assert api.get(f"/api/v1/conversations/{identifier}").status_code == 404
    assert api.post("/api/v1/chat/completions", json=payload).status_code == 404
    assert api.get("/api/v1/conversations").json()["items"] == []
    api.cookies.clear()
    api.cookies.update(owner_cookies)
    api.headers["X-CSRF-Token"] = api.cookies["onesa_csrf"]
    assert api.delete(f"/api/v1/conversations/{identifier}").status_code == 204
    with Session(pg) as db:
        assert db.scalar(select(func.count()).select_from(Message)) == 0
        assert db.scalar(select(func.count()).select_from(InferenceRun)) == 0


def test_model_failure_keeps_user_but_not_partial_assistant(api: TestClient, pg: Engine) -> None:
    class Broken(MockModelClient):
        async def stream(self, messages):
            yield "partial"
            raise RuntimeError("private-url/secret")

    signup(api)
    identifier = new(api)
    api.app.state.model_client = Broken()
    response = api.post(
        "/api/v1/chat/completions", json={"conversation_id": identifier, "content": "Hello"}
    )
    assert "event: error" in response.text and "event: message_end" not in response.text
    assert "secret" not in response.text
    with Session(pg) as db:
        assert db.scalar(select(func.count()).select_from(Message)) == 1
        run = db.scalar(select(InferenceRun))
        assert run is not None and run.status == "failed"
        row = db.get(Conversation, UUID(identifier))
        assert row is not None and row.active_run_id is None


@pytest.mark.parametrize("empty", [False, True])
def test_failed_chat_reports_safe_reason_and_releases_lease(api, pg, empty):
    import json

    class Broken(MockModelClient):
        async def stream(self, messages):
            if empty:
                return
            yield "partial"
            raise InferenceError(
                "generation_failed", reason="provider_stream_error", provider_error_code=3040
            )

    signup(api)
    identifier = new(api)
    api.app.state.model_client = Broken()
    response = api.post(
        "/api/v1/chat/completions", json={"conversation_id": identifier, "content": "Synthetic"}
    )
    error_frame = next(
        frame for frame in response.text.split("\n\n") if frame.startswith("event: error")
    )
    error = json.loads(error_frame.split("data: ", 1)[1])
    assert error["code"] == "generation_failed"
    assert error["message"] == "Response interrupted; retry"
    assert error["failure_reason"] == ("empty_model_response" if empty else "provider_stream_error")
    assert error.get("provider_error_code") == (None if empty else 3040)
    assert "event: message_end" not in response.text
    with Session(pg) as db:
        assert db.scalar(select(func.count()).select_from(Message)) == 1
        assert db.scalar(select(InferenceRun)).status == "failed"
        assert db.get(Conversation, UUID(identifier)).active_run_id is None


def answering(*replies):
    """A provider that sends each (text, finish reason) pair in turn and keeps its requests."""
    import json

    import httpx

    from app.config import Settings
    from app.inference import VLLMModelClient

    asked, remaining = [], list(replies)

    def provider(request):
        assert request.url.path == "/v1/chat/completions"
        asked.append(json.loads(request.content)["messages"])
        text, reason = remaining.pop(0)
        frame = {"choices": [{"delta": {"content": text}, "finish_reason": reason}]}
        return httpx.Response(200, text="data: " + json.dumps(frame) + "\n\ndata: [DONE]\n\n")

    settings = Settings(model_backend="vllm", model_base_url="https://provider.example.test/v1")
    return VLLMModelClient(settings, httpx.MockTransport(provider)), asked


@pytest.mark.parametrize("stream", [False, True])
def test_an_answer_at_its_length_limit_is_kept_marked_and_can_be_continued(api, pg, stream):
    import json

    signup(api)
    identifier = new(api)
    api.app.state.model_client, asked = answering(
        ("The first half of a long", "length"), (" answer, now complete.", "stop")
    )
    body = {"conversation_id": identifier, "content": "Write a long answer", "stream": stream}

    def send(content):
        response = api.post("/api/v1/chat/completions", json=body | {"content": content})
        assert response.status_code == 200 and "event: error" not in response.text
        if not stream:
            return response.json()
        last = response.text.strip().split("\n\n")[-1]
        assert last.startswith("event: message_end")
        return json.loads(last.split("data: ", 1)[1])

    shortened = send("Write a long answer")
    assert shortened["truncated"] is True and shortened["message_id"]
    saved = api.get(f"/api/v1/conversations/{identifier}").json()["messages"][-1]
    assert (saved["role"], saved["status"]) == ("assistant", "completed")
    assert saved["id"] == shortened["message_id"]
    assert saved["content"]["text"] == "The first half of a long"
    assert saved["content"]["truncated"] is True
    with Session(pg) as db:
        assert db.scalar(select(InferenceRun)).status == "completed"
        assert db.get(Conversation, UUID(identifier)).active_run_id is None
    exported = api.post("/api/v1/account/export", json={"current_password": "correct-horse-123!"})
    assert exported.json()["conversations"][0]["messages"][-1]["content"]["truncated"] is True

    # Continuing is an ordinary question: the model receives the kept text and goes on.
    assert send(CONTINUE_REQUESTS[0])["truncated"] is False
    assert [item["content"] for item in asked[1][1:]] == [
        "Write a long answer",
        "The first half of a long",
        CONTINUE_REQUESTS[0],
    ]
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [item["role"] for item in history] == ["user", "assistant", "user", "assistant"]
    assert "truncated" not in history[-1]["content"]


@pytest.mark.parametrize("text", ["", " \n"])
def test_a_length_limit_without_text_still_fails(api, pg, text):
    signup(api)
    identifier = new(api)
    api.app.state.model_client, _ = answering((text, "length"))
    response = api.post(
        "/api/v1/chat/completions", json={"conversation_id": identifier, "content": "Synthetic"}
    )
    assert "empty_model_response" in response.text and "event: message_end" not in response.text
    with Session(pg) as db:
        assert [m.role for m in db.scalars(select(Message))] == ["user"]
        assert db.scalar(select(InferenceRun)).status == "failed"


def test_continuing_repeats_the_document_search_of_the_shortened_answer(api, monkeypatch):
    from app import chat

    def upload(name, text):
        files = {"file": (name, text.encode(), "text/plain")}
        return api.post("/api/v1/knowledge/documents", files=files).json()["id"]

    searches = []
    retrieve = chat.retrieve

    def watched(body, *rest):
        searches.append((body.query, {str(identifier) for identifier in body.document_ids}))
        return retrieve(body, *rest)

    def send(content, *documents):
        response = api.post(
            "/api/v1/chat/completions",
            json={
                "conversation_id": identifier,
                "content": content,
                "document_ids": documents,
                "stream": False,
            },
        )
        assert response.status_code == 200, response.text
        return {source["title"] for source in response.json()["sources"]}

    monkeypatch.setattr(chat, "retrieve", watched)
    signup(api)
    identifier = new(api)
    guide = upload("guide.txt", "Harare is the capital of Zimbabwe.")
    atlas = upload("atlas.txt", "Harare lies in Zimbabwe, a country in Africa.")
    api.app.state.model_client, asked = answering(
        *[("Part", "length")] * 3, ("Last part", "stop"), *[("Done", "stop")] * 2
    )
    question = "Tell me about Harare, Zimbabwe"
    assert send(question, guide, atlas) == {"guide.txt", "atlas.txt"}
    # The question is searched again, also after another "Continue", and not the word itself.
    assert send(CONTINUE_REQUESTS[1]) == {"guide.txt", "atlas.txt"}
    assert send(CONTINUE_REQUESTS[0]) == {"guide.txt", "atlas.txt"}
    # A document deleted in between is left out: neither an error nor its saved text.
    assert api.delete(f"/api/v1/knowledge/documents/{atlas}").status_code == 204
    assert send(CONTINUE_REQUESTS[0]) == {"guide.txt"}
    assert "a country in Africa" not in str(asked[-1])
    assert searches == [(question, {guide, atlas})] * 3 + [(question, {guide})]
    # After a complete answer these words, like all others, search only chosen documents.
    assert send(CONTINUE_REQUESTS[0]) == set() and len(searches) == 4
    send(CONTINUE_REQUESTS[0], guide)
    assert searches[-1] == (CONTINUE_REQUESTS[0], {guide})


@pytest.mark.parametrize("reason", ["content_filter", "tool_calls", "function_call"])
@pytest.mark.parametrize("stream", [False, True])
def test_provider_incomplete_finish_is_not_saved_and_can_retry(api, pg, reason, stream):
    """A terminal SSE frame with incomplete finish must not commit partial history."""
    signup(api)
    identifier = new(api)

    api.app.state.model_client, _ = answering(("partial", reason))
    response = api.post(
        "/api/v1/chat/completions",
        json={"conversation_id": identifier, "content": "Synthetic prompt", "stream": stream},
    )
    if stream:
        assert response.status_code == 200
        assert "event: error" in response.text
        assert "event: message_end" not in response.text
        assert "incomplete_response" in response.text
    else:
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "generation_failed"
    with Session(pg) as db:
        assert [m.role for m in db.scalars(select(Message).order_by(Message.sequence))] == ["user"]
        assert db.scalar(select(InferenceRun)).status == "failed"
        assert db.get(Conversation, UUID(identifier)).active_run_id is None

    api.app.state.model_client = MockModelClient()
    retry = api.post(
        "/api/v1/chat/completions",
        json={"conversation_id": identifier, "content": "Please retry", "stream": False},
    )
    assert retry.status_code == 200
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [item["role"] for item in history] == ["user", "user", "assistant"]


def test_long_history_bounds_database_read_and_preserves_context_order(api, pg):
    from sqlalchemy import event

    signup(api)
    identifier = new(api)
    with Session(pg) as db:
        db.add_all(
            Message(
                conversation_id=UUID(identifier),
                role="user" if sequence % 2 else "assistant",
                content={"text": f"turn-{sequence}"},
                sequence=sequence,
            )
            for sequence in range(1, 76)
        )
        db.commit()
    context = []
    bounded_queries = []

    class Capture(MockModelClient):
        async def stream(self, messages):
            context.extend(messages)
            yield "Synthetic response"

    def observe(_conn, _cursor, statement, parameters, _context, _executemany):
        if "FROM messages" in statement and "ORDER BY messages.sequence DESC" in statement:
            bounded_queries.append((statement, parameters))

    api.app.state.model_client = Capture()
    event.listen(api.app.state.engine, "before_cursor_execute", observe)
    try:
        response = api.post(
            "/api/v1/chat/completions",
            json={"conversation_id": identifier, "content": "Next", "stream": False},
        )
        assert response.status_code == 200
    finally:
        event.remove(api.app.state.engine, "before_cursor_execute", observe)
    assert [message.content for message in context] == [
        CONVERSATION_INSTRUCTION,
        TRUNCATED_CONVERSATION_NOTICE,
        *[f"turn-{sequence}" for sequence in range(46, 76)],
        "Next",
    ]
    assert context[0].role == "system"
    assert len(bounded_queries) == 1 and "LIMIT" in bounded_queries[0][0]
    assert 31 in bounded_queries[0][1].values()
    assert "Earlier user messages remain available" not in CONVERSATION_INSTRUCTION
    assert "cannot see it in the available history" in CONVERSATION_INSTRUCTION
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [item["sequence"] for item in history] == list(range(1, 78))


def test_long_saved_assistant_answer_can_be_followed_up_without_losing_history(api):
    from app.inference import MAX_MODEL_MESSAGE_CHARS

    signup(api)
    identifier = new(api)
    old_answer = "Initial answer: " + "x" * 40000 + " PRESERVED-TAIL"
    with Session(api.app.state.engine) as db:
        db.add_all(
            [
                Message(
                    conversation_id=UUID(identifier),
                    role="user",
                    content={"text": "First"},
                    sequence=1,
                ),
                Message(
                    conversation_id=UUID(identifier),
                    role="assistant",
                    content={"text": old_answer},
                    sequence=2,
                ),
            ]
        )
        db.commit()

    captured = []

    class Capture(MockModelClient):
        async def stream(self, messages):
            captured.extend(messages)
            yield "A follow-up answer"

    api.app.state.model_client = Capture()
    response = api.post(
        "/api/v1/chat/completions",
        json={"conversation_id": identifier, "content": "Please continue", "stream": False},
    )
    assert response.status_code == 200
    assert [message.role for message in captured] == ["system", "user", "assistant", "user"]
    prior = captured[2].content
    assert len(prior) == MAX_MODEL_MESSAGE_CHARS
    assert prior.startswith("[Earlier part of this saved message omitted from model context.]")
    assert prior.endswith(" PRESERVED-TAIL")
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert history[1]["content"]["text"] == old_answer
    assert history[-1]["content"]["text"] == "A follow-up answer"


def test_each_turn_receives_supplied_context_without_persisting_system_instruction(api):
    signup(api)
    identifier = new(api)
    requests = []

    class Capture(MockModelClient):
        async def stream(self, messages):
            requests.append([(message.role, message.content) for message in messages])
            yield "Acknowledged."

    api.app.state.model_client = Capture()
    for content in ["Remember the orchard name: Alder.", "Which orchard did I name?"]:
        response = api.post(
            "/api/v1/chat/completions",
            json={"conversation_id": identifier, "content": content, "stream": False},
        )
        assert response.status_code == 200
    assert requests == [
        [("system", CONVERSATION_INSTRUCTION), ("user", "Remember the orchard name: Alder.")],
        [
            ("system", CONVERSATION_INSTRUCTION),
            ("user", "Remember the orchard name: Alder."),
            ("assistant", "Acknowledged."),
            ("user", "Which orchard did I name?"),
        ],
    ]
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [item["role"] for item in history] == ["user", "assistant", "user", "assistant"]
    assert all(item["content"]["text"] != CONVERSATION_INSTRUCTION for item in history)


@pytest.mark.parametrize("stream", [False, True])
def test_persisted_history_reaches_native_cloudflare_request(api, stream):
    """Protocol regression only: the synthetic response is not hosted model acceptance."""
    import json
    import secrets

    import httpx

    from app.config import Settings
    from app.inference import CloudflareModelClient

    signup(api)
    identifier = new(api)
    code = "ORCHARD-00" + secrets.token_hex(8)
    first = "Remember this orchard reference: " + code
    followup = "Which orchard reference did I provide?"
    captured = []

    def provider(request):
        assert request.url.path.endswith("/ai/run/@cf/google/gemma-4-26b-a4b-it")
        captured.append(json.loads(request.content))
        content = "Acknowledged." if len(captured) == 1 else code
        return httpx.Response(
            200,
            text="data: "
            + json.dumps({"choices": [{"delta": {"content": content}}]})
            + "\n\ndata: [DONE]\n\n",
        )

    config = Settings(
        model_backend="cloudflare",
        model_name="@cf/google/gemma-4-26b-a4b-it",
        model_base_url="https://api.cloudflare.com/client/v4/accounts/" + "a" * 32 + "/ai/v1",
        model_api_key=secrets.token_hex(24),
    )
    api.app.state.model_client = CloudflareModelClient(config, httpx.MockTransport(provider))
    for content in [first, followup]:
        response = api.post(
            "/api/v1/chat/completions",
            json={"conversation_id": identifier, "content": content, "stream": stream},
        )
        assert response.status_code == 200
        if stream:
            assert "event: message_end" in response.text
        else:
            assert response.json()["message_id"]
    assert len(captured) == 2
    assert captured[1]["messages"] == [
        {"role": "system", "content": CONVERSATION_INSTRUCTION},
        {"role": "user", "content": first},
        {"role": "assistant", "content": "Acknowledged."},
        {"role": "user", "content": followup},
    ]
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert [message["content"]["text"] for message in history] == [
        first,
        "Acknowledged.",
        followup,
        code,
    ]


def test_busy_and_expired_lease_recovery(api: TestClient, pg: Engine) -> None:
    signup(api)
    identifier = new(api)
    with Session(pg) as db:
        row = db.get(Conversation, UUID(identifier))
        assert row is not None
        row.active_run_id = uuid4()
        row.lease_until = now() + timedelta(seconds=60)
        db.commit()
    payload = {"conversation_id": identifier, "content": "Hello", "stream": False}
    assert api.post("/api/v1/chat/completions", json=payload).status_code == 409
    with Session(pg) as db:
        row = db.get(Conversation, UUID(identifier))
        assert row is not None
        row.lease_until = now() - timedelta(seconds=1)
        db.commit()
    assert api.post("/api/v1/chat/completions", json=payload).status_code == 200


def test_database_constraints(api: TestClient, pg: Engine) -> None:
    signup(api)
    identifier = new(api)
    with Session(pg) as db:
        db.add(
            Message(
                conversation_id=UUID(identifier), role="user", content={"text": "Hi"}, sequence=1
            )
        )
        db.commit()
        db.add(
            Message(
                conversation_id=UUID(identifier), role="user", content={"text": "Race"}, sequence=1
            )
        )
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()
        db.add(
            Message(conversation_id=uuid4(), role="user", content={"text": "No parent"}, sequence=1)
        )
        with pytest.raises(IntegrityError):
            db.commit()


def test_validation_does_not_echo_password(api: TestClient) -> None:
    response = api.post("/api/v1/auth/register", json={"password": "secret"})
    assert response.status_code == 422 and "secret" not in response.text


def test_concurrent_generation_is_serialized(api: TestClient) -> None:
    import asyncio
    import threading
    from concurrent.futures import ThreadPoolExecutor

    started = threading.Event()
    release = threading.Event()

    class Slow(MockModelClient):
        async def stream(self, messages):
            started.set()
            assert await asyncio.to_thread(release.wait, 10), (
                "Concurrent request did not release generation"
            )
            yield "Complete response"

    signup(api)
    identifier = new(api)
    api.app.state.model_client = Slow()
    body = {"conversation_id": identifier, "content": "First", "stream": False}
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(api.post, "/api/v1/chat/completions", json=body)
        try:
            assert started.wait(timeout=5)
            assert api.post("/api/v1/chat/completions", json=body).status_code == 409
        finally:
            release.set()
        assert future.result(timeout=5).status_code == 200


def test_network_disconnect_cancels_without_partial_assistant(api: TestClient, pg: Engine) -> None:
    import asyncio
    import socket
    import threading
    import time

    import httpx
    import uvicorn

    class Slow(MockModelClient):
        async def stream(self, messages):
            yield "partial"
            await asyncio.sleep(10)
            yield "should not complete"

    signup(api)
    identifier = new(api)
    api.app.state.model_client = Slow()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(api.app, log_level="critical", access_log=False))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 3
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.01)
    assert server.started
    try:
        with httpx.Client(
            base_url=f"http://127.0.0.1:{port}",
            trust_env=False,
            cookies=dict(api.cookies),
            headers={"Origin": "http://localhost:3000", "X-CSRF-Token": api.cookies["onesa_csrf"]},
        ) as client:
            with client.stream(
                "POST",
                "/api/v1/chat/completions",
                json={"conversation_id": identifier, "content": "Stop generation"},
            ) as response:
                assert response.status_code == 200
                for line in response.iter_lines():
                    if line.startswith("event: content_delta"):
                        break
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with Session(pg) as db:
                run = db.scalar(select(InferenceRun))
                if run and run.status == "cancelled":
                    assert db.scalar(select(func.count()).select_from(Message)) == 1
                    break
            time.sleep(0.02)
        else:
            pytest.fail("Disconnected generation did not release its lease")
    finally:
        server.should_exit = True
        thread.join(timeout=3)
        listener.close()


def test_real_adapter_metadata_usage_and_recovery(api: TestClient, pg: Engine) -> None:
    import json

    import httpx

    from app.inference import OllamaModelClient

    available = True

    def handler(request: httpx.Request) -> httpx.Response:
        if not available:
            return httpx.Response(404, json={"error": "secret-internal-host"})
        assert json.loads(request.content)["messages"][-1]["role"] == "user"
        return httpx.Response(
            200,
            text='data: {"choices":[{"delta":{"content":"Generated fixture"}}]}\n\n'
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n'
            "data: [DONE]\n\n",
        )

    signup(api)
    api.app.state.settings.model_backend = "ollama"
    api.app.state.settings.model_base_url = "https://model.example.invalid/v1"
    api.app.state.settings.model_name = "test-model"
    api.app.state.model_client = OllamaModelClient(
        api.app.state.settings, httpx.MockTransport(handler)
    )
    identifier = new(api)
    payload = {"conversation_id": identifier, "content": "Hi", "stream": False}
    response = api.post("/api/v1/chat/completions", json=payload)
    assert response.status_code == 200
    assert response.json()["model"]["backend"] == "ollama"
    assert response.json()["metrics"]["output_tokens"] == 2
    with Session(pg) as db:
        run = db.scalar(select(InferenceRun))
        assert run.input_tokens == 10 and run.output_tokens == 2
    available = False
    response = api.post("/api/v1/chat/completions", json=payload)
    assert response.status_code == 503 and "secret" not in response.text
    assert response.json()["error"]["code"] == "model_not_available"
    available = True
    assert api.post("/api/v1/chat/completions", json=payload).status_code == 200
    history = api.get(f"/api/v1/conversations/{identifier}").json()["messages"]
    assert len(history) == 5
    assert history[-1]["content"]["inference"]["model"]["model_identifier"] == "test-model"


def test_provider_sse_parser_bounds_unterminated_lines_and_preserves_split_utf8():
    import asyncio

    import app.inference as inference

    class Chunks:
        def __init__(self, *values):
            self.values = values

        async def aiter_bytes(self):
            for value in self.values:
                yield value

    async def collect(response):
        return [line async for line in inference.bounded_sse_lines(response)]

    assert asyncio.run(collect(Chunks(b'data: {"text":"caf', b"\xc3", b'\xa9"}\r', b"\n\r\n"))) == [
        'data: {"text":"café"}',
        "",
    ]
    assert asyncio.run(collect(Chunks(b"data: first\rdata: second\r"))) == [
        "data: first",
        "data: second",
    ]

    oversized = Chunks(b"x" * inference.MAX_SSE_LINE_BYTES, b"x")
    with pytest.raises(inference.InferenceError) as failure:
        asyncio.run(collect(oversized))
    assert failure.value.code == "invalid_inference_response"

    malformed = Chunks(b"data: \xff\n")
    with pytest.raises(InferenceError) as failure:
        asyncio.run(collect(malformed))
    assert failure.value.reason == "invalid_stream_utf8"
