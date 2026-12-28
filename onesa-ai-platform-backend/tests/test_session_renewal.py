"""Long sign-ins against a realistic Auth0 stand-in and a real PostgreSQL database."""

import asyncio
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlencode, urlsplit
from uuid import UUID, uuid4

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient
from sqlalchemy import func, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app import chat, identity_renewal, managed_oidc, onesa_identity, twins
from app.auth import authenticated, digest
from app.config import Settings
from app.errors import fail
from app.inference import MockModelClient
from app.main import create_app
from app.models import (
    AuthSession,
    IdentitySession,
    IdentityTransaction,
    Message,
    NativeSession,
    User,
    now,
)
from tests import auth0 as fake
from tests.test_native_auth import exchange as phone_sign_in

MINUTE, HOUR, DAY = 60, 3600, 86400
ME = "/api/v1/auth/me"


class World:
    """The application, its database and the identity provider, with a clock to move."""

    def __init__(self, pg, monkeypatch):
        self.pg, self.auth0 = pg, fake.Auth0()
        self.key = Fernet.generate_key()
        self.answers: list[str] = []
        self.applications: list[TestClient] = []
        monkeypatch.setattr(onesa_identity, "http_client", self.auth0.client)
        monkeypatch.setattr(managed_oidc, "http_client", self.auth0.client)
        plain = Settings(
            database_url=pg.url.render_as_string(hide_password=False),
            environment="test",
            native_client_enabled=True,
            auth_rate_limit=1000,
        )
        self.settings = plain.model_copy(
            update={
                "identity_enabled": True,
                "identity_browser_logout_enabled": True,
                "identity_issuer": fake.ISSUER,
                "identity_client_id": fake.CLIENT_ID,
                "identity_client_secret": fake.CLIENT_SECRET,
                "identity_audience": fake.AUDIENCE,
                "identity_public_jwks": fake.public_jwks(),
                "identity_mapping_issuer": "https://legacy.example.test/api/v1/identity",
                "identity_account_url": "https://account.example.test/account",
                "identity_callback_url": plain.public_origin + "/api/v1/auth/onesa/callback",
                "identity_encryption_key": self.key.decode(),
            }
        )
        self.api = self.instance()

    def instance(self) -> TestClient:
        """Another copy of the application, as during a release."""
        client = TestClient(create_app(self.settings))
        client.__enter__()
        self.applications.append(client)
        return self.watch(client)

    def close(self) -> None:
        for client in self.applications:
            client.__exit__(None, None, None)

    def watch(self, client: TestClient) -> TestClient:
        def keep(response: httpx.Response) -> None:
            response.read()
            self.answers.append(str(response.headers) + response.text)

        client.event_hooks["response"].append(keep)
        client.headers["origin"] = self.settings.public_origin
        return client

    def browser(self, app=None) -> TestClient:
        return self.watch(TestClient((app or self.api).app))

    def copy(self, client: TestClient, app=None) -> TestClient:
        """The same browser session, sent to another instance or from another thread."""
        other = self.browser(app)
        other.cookies.update(dict(client.cookies))
        other.headers.update(
            {k: v for k, v in client.headers.items() if k in {"authorization", "origin"}}
        )
        if "x-csrf-token" in client.headers:
            other.headers["x-csrf-token"] = client.headers["x-csrf-token"]
        return other

    def begin(self, client: TestClient, *, confirm: bool = False) -> str:
        response = client.post("/api/v1/auth/onesa/start", json={"reauthenticate": confirm})
        assert response.status_code == 200, response.text
        return response.json()["authorize_url"]

    def finish(self, client: TestClient, state: str, code: str) -> httpx.Response:
        response = client.get(
            "/api/v1/auth/onesa/callback",
            params={"state": state, "code": code},
            follow_redirects=False,
        )
        if "onesa_csrf" in client.cookies:
            client.headers["x-csrf-token"] = client.cookies["onesa_csrf"]
        return response

    def sign_in(self, person, client=None, *, confirm=False, **answers) -> TestClient:
        client = client or self.browser()
        url = self.begin(client, confirm=confirm)
        response = self.finish(client, *self.auth0.approve(url, person, **answers))
        assert (response.status_code, response.headers["location"]) == (303, "/"), response.text
        return client

    def phone(self, browser: TestClient) -> tuple[TestClient, dict]:
        mobile, result, _ = phone_sign_in(browser)
        return self.watch_phone(mobile), result

    def watch_phone(self, mobile: TestClient) -> TestClient:
        origin = mobile.headers["origin"]
        self.watch(mobile)
        mobile.headers["origin"] = origin
        return mobile

    def opened(self, row: IdentitySession) -> dict:
        return json.loads(Fernet(self.key).decrypt(row.encrypted_token.encode()))

    def stored(self) -> list[dict]:
        with Session(self.pg) as db:
            return [self.opened(row) for row in db.scalars(select(IdentitySession))]

    def session(self, client: TestClient) -> AuthSession:
        with Session(self.pg) as db:
            row = db.scalar(
                select(AuthSession).where(
                    AuthSession.token_hash == digest(client.cookies["onesa_session"])
                )
            )
            assert row is not None
            return row

    def lasts(self, client: TestClient) -> float:
        return (self.session(client).expires_at - now()).total_seconds()

    def pass_time(self, seconds: int) -> None:
        """Let time pass by moving everything that was recorded into the past."""

        def earlier(token: str) -> str:
            claims = fake.unsigned(token)
            for name in ("iat", "exp", "auth_time", managed_oidc.NS + "mfa_time"):
                if claims.get(name):
                    claims[name] -= seconds
            self.auth0.secrets.add(aged := fake.signed(claims))
            return aged

        past = timedelta(seconds=seconds)
        with Session(self.pg) as db:
            db.execute(
                update(AuthSession).values(
                    expires_at=AuthSession.expires_at - past,
                    created_at=AuthSession.created_at - past,
                )
            )
            for row in db.scalars(select(IdentitySession)):
                pack = self.opened(row)
                for name in ("access_token", "id_token"):
                    pack[name] = earlier(pack[name])
                if "confirmed" in pack:
                    pack["confirmed"]["at"] -= seconds
                row.encrypted_token = Fernet(self.key).encrypt(json.dumps(pack).encode()).decode()
            db.commit()
        for family in self.auth0.families:
            family.password_time -= seconds
            family.code_time -= seconds if family.code_time else 0


@pytest.fixture
def world(pg, monkeypatch, caplog):
    with pg.begin() as connection:
        connection.execute(text("TRUNCATE users, rate_buckets CASCADE"))
        connection.execute(text("TRUNCATE native_auth_requests, identity_transactions"))
    result = World(pg, monkeypatch)
    yield result
    result.close()
    # True for every test here: no token reaches a browser, the phone app or a log line.
    logs = "".join(record.getMessage() for record in caplog.get_records("call"))
    for secret in result.auth0.secrets:
        assert secret not in logs
        assert not any(secret in answer for answer in result.answers)


@pytest.fixture
def user():
    return fake.Person("user@example.com")


@pytest.fixture
def admin():
    return fake.Person("admin@example.com", "administrator")


# How long a sign-in lasts.


def test_real_shaped_tokens_sign_in_and_last_thirty_days(world, user):
    browser = world.sign_in(user)
    access = fake.unsigned(world.stored()[0]["access_token"])
    assert access["aud"] == [fake.AUDIENCE, fake.USERINFO]
    assert browser.get(ME).json()["email"] == user.email
    assert world.auth0.renewals == 0
    assert 30 * DAY - 30 < world.lasts(browser) <= 30 * DAY
    # The cookies end with the session, not with the five-minute access token.
    for cookie in browser.cookies.jar:
        if cookie.name in {"onesa_session", "onesa_csrf"}:
            assert 30 * DAY - 30 < cookie.expires - time.time() <= 30 * DAY + 5

    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == 200
    assert world.auth0.renewals == 1

    world.pass_time(29 * DAY - 5 * MINUTE)
    assert browser.get(ME).status_code == 200
    assert world.auth0.renewals == 2

    world.pass_time(DAY)
    ended = browser.get(ME)
    assert (ended.status_code, ended.json()["error"]["code"]) == (401, "unauthorized")
    assert world.auth0.renewals == 2, "a renewal never extends the absolute end"


def test_session_length_follows_the_setting(world, user):
    world.api.app.state.settings.identity_session_days = 2
    browser = world.sign_in(user)
    assert 2 * DAY - 30 < world.lasts(browser) <= 2 * DAY
    world.pass_time(DAY)
    assert browser.get(ME).status_code == 200
    world.pass_time(DAY)
    assert browser.get(ME).status_code == 401


def test_administrator_is_over_eight_hours_after_the_code(world, admin):
    # The code may be older than this sign-in: the eight hours count from the code.
    browser = world.sign_in(admin, code_age=HOUR)
    assert browser.get(ME).json()["administrator"] is True
    assert 7 * HOUR - 30 < world.lasts(browser) <= 7 * HOUR
    world.pass_time(6 * HOUR + 50 * MINUTE)
    assert browser.get(ME).json()["administrator"] is True
    world.pass_time(10 * MINUTE)
    assert browser.get(ME).status_code == 401


def test_an_administrators_renewals_name_the_session_for_eight_hours(world, admin):
    browser = world.sign_in(admin)
    phone, _ = world.phone(browser)
    first = world.auth0.family(admin).session
    ends = world.session(browser).expires_at
    for turn in range(1, 4):
        world.pass_time(5 * MINUTE)
        # Either of them may renew; the other takes over what was stored.
        assert (phone if turn % 2 else browser).get(ME).status_code == 200
        assert browser.get(ME).json()["administrator"] is True and phone.get(ME).status_code == 200
        assert len(world.auth0.forms) == turn
        assert world.auth0.forms[-1]["onesa_session"] == first
        assert [pack["session"] for pack in world.stored()] == [first, first]
    assert world.session(browser).expires_at == ends - timedelta(minutes=15), "never extended"
    # Confirming is a new sign-in. The renewals after it name that one, the phone's the old one.
    world.sign_in(admin, browser, confirm=True)
    second = world.auth0.family(admin).session
    assert second != first
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 200
    assert [form["onesa_session"] for form in world.auth0.forms[-2:]] == [second, first]
    world.pass_time(7 * HOUR + 40 * MINUTE)
    assert phone.get(ME).status_code == 401, "eight hours after the first code"
    assert browser.get(ME).status_code == 200
    world.pass_time(20 * MINUTE)
    assert browser.get(ME).status_code == 401


def test_an_administrator_whose_session_was_not_named_signs_in_again(world, admin):
    world.auth0.names_session = False
    browser = world.sign_in(admin)
    assert browser.get(ME).json()["administrator"] is True
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == 401
    assert "onesa_session" not in world.auth0.forms[-1] and world.stored() == []


def test_an_ordinary_renewal_sends_what_it_always_sent(world, user):
    browser = world.sign_in(user, code=True)
    token = world.auth0.family(user).current
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == 200
    assert world.auth0.forms == [
        {"grant_type": "refresh_token", "refresh_token": token, "onesa_product": "ai"}
    ]
    assert "session" not in world.stored()[0]


def test_administrator_without_a_recent_code_cannot_sign_in(world, admin):
    for answers in ({"code": False}, {"code_age": 8 * HOUR}):
        browser = world.browser()
        url = world.begin(browser)
        response = world.finish(browser, *world.auth0.approve(url, admin, **answers))
        assert response.headers["location"].startswith("/?identity=")
        assert "onesa_session" not in browser.cookies
        # The provider's half of a refused sign-in is not left open.
        assert not world.auth0.family(admin).alive


def test_without_a_refresh_token_a_sign_in_ends_with_its_access_token(world, user):
    world.auth0.offline_access = False
    browser = world.sign_in(user)
    assert "refresh_token" not in world.stored()[0]
    assert world.lasts(browser) <= 300
    phone, result = world.phone(browser)
    assert datetime.fromisoformat(result["expires_at"]).timestamp() <= time.time() + 300
    world.pass_time(4 * MINUTE + 30)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 200
    world.pass_time(MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 401
    assert world.auth0.renewals == 0 and not world.auth0.revoked


def test_new_role_of_administrator_needs_a_code_at_the_next_renewal(world, user):
    browser = world.sign_in(user)
    user.role = "administrator"
    world.auth0.family(user).code_time = 0
    world.pass_time(5 * MINUTE)
    # The live rules refuse this themselves; the application must not depend on that.
    world.auth0.checks_codes = False
    assert browser.get(ME).status_code == 403
    assert browser.get(ME).status_code == 401
    assert world.stored() == [] and not world.auth0.families[0].alive


# What a renewal may meet.


@pytest.mark.parametrize("status", [403, 500])
def test_removed_access_ends_the_session_at_the_next_renewal(world, user, status):
    world.auth0.denial_status = status
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    user.allowed = False
    assert browser.get(ME).status_code == 200
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == 401
    assert phone.get(ME).status_code == 401
    assert world.auth0.renewals == 1, "one refusal is enough for the whole sign-in"
    # Refusing access leaves the token itself usable, so it is ended at the provider too.
    assert world.stored() == [] and not world.auth0.families[0].alive
    user.allowed = True
    assert browser.get(ME).status_code == 401, "a refused session never comes back"


@pytest.mark.parametrize(
    "trouble",
    [
        "timeout",
        429,
        500,
        503,
        httpx.Response(200, text="<html>not a token</html>"),
        httpx.Response(200, json={"access_token": "only"}),
        httpx.Response(403, text="<html>blocked on the way</html>"),
        httpx.Response(401, json={"error": "invalid_client"}),
        httpx.Response(403, json={"error": "unauthorized_client"}),
        httpx.Response(400, json={"error": "invalid_request"}),
    ],
    ids=lambda value: str(value) if not isinstance(value, httpx.Response) else value.text[:30],
)
def test_temporary_trouble_keeps_the_session(world, user, monkeypatch, trouble):
    monkeypatch.setattr(identity_renewal, "PAUSE", 0.0)
    browser = world.sign_in(user)
    world.pass_time(4 * MINUTE + 30)
    world.auth0.outage = trouble
    assert browser.get(ME).status_code == 200, "the current token still works"
    world.pass_time(MINUTE)
    waiting = browser.get(ME)
    assert (waiting.status_code, waiting.json()["error"]["code"]) == (503, "identity_unavailable")
    world.auth0.outage = None
    assert browser.get(ME).status_code == 200, "the next request tries again"


@pytest.mark.parametrize(
    ("answer", "logged"),
    [
        (
            httpx.Response(500, json={"error": "access_denied", "error_description": "A reason"}),
            ("refused", 500, "access_denied"),
        ),
        (
            httpx.Response(403, json={"error": "invalid_grant", "error_description": "A reason"}),
            ("refused", 403, "invalid_grant"),
        ),
        ("same token", ("refused", 200, "")),
        (
            httpx.Response(500, json={"error": "server_error", "error_description": "A reason"}),
            ("provider_unavailable", 500, "server_error"),
        ),
        (
            httpx.Response(401, json={"error": "invalid_client"}),
            ("provider_unavailable", 401, "invalid_client"),
        ),
        (
            httpx.Response(429, json={"error": "too_many_requests"}),
            ("provider_unavailable", 429, "too_many_requests"),
        ),
        (httpx.Response(500, json={"error": "A reason"}), ("provider_unavailable", 500, "")),
        (httpx.Response(502, text="<html>A reason</html>"), ("provider_unavailable", 502, "")),
        (httpx.Response(200, text="A reason"), ("provider_unavailable", 200, "")),
        (httpx.Response(200, json={"id_token": "only"}), ("provider_unavailable", 200, "")),
        ("timeout", ("provider_unavailable", 0, "")),
    ],
    ids=lambda value: " ".join(map(str, value)) if isinstance(value, tuple) else "",
)
def test_the_log_shows_the_providers_status_and_error_name(world, user, caplog, answer, logged):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.auth0.trouble = [answer]
    assert browser.get(ME).status_code == (401 if logged[0] == "refused" else 503)
    lines = [record.getMessage() for record in caplog.records]
    events = [json.loads(line) for line in lines if '"identity_renewal"' in line]
    names = ("event", "outcome", "status", "error")
    assert events == [dict(zip(names, ("identity_renewal", *logged), strict=True))]
    assert "A reason" not in caplog.text and user.email not in caplog.text


def test_a_failed_renewal_is_not_repeated_by_every_request(world, user):
    browser = world.sign_in(user)
    world.pass_time(4 * MINUTE + 30)
    world.auth0.outage = 503
    for _ in range(5):
        assert browser.get(ME).status_code == 200
    assert world.auth0.renewals == 1


@pytest.mark.parametrize(
    "answer",
    [
        httpx.Response(400, json={"error": "invalid_grant"}),
        httpx.Response(400, json={"error": "access_denied"}),
        httpx.Response(401, json={"error": "invalid_grant"}),
        httpx.Response(403, json={"error": "access_denied"}),
        "same token",
        "no successor",
    ],
    ids=lambda value: value if isinstance(value, str) else f"{value.status_code} {value.text}",
)
def test_a_refusal_or_a_token_that_does_not_rotate_ends_the_session(world, user, answer):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.auth0.trouble = [answer]
    assert browser.get(ME).status_code == 401
    assert browser.get(ME).status_code == 401
    assert world.stored() == [] and world.auth0.renewals == 1
    assert not world.auth0.families[0].alive


def test_a_renewal_for_another_person_is_refused_and_ended(world, user):
    browser = world.sign_in(user)
    world.auth0.family(user).person = fake.Person("other@example.com")
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == 401
    assert world.stored() == [] and not world.auth0.families[0].alive


def test_lost_answer_ends_only_that_sign_in(world, user, monkeypatch):
    monkeypatch.setattr(identity_renewal, "PAUSE", 0.0)
    browser, other = world.sign_in(user), world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.auth0.trouble = ["answer lost"]
    assert browser.get(ME).status_code == 503
    # The provider counted that token as used, so repeating it ends this sign-in there.
    assert browser.get(ME).status_code == 401
    assert other.get(ME).status_code == 200


# One renewal at a time.


@pytest.mark.parametrize("age", [4 * MINUTE + 30, 5 * MINUTE + 1], ids=["nearly over", "over"])
def test_two_instances_and_a_phone_use_each_refresh_token_once(world, user, age):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    second = world.instance()
    clients = [
        world.copy(source, app)
        for app in (world.api, second)
        for source in (browser, phone)
        for _ in range(5)
    ]
    world.auth0.delay = 0.3
    for turn in range(1, 4):
        world.pass_time(age)
        together = threading.Barrier(len(clients))

        def load(client, together=together):
            together.wait(5)
            return client.get(ME).status_code

        began = time.monotonic()
        with ThreadPoolExecutor(len(clients)) as pool:
            assert set(pool.map(load, clients)) == {200}
        assert time.monotonic() - began < 8
        assert (world.auth0.renewals, world.auth0.reused) == (turn, 0)
    packs = world.stored()
    assert len(packs) == 2 and packs[0] == packs[1]


def test_waiting_requests_share_one_outage(world, user):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.auth0.outage, world.auth0.delay = "timeout", 0.5
    clients = [world.copy(browser) for _ in range(8)]
    began = time.monotonic()
    with ThreadPoolExecutor(8) as pool:
        assert set(pool.map(lambda client: client.get(ME).status_code, clients)) == {503}
    assert world.auth0.renewals <= 2 and time.monotonic() - began < 4


def request_for(client: TestClient) -> Request:
    cookies = "; ".join(f"{name}={value}" for name, value in client.cookies.items())
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": ME,
            "query_string": b"",
            "headers": [(b"cookie", cookies.encode())],
            "app": client.app,
            "state": {},
        }
    )


def test_renewal_keeps_the_callers_locks_and_unsaved_work(world, user):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    with Session(world.api.app.state.engine) as db, Session(world.pg) as other:
        owner = db.scalar(select(User).with_for_update())
        row = db.scalar(select(AuthSession).with_for_update())
        held = db.get(IdentitySession, row.id)
        before = held.encrypted_token
        owner.display_name = "Not saved yet"
        request = request_for(browser)
        assert authenticated(request, db, browser.cookies["onesa_session"])[0].id == owner.id
        assert world.auth0.renewals == 1
        assert held.encrypted_token != before, "the caller sees the renewed row"
        assert other.scalar(select(User.id).with_for_update(skip_locked=True)) is None
        db.rollback()
        assert db.scalar(select(User.display_name)) != "Not saved yet"


def test_renewals_do_not_need_a_connection_from_the_request_pool(world, user):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    engine = world.api.app.state.engine
    held = [engine.connect() for _ in range(4)]
    try:
        assert browser.get(ME).status_code == 200
    finally:
        for connection in held:
            connection.close()


def test_a_locked_caller_needs_no_second_request_connection(world, user):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    engine = world.api.app.state.engine
    # The other four connections of the pool are busy, and this caller keeps a row locked.
    held = [engine.connect() for _ in range(4)]
    try:
        with Session(engine) as db:
            owner = db.scalar(select(AuthSession).with_for_update()).user_id
            request = request_for(browser)
            assert authenticated(request, db, browser.cookies["onesa_session"])[0].id == owner
    finally:
        for connection in held:
            connection.close()
    assert world.auth0.renewals == 1


def test_waiting_for_a_renewal_leaves_the_request_connections_free(world, user):
    slow = [world.sign_in(fake.Person(f"slow{i}@example.com")) for i in range(6)]
    world.pass_time(5 * MINUTE)
    other = world.sign_in(user)
    world.auth0.delay = 1.5
    with ThreadPoolExecutor(6) as pool:
        waiting = [pool.submit(browser.get, ME) for browser in slow]
        time.sleep(0.5)
        began = time.monotonic()
        assert other.get(ME).status_code == 200
        assert time.monotonic() - began < 0.7
        assert [answer.result(9).status_code for answer in waiting] == [200] * 6


def test_ten_people_can_renew_at_the_same_time(world):
    people = [world.sign_in(fake.Person(f"person{i}@example.com")) for i in range(10)]
    world.pass_time(5 * MINUTE + 1)
    world.auth0.delay = 0.6
    together = threading.Barrier(10)

    def load(browser):
        together.wait(5)
        return browser.get(ME).status_code

    with ThreadPoolExecutor(10) as pool:
        assert list(pool.map(load, people)) == [200] * 10
    assert world.auth0.renewals == 10


def test_too_many_renewals_have_their_own_name_in_the_log(world, user, caplog):
    browser = world.sign_in(user)
    world.pass_time(4 * MINUTE + 30)
    engine = world.api.app.state.identity_renewals.engine
    held = [engine.connect() for _ in range(identity_renewal.CONNECTIONS)]
    try:
        assert browser.get(ME).status_code == 200, "the current token still works"
    finally:
        for connection in held:
            connection.close()
    assert "renewals_busy" in caplog.text and "database_busy" not in caplog.text


def test_twin_evidence_checks_the_sign_in_outside_the_event_loop(monkeypatch):
    # A check may wait for a renewal; on the event loop that would stop every other request.
    checked_in = []

    def check(*_):
        checked_in.append(threading.current_thread())
        fail(401, "unauthorized", "Synthetic stop")

    monkeypatch.setattr(twins, "authenticated", check)
    request = Request({"type": "http", "headers": []})
    body = twins.ToolRequest(component_id=uuid4(), start=now() - timedelta(hours=1), end=now())

    async def ask():
        registry = twins.equipment_registry(uuid4(), request, None, None)
        await registry.tools["equipment_evidence_v1"].handler(body)

    with pytest.raises(HTTPException):
        asyncio.run(ask())
    assert checked_in and checked_in[0] is not threading.main_thread()


def test_busy_family_lock_is_a_temporary_problem(world, user, monkeypatch):
    monkeypatch.setattr(identity_renewal, "LOCK_SECONDS", 0.3)
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    owner = world.session(browser).user_id
    with Session(world.pg) as other:
        identity_renewal.lock_family(other, owner)
        assert browser.get(ME).status_code == 503
        assert browser.post("/api/v1/auth/refresh").status_code == 503
        other.rollback()
    assert browser.get(ME).status_code == 200
    assert world.auth0.renewals == 1


# Browser and phone.


def test_phone_lasts_as_long_as_the_browser_that_approved_it(world, user):
    browser = world.sign_in(user)
    world.pass_time(10 * DAY)
    phone, result = world.phone(browser)
    assert set(result) == {"access_token", "expires_at", "user"}, "the installed app expects this"
    ends = datetime.fromisoformat(result["expires_at"])
    assert ends == world.session(browser).expires_at
    world.pass_time(19 * DAY)
    assert phone.get(ME).status_code == browser.get(ME).status_code == 200
    assert world.auth0.reused == 0
    world.pass_time(DAY)
    assert phone.get(ME).status_code == browser.get(ME).status_code == 401


def test_a_phone_approved_during_a_renewal_gets_the_new_token(world, user):
    browser = world.sign_in(user)
    world.pass_time(4 * MINUTE + 30)
    world.auth0.delay = 1.0
    with ThreadPoolExecutor(1) as pool:
        renewal = pool.submit(world.copy(browser).get, ME)
        time.sleep(0.2)
        phone, _ = world.phone(browser)
        assert renewal.result(5).status_code == 200
    world.auth0.delay = 0.0
    packs = world.stored()
    assert len(packs) == 2 and packs[0] == packs[1]
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 200
    assert world.auth0.reused == 0


@pytest.mark.parametrize("first", ["browser", "phone"])
def test_each_device_signs_out_without_ending_the_other(world, user, first):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    ways = {
        "browser": lambda: browser.post("/api/v1/auth/logout", json={"browser": True}),
        "phone": lambda: phone.post("/api/v1/auth/native/logout"),
    }
    left = {"browser": phone, "phone": browser}[first]
    gone = {"browser": browser, "phone": phone}[first]
    assert ways[first]().status_code == {"browser": 200, "phone": 204}[first]
    assert gone.get(ME).status_code == 401
    assert world.auth0.revoked == [] and len(world.stored()) == 1
    world.pass_time(5 * MINUTE)
    assert left.get(ME).status_code == 200
    second = next(name for name in ways if name != first)
    assert ways[second]().status_code == {"browser": 200, "phone": 204}[second]
    assert world.auth0.revoked == [world.auth0.families[0].current]
    assert world.stored() == [] and left.get(ME).status_code == 401


# Signing out and changing sessions.


def test_logout_answers_stay_the_same(world, user):
    browser = world.sign_in(user)
    response = browser.post("/api/v1/auth/logout", json={"browser": True})
    assert response.status_code == 200
    assert response.json()["browser_logout_url"].startswith(fake.ISSUER + "oidc/logout?")
    browser = world.sign_in(user)
    response = browser.post("/api/v1/auth/logout")
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "identity_logout_incomplete"
    assert not any(family.alive for family in world.auth0.families)


@pytest.mark.parametrize("outage", ["timeout", 503])
def test_provider_outage_never_holds_up_a_sign_out(world, user, outage):
    world.auth0.revocation_outage = outage
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    old = world.copy(browser)
    assert phone.post("/api/v1/auth/native/logout").status_code == 204
    assert browser.post("/api/v1/auth/logout", json={"browser": True}).status_code == 200
    assert old.get(ME).status_code == 401
    assert world.stored() == [] and len(world.auth0.revoked) == 1


def test_sign_out_during_a_renewal_leaves_nothing_behind(world, user):
    browser = world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.auth0.delay = 1.0
    with ThreadPoolExecutor(1) as pool:
        waiting = pool.submit(world.copy(browser).get, ME)
        time.sleep(0.3)
        began = time.monotonic()
        assert browser.post("/api/v1/auth/logout", json={"browser": True}).status_code == 200
        assert time.monotonic() - began < 0.9
        assert waiting.result(5).status_code == 401
    assert world.stored() == [] and not world.auth0.families[0].alive


def test_sign_out_of_one_device_during_the_others_renewal(world, user):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    world.pass_time(5 * MINUTE)
    world.auth0.delay = 1.0
    with ThreadPoolExecutor(1) as pool:
        waiting = pool.submit(phone.get, ME)
        time.sleep(0.3)
        assert browser.post("/api/v1/auth/logout", json={"browser": True}).status_code == 200
        assert waiting.result(5).status_code == 200
    world.auth0.delay = 0.0
    assert world.auth0.families[0].alive and world.auth0.revoked == []
    world.pass_time(5 * MINUTE)
    assert phone.get(ME).status_code == 200


def test_signing_out_other_sessions_ends_their_tokens_only(world, user):
    others = [world.sign_in(user), world.sign_in(user)]
    browser = world.sign_in(user, confirm=False)
    phone, _ = world.phone(browser)
    world.sign_in(user, browser, confirm=True)
    kept = world.auth0.family(user)
    response = browser.post(
        "/api/v1/auth/sessions/revoke-others", json={"current_password": "not-used"}
    )
    assert response.status_code == 204, response.text
    assert [client.get(ME).status_code for client in [*others, phone, browser]] == [
        401,
        401,
        401,
        200,
    ]
    assert [family.alive for family in world.auth0.families] == [False, False, False, True]
    assert [pack["refresh_token"] for pack in world.stored()] == [kept.current]


def test_changing_the_session_cookie_hands_the_sign_in_over(world, user):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    world.pass_time(12 * DAY)
    end, old = world.session(browser).expires_at, world.copy(browser)
    assert browser.post("/api/v1/auth/refresh").status_code == 200
    browser.headers["x-csrf-token"] = browser.cookies["onesa_csrf"]
    assert world.session(browser).expires_at == end, "a new cookie is not a new sign-in"
    assert old.get(ME).status_code == 401
    assert world.auth0.revoked == [] and world.auth0.families[0].alive
    packs = world.stored()
    assert len(packs) == 2 and packs[0] == packs[1]
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 200
    assert world.auth0.reused == 0


def test_cookie_change_during_a_renewal_takes_the_new_token(world, user):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    world.pass_time(4 * MINUTE + 30)
    world.auth0.delay = 0.6
    with ThreadPoolExecutor(1) as pool:
        renewal = pool.submit(phone.get, ME)
        time.sleep(0.2)
        assert browser.post("/api/v1/auth/refresh").status_code == 200
        assert renewal.result(5).status_code == 200
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 200
    assert world.auth0.reused == 0


def test_another_account_in_the_same_browser_ends_the_first(world, user, admin):
    browser = world.sign_in(user)
    first = world.auth0.family(user)
    old = world.copy(browser)
    world.sign_in(admin, browser)
    assert browser.get(ME).json()["email"] == admin.email
    assert old.get(ME).status_code == 401
    assert not first.alive and world.auth0.family(admin).alive
    assert len(world.stored()) == 1


def test_signing_in_again_forgets_ended_sessions(world, user):
    browser, lost = world.sign_in(user), world.sign_in(user)
    kept = world.sign_in(user)
    with Session(world.pg) as db:
        db.execute(
            update(AuthSession)
            .where(AuthSession.id == world.session(lost).id)
            .values(expires_at=now())
        )
        db.commit()
    assert len(world.stored()) == 3
    world.sign_in(user, browser)
    # The replaced one and the ended one are gone here and at the provider: nobody holds
    # their tokens any more. The other browser is untouched.
    assert len(world.stored()) == 2
    assert [family.alive for family in world.auth0.families] == [False, False, True, True]
    assert kept.get(ME).status_code == browser.get(ME).status_code == 200


def test_signing_in_every_day_leaves_one_open_sign_in(world, admin):
    browser = world.sign_in(admin)
    for _ in range(3):
        world.pass_time(9 * HOUR)
        assert browser.get(ME).status_code == 401
        world.sign_in(admin, browser)
    assert [family.alive for family in world.auth0.families] == [False, False, False, True]
    assert len(world.stored()) == 1


@pytest.mark.parametrize("confirm", [False, True], ids=["sign in", "confirm"])
def test_signing_in_again_keeps_the_phone_that_shares_the_old_sign_in(world, user, confirm):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    world.sign_in(user, browser, confirm=confirm)
    assert world.auth0.revoked == []
    world.pass_time(5 * MINUTE)
    assert phone.get(ME).status_code == browser.get(ME).status_code == 200
    assert world.auth0.reused == 0
    # The phone was the last to use the old sign-in, so its sign-out ends that one alone.
    assert phone.post("/api/v1/auth/native/logout").status_code == 204
    assert [family.alive for family in world.auth0.families] == [False, True]


@pytest.mark.parametrize("busy", ["family lock", "every renewal connection"])
def test_sign_out_does_not_wait_for_renewals(world, user, busy):
    browser = world.sign_in(user)
    engine = world.api.app.state.identity_renewals.engine
    held = []
    try:
        if busy == "family lock":
            held.append(db := Session(world.pg))
            identity_renewal.lock_family(db, world.session(browser).user_id)
        else:
            held.extend(engine.connect() for _ in range(identity_renewal.CONNECTIONS))
        began = time.monotonic()
        assert browser.post("/api/v1/auth/logout", json={"browser": True}).status_code == 200
        assert time.monotonic() - began < 1
    finally:
        for connection in held:
            connection.close()
    assert world.stored() == [] and not world.auth0.families[0].alive


def test_a_clean_up_that_fails_is_made_up_at_the_next_sign_in(world, user, monkeypatch, caplog):
    browser = world.sign_in(user)
    failures = []

    def broken(*_):
        failures.append(True)
        raise OperationalError("synthetic", {}, Exception("synthetic"))

    with monkeypatch.context() as patch:
        patch.setattr(identity_renewal, "forget", broken)
        assert browser.post("/api/v1/auth/logout", json={"browser": True}).status_code == 200
    assert len(failures) == 2 and "sign_out_cleanup_deferred" in caplog.text
    assert browser.get(ME).status_code == 401, "the local sign-out was saved before"
    assert len(world.stored()) == 1 and world.auth0.families[0].alive
    world.sign_in(user)
    assert [family.alive for family in world.auth0.families] == [False, True]
    assert len(world.stored()) == 1


def test_signing_out_others_during_a_slow_renewal_ends_their_tokens(world, user):
    other, browser = world.sign_in(user), world.sign_in(user)
    world.pass_time(5 * MINUTE)
    world.sign_in(user, browser, confirm=True)
    world.auth0.delay = 1.0
    with ThreadPoolExecutor(1) as pool:
        waiting = pool.submit(other.get, ME)
        time.sleep(0.3)
        response = browser.post(
            "/api/v1/auth/sessions/revoke-others", json={"current_password": "not-used"}
        )
        assert response.status_code == 204, response.text
        assert waiting.result(5).status_code == 401
    assert [family.alive for family in world.auth0.families] == [False, False, True]
    assert len(world.stored()) == 1 and browser.get(ME).status_code == 200


def unconnected(world, person) -> TestClient:
    """A sign-in that waits for the password of an older account with the same address."""
    with Session(world.pg) as db:
        db.add(User(email=person.email, display_name="Older account", password_hash="!none"))
        db.commit()
    browser = world.browser()
    url = world.begin(browser)
    response = world.finish(browser, *world.auth0.approve(url, person))
    assert response.headers["location"] == "/?identity=link_required"
    return browser


def test_a_sign_in_that_never_connects_the_older_account_is_ended(world, user):
    unconnected(world, user)
    world.begin(world.browser())
    assert world.auth0.family(user).alive, "there are five minutes to connect the account"
    with Session(world.pg) as db:
        db.execute(
            update(IdentityTransaction)
            .where(IdentityTransaction.consumed_at.is_not(None))
            .values(expires_at=now())
        )
        db.commit()
    world.begin(world.browser())
    assert not world.auth0.family(user).alive
    # Unused starts hold no token, so nothing else is asked of the provider.
    assert len(world.auth0.revoked) == 1


def log_out(world, user):
    world.sign_in(user).post("/api/v1/auth/logout", json={"browser": True})


def log_out_phone(world, user):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    browser.post("/api/v1/auth/logout", json={"browser": True})
    phone.post("/api/v1/auth/native/logout")


def log_out_others(world, user):
    world.sign_in(user)
    browser = world.sign_in(user)
    world.phone(browser)  # Keeps the sign-in that the confirmation replaces.
    world.sign_in(user, browser, confirm=True)
    browser.post("/api/v1/auth/sessions/revoke-others", json={"current_password": "not-used"})


def sign_in_again(world, user):
    world.sign_in(user, world.sign_in(user))


def switch_account(world, user):
    world.sign_in(fake.Person("second@example.com"), world.sign_in(user))


def confirm_too_late(world, user):
    browser = world.sign_in(user)
    url = world.begin(browser, confirm=True)
    world.finish(browser, *world.auth0.approve(url, user, password_age=30))


def lose_access(world, user):
    browser = world.sign_in(user)
    user.allowed = False
    world.pass_time(5 * MINUTE)
    browser.get(ME)


def abandon_connecting(world, user):
    unconnected(world, user)
    with Session(world.pg) as db:
        db.execute(update(IdentityTransaction).values(expires_at=now()))
        db.commit()
    world.begin(world.browser())


def delete_account(world, user):
    browser = world.sign_in(user)
    world.phone(browser)
    world.sign_in(user, browser, confirm=True)
    browser.post(
        "/api/v1/account/delete",
        json={"current_password": "not-used", "confirmation": "DELETE MY ACCOUNT"},
    )


@pytest.mark.parametrize(
    "ends",
    [
        log_out,
        log_out_phone,
        log_out_others,
        sign_in_again,
        switch_account,
        confirm_too_late,
        lose_access,
        abandon_connecting,
        delete_account,
    ],
    ids=lambda way: way.__name__,
)
def test_nothing_is_held_while_the_provider_ends_a_token(world, user, ends):
    # The provider may take seconds. No connection, and so no lock, may wait for it.
    state = world.api.app.state
    seen = []

    def look():
        pools = state.engine.pool, state.identity_renewals.engine.pool
        seen.append([pool.checkedout() for pool in pools])

    world.auth0.on_revoke = look
    ends(world, user)
    assert seen and all(held == [0, 0] for held in seen), seen


def test_deleting_the_account_ends_every_sign_in(world, user):
    browser, other = world.sign_in(user), world.sign_in(user)
    phone, _ = world.phone(browser)
    world.sign_in(user, browser, confirm=True)
    response = browser.post(
        "/api/v1/account/delete",
        json={"current_password": "not-used", "confirmation": "DELETE MY ACCOUNT"},
    )
    assert response.status_code == 204, response.text
    assert other.get(ME).status_code == phone.get(ME).status_code == 401
    assert world.stored() == [] and not any(family.alive for family in world.auth0.families)


def test_sessions_of_the_previous_release_keep_working(world, user):
    browser = world.sign_in(user)
    with Session(world.pg) as db:
        row = db.scalar(select(IdentitySession))
        pack = world.opened(row)
        del pack["refresh_token"]
        row.encrypted_token = Fernet(world.key).encrypt(json.dumps(pack).encode()).decode()
        db.execute(update(AuthSession).values(expires_at=now() + timedelta(seconds=300)))
        db.commit()
    assert browser.get(ME).status_code == 200
    assert browser.post("/api/v1/auth/refresh").status_code == 200
    browser.headers["x-csrf-token"] = browser.cookies["onesa_csrf"]
    assert world.lasts(browser) <= 300
    phone, _ = world.phone(browser)
    world.pass_time(5 * MINUTE)
    assert browser.get(ME).status_code == phone.get(ME).status_code == 401
    assert world.auth0.renewals == 0


def test_an_ordinary_sign_in_stored_before_the_session_was_kept_goes_on(world, user):
    browser = world.sign_in(user)
    phone, _ = world.phone(browser)
    assert all(
        list(pack) == ["access_token", "id_token", "refresh_token"] for pack in world.stored()
    )
    for _ in range(2):
        world.pass_time(5 * MINUTE)
        assert browser.get(ME).status_code == phone.get(ME).status_code == 200


# Confirming a sign-in again.


def export(client: TestClient) -> int:
    return client.post("/api/v1/account/export", json={"current_password": "not-used"}).status_code


def test_ordinary_user_confirms_without_a_security_code(world, user):
    browser = world.sign_in(user)
    assert export(browser) == 403, "a plain sign-in is not a confirmation"
    url = world.begin(browser, confirm=True)
    query = parse_qs(urlsplit(url).query)
    assert (query["prompt"], query["max_age"]) == (["login"], ["0"])
    assert "acr_values" not in query
    assert world.finish(browser, *world.auth0.approve(url, user)).status_code == 303
    assert export(browser) == 200


def test_administrator_confirms_with_a_new_code(world, admin):
    browser = world.sign_in(admin)
    # Identity can report a new code time for a trusted browser where nobody typed a code,
    # so even a sign-in from this minute is not a confirmation.
    assert export(browser) == 403
    world.pass_time(5 * MINUTE + 1)
    assert browser.get(ME).json()["administrator"] is True
    assert export(browser) == 403
    url = world.begin(browser, confirm=True)
    assert world.auth0.asks_for_code(url)
    refused = world.finish(browser, *world.auth0.approve(url, admin, code_age=60))
    assert refused.status_code == 403, "a code from before the confirmation does not count"
    assert browser.get(ME).status_code == 200, "the earlier session goes on"
    world.sign_in(admin, browser, confirm=True)
    assert export(browser) == 200
    assert 8 * HOUR - 30 < world.lasts(browser) <= 8 * HOUR


def test_a_password_from_before_the_confirmation_does_not_count(world, user):
    browser = world.sign_in(user)
    url = world.begin(browser, confirm=True)
    refused = world.finish(browser, *world.auth0.approve(url, user, password_age=30))
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "identity_reauthentication_required"
    assert not world.auth0.family(user).alive, "the unused sign-in is ended"
    assert browser.get(ME).status_code == 200


@pytest.mark.parametrize("role", ["user", "administrator"])
@pytest.mark.parametrize("removed", [("max_age",), ("prompt", "max_age", "acr_values")])
def test_a_changed_sign_in_address_does_not_confirm(world, role, removed):
    person = fake.Person("person@example.com", role)
    browser = world.sign_in(person)
    split = urlsplit(world.begin(browser, confirm=True))
    query = {k: v[0] for k, v in parse_qs(split.query).items() if k not in removed}
    # A trusted browser: nobody typed a password or a code, yet the code time is new.
    changed = split._replace(query=urlencode(query)).geturl()
    answer = world.auth0.approve(changed, person, code=True, password_age=HOUR)
    refused = world.finish(browser, *answer)
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "identity_reauthentication_required"
    assert not world.auth0.family(person).alive, "the unused sign-in is ended"
    assert browser.get(ME).status_code == 200 and export(browser) == 403


def test_a_user_made_administrator_in_between_still_needs_a_code(world, user):
    browser = world.sign_in(user)
    url = world.begin(browser, confirm=True)
    assert not world.auth0.asks_for_code(url)
    user.role = "administrator"
    refused = world.finish(browser, *world.auth0.approve(url, user, code=True, code_age=120))
    assert refused.status_code == 403


@pytest.mark.parametrize("role", ["user", "administrator"])
def test_a_confirmation_that_names_no_start_is_refused(world, role):
    person = fake.Person("person@example.com", role)
    browser = world.sign_in(person)
    url = world.begin(browser, confirm=True)
    with Session(world.pg) as db:
        row = db.scalar(select(IdentityTransaction))
        cipher = Fernet(world.key)
        payload = json.loads(cipher.decrypt(row.payload.encode()))
        del payload["mfa"], payload["started"]
        row.payload = cipher.encrypt(json.dumps(payload).encode()).decode()
        db.commit()
    assert world.finish(browser, *world.auth0.approve(url, person)).status_code == 403


@pytest.mark.parametrize("repeats", [False, True], ids=["left out", "repeated"])
@pytest.mark.parametrize("role", ["user", "administrator"])
def test_a_renewal_is_not_a_confirmation(world, repeats, role):
    person = fake.Person("person@example.com", role)
    world.auth0.repeats_auth_time = repeats
    browser = world.sign_in(person)
    world.sign_in(person, browser, confirm=True)
    assert export(browser) == 200
    world.pass_time(5 * MINUTE + 1)
    assert browser.get(ME).status_code == 200
    assert world.auth0.renewals == 1
    assert export(browser) == 403


def test_a_newer_code_time_from_elsewhere_is_not_a_confirmation(world, admin):
    browser, other = world.sign_in(admin), world.sign_in(admin)
    world.sign_in(admin, browser, confirm=True)
    world.pass_time(5 * MINUTE + 1)
    # The same person signs in to another product, or in a trusted browser. The next
    # renewal here then brings a code time that is newer than any code given here.
    for family in world.auth0.families:
        family.code_time = int(time.time())
    assert browser.get(ME).json()["administrator"] is True
    newest = [fake.unsigned(pack["access_token"]) for pack in world.stored()]
    assert max(claims[managed_oidc.NS + "mfa_time"] for claims in newest) > time.time() - 5
    assert export(browser) == 403
    for path, body in (
        ("/api/v1/account/delete", {"confirmation": "DELETE MY ACCOUNT"}),
        ("/api/v1/auth/sessions/revoke-others", {}),
    ):
        response = browser.post(path, json={"current_password": "not-used", **body})
        assert response.status_code == 403, path
        assert response.json()["error"]["code"] == "identity_reauthentication_required"
    assert other.get(ME).status_code == browser.get(ME).status_code == 200
    world.sign_in(admin, browser, confirm=True)
    assert export(browser) == 200 and export(other) == 403, "it counts only where it was given"


@pytest.mark.parametrize("role", ["user", "administrator"])
def test_a_confirmation_counts_for_five_minutes(world, role):
    # The access token is renewed about a minute earlier and may leave the times out.
    person = fake.Person("person@example.com", role)
    browser = world.sign_in(person)
    world.sign_in(person, browser, confirm=True)
    world.pass_time(4 * MINUTE + 10)
    assert export(browser) == 200 and world.auth0.renewals == 1
    assert browser.post("/api/v1/auth/refresh").status_code == 200
    browser.headers["x-csrf-token"] = browser.cookies["onesa_csrf"]
    assert export(browser) == 200, "a new cookie keeps the confirmation"
    world.pass_time(MINUTE)
    assert export(browser) == 403


def test_a_password_confirmation_does_not_count_for_a_new_administrator(world, user):
    browser = world.sign_in(user)
    world.sign_in(user, browser, confirm=True)
    assert export(browser) == 200
    user.role = "administrator"
    world.auth0.family(user).code_time = int(time.time())
    # The live rules refuse this themselves, for no session is named for a new administrator.
    world.auth0.checks_codes = False
    world.pass_time(4 * MINUTE + 10)
    assert browser.get(ME).json()["administrator"] is True
    assert export(browser) == 403


def test_security_records_and_credentials_need_a_confirmation(world, user):
    settings = world.api.app.state.settings
    settings.cybersecurity_enabled = settings.digital_twins_enabled = True
    browser, some = world.sign_in(user), uuid4()
    note = {"review_note": "Synthetic review for this test"}
    guarded = [
        ("GET", "/cybersecurity/export", None),
        (
            "POST",
            "/cybersecurity/sources",
            {
                "name": "Synthetic source",
                "namespace": "synthetic",
                "modes": ["live"],
                "endpoint_refs": ["synthetic-api"],
                "expected_interval_seconds": 60,
                **note,
            },
        ),
        ("POST", f"/cybersecurity/sources/{some}/revoke", None),
        (
            "POST",
            f"/cybersecurity/sources/{some}/mappings",
            {"asset_id": str(some), "namespace": "synthetic", "external_asset": "one", **note},
        ),
        ("POST", f"/cybersecurity/sources/{some}/policies", note),
        ("POST", f"/cybersecurity/sources/{some}/baselines", {"revision": "one", **note}),
        (
            "POST",
            f"/twins/assets/{some}/sources",
            {
                "name": "Synthetic source",
                "mode": "simulated",
                "bindings": [
                    {"tag": "one", "component_id": str(some), "metric": "rpm", "unit": "rpm"}
                ],
            },
        ),
        ("DELETE", f"/twins/sources/{some}", None),
    ]

    def answers():
        responses = [browser.request(m, "/api/v1" + path, json=body) for m, path, body in guarded]
        return [
            (response.status_code, (response.json() if response.content else {}).get("error"))
            for response in responses
        ]

    before = answers()
    assert [status for status, _ in before] == [403] * len(guarded), before
    assert {error["code"] for _, error in before} == {"identity_reauthentication_required"}
    world.sign_in(user, browser, confirm=True)
    # Confirmed, each request reaches its own checks: these records do not exist.
    assert [status for status, _ in answers()] == [200, 201, 404, 404, 404, 404, 404, 404]
    # Reading and ordinary work need no confirmation.
    world.pass_time(6 * MINUTE)
    assert browser.get("/api/v1/cybersecurity/workspace").status_code == 200


def restricted_view(browser) -> tuple[bool, bool]:
    """Whether restricted evidence is open, and whether a confirmation would open it."""
    answer = browser.get("/api/v1/cybersecurity/readiness").json()
    return answer["operator"], answer["operator_confirmation_required"]


@pytest.mark.parametrize("listed", [True, False])
def test_restricted_security_evidence_opens_only_after_a_confirmation(world, admin, listed):
    settings = world.api.app.state.settings
    settings.cybersecurity_enabled = True
    browser = world.sign_in(admin)
    if listed:
        settings.cybersecurity_operator_user_ids = [browser.get(ME).json()["id"]]
    assert restricted_view(browser) == (False, True)
    # A trusted browser reports a newer code time although nobody typed a code.
    world.pass_time(6 * MINUTE)
    world.auth0.families[-1].code_time = int(time.time())
    assert restricted_view(browser) == (False, True)
    world.sign_in(admin, browser, confirm=True)
    assert restricted_view(browser) == (True, False)
    world.pass_time(6 * MINUTE)
    assert restricted_view(browser) == (False, True)


def test_nobody_is_sent_to_a_confirmation_that_opens_nothing(world, user):
    settings = world.api.app.state.settings
    settings.cybersecurity_enabled = True
    browser = world.sign_in(user)
    assert restricted_view(browser) == (False, False)
    # A listed person without administrator rights has no code to confirm with.
    settings.cybersecurity_operator_user_ids = [browser.get(ME).json()["id"]]
    assert restricted_view(browser) == (False, False)
    world.sign_in(user, browser, confirm=True)
    assert restricted_view(browser) == (False, False)


# Long answers.


def test_a_long_answer_outlives_its_access_token(world, user, monkeypatch):
    browser = world.sign_in(user)
    identifier = browser.post("/api/v1/conversations", json={"title": "Long answer"}).json()["id"]

    class Slow(MockModelClient):
        async def stream(self, messages):
            yield "Synthetic beginning. "
            world.pass_time(5 * MINUTE + 1)
            clock[0] += 6
            yield "Synthetic middle. "
            world.pass_time(5 * MINUTE + 1)
            yield "Synthetic end."

    clock = [0.0]
    monkeypatch.setattr(chat, "monotonic", lambda: clock[0])
    world.api.app.state.model_client = Slow()
    response = browser.post(
        "/api/v1/chat/completions",
        json={"conversation_id": identifier, "content": "Synthetic question", "stream": True},
    )
    assert "message_end" in response.text and "session_expired" not in response.text
    assert world.auth0.renewals == 2 and world.auth0.reused == 0
    with Session(world.pg) as db:
        assert db.scalar(select(func.count()).select_from(Message)) == 2


def test_stored_sign_in_is_encrypted_and_native_rows_name_no_token(world, user):
    browser = world.sign_in(user)
    world.phone(browser)
    token = world.auth0.families[0].current
    with Session(world.pg) as db:
        for row in db.scalars(select(IdentitySession)):
            assert token not in row.encrypted_token
            assert world.opened(row)["refresh_token"] == token
        native = db.scalar(select(NativeSession))
        assert isinstance(native.session_id, UUID) and token not in native.token_hash
