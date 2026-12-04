"""Actual agent lifecycle with synthetic persistence/admission and no provider I/O."""

import asyncio
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest

from app import agents, capacity
from app.agent_runtime import TextStats, Tool, ToolRegistry
from app.models import AgentRun, AuthSession, User, now


class Database:
    def __init__(self):
        self.row = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def add(self, row):
        assert isinstance(row, AgentRun)
        self.row = row
        row.status = "running"
        row.created_at = now()

    def get(self, model, identifier):
        assert model is AgentRun and self.row.id == identifier
        return self.row

    def scalar(self, query):
        params = query.compile().params
        assert params["id_1"] == self.row.id
        if "user_id_1" in params:
            assert params["user_id_1"] == self.row.user_id
        assert set(params) <= {"id_1", "user_id_1"}
        return self.row

    def commit(self):
        pass


class Model:
    def __init__(self, *, clock=None):
        self.clock = clock
        self.calls = 0
        self.report_closed = False
        self.report_chunks = 0

    async def stream(self, messages):
        self.calls += 1
        if messages[0].content.startswith("Propose at most 8 tool calls"):
            if self.clock is not None:
                self.clock[0] += 100
            yield '[{"tool":"text_stats","arguments":{"text":"owned synthetic result"}}]'
            return
        try:
            if self.clock is None:
                yield "Grounded report"
            else:
                # Advance a real asyncio loop's monotonic clock instead of
                # waiting minutes or replacing its timeout implementation.
                for _ in range(12):
                    self.clock[0] += 10
                    await asyncio.sleep(0)
                    await asyncio.sleep(0)
                    self.report_chunks += 1
                    yield "Bounded report part. "
        finally:
            self.report_closed = True


def lifecycle_fixture(monkeypatch, model, *, interrupt=None):
    database = Database()
    user = User(id=uuid4(), email="agent-fixture@example.invalid", display_name="Synthetic user")
    auth = (user, AuthSession(id=uuid4(), user_id=user.id))
    settings = SimpleNamespace(model_backend="vllm", generation_timeout=120)
    request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(settings=settings, model_client=model, engine=object())
        ),
        disconnected=False,
    )

    async def disconnected():
        return request.disconnected

    request.is_disconnected = disconnected
    body = agents.RunRequest(goal="Summarize owned tool results", allowed_tools=["text_stats"])

    async def final_tool(arguments):
        if interrupt == "cancel":
            # Use the actual cancellation handler while the final tool is running.
            assert agents.cancel(body.id, database, auth)["status"] == "cancelled"
        elif interrupt == "disconnect":
            request.disconnected = True
        return {"words": 3}

    registry = ToolRegistry()
    registry.register("text_stats", Tool(TextStats, final_tool))
    monkeypatch.setattr(agents, "scoped_registry", lambda *_: registry)
    monkeypatch.setattr(agents, "Session", lambda _: database)
    monkeypatch.setattr(agents, "lock_account", lambda *_: user)
    monkeypatch.setattr(agents, "eligible", lambda *_: None)

    async def threaded(function, *args, **kwargs):
        return function(*args, **kwargs)

    monkeypatch.setattr(agents, "run_in_threadpool", threaded)
    admission = SimpleNamespace(identifier=uuid4(), started=None, reserved=[], checked=[], ended=[])

    def begin(_request, *, model_calls=1):
        admission.started = asyncio.get_running_loop().time()
        admission.reserved.append(model_calls)
        return admission.identifier

    def active(_request, identifier):
        assert identifier == admission.identifier
        elapsed = asyncio.get_running_loop().time() - admission.started
        admission.checked.append(elapsed)
        # Preserve the real lease contract; this fixture does not extend it.
        return elapsed < settings.generation_timeout + 90

    monkeypatch.setattr(capacity, "begin", begin)
    monkeypatch.setattr(capacity, "active", active)
    monkeypatch.setattr(
        capacity, "end", lambda _request, identifier: admission.ended.append(identifier)
    )
    return body, request, database, auth, admission


@pytest.mark.parametrize("interrupt", [None, "cancel", "disconnect"])
def test_final_tool_interruption_prevents_a_new_report_call_and_preserves_results(
    monkeypatch, interrupt
):
    model = Model()
    body, request, database, auth, admission = lifecycle_fixture(
        monkeypatch, model, interrupt=interrupt
    )
    result = asyncio.run(agents.execute(body, request, database, auth))
    assert result["steps"][0] == {
        "tool": "text_stats",
        "status": "completed",
        "result": {"words": 3},
    }
    if interrupt is None:
        assert model.calls == 2
        assert result["status"] == "completed"
        assert result["steps"][1]["tool"] == "work_report"
    else:
        assert model.calls == 1
        assert result["status"] == "cancelled"
        assert len(result["steps"]) == 1
    assert database.row.status == result["status"]
    assert database.row.steps == result["steps"]
    assert admission.reserved == [2]
    assert len(admission.checked) == 1
    assert admission.ended == [admission.identifier]


def test_120_second_operation_deadline_closes_report_before_the_210_second_lease(monkeypatch):
    async def scenario():
        loop = asyncio.get_running_loop()
        clock = [loop.time()]
        model = Model(clock=clock)
        body, request, database, auth, admission = lifecycle_fixture(monkeypatch, model)
        with patch.object(loop, "time", lambda: clock[0]):
            result = await agents.execute(body, request, database, auth)
        assert model.calls == 2
        assert model.report_closed
        assert model.report_chunks == 1
        assert admission.checked == [pytest.approx(120)]
        assert admission.ended == [admission.identifier]
        assert admission.reserved == [2]
        assert result["status"] == "completed"
        assert result["steps"] == [
            {"tool": "text_stats", "status": "completed", "result": {"words": 3}},
            {"status": "failed", "error": "AI report unavailable; tool results are saved"},
        ]
        assert database.row.steps == result["steps"]

    asyncio.run(scenario())
