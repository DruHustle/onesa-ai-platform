"""Local Auth0-compatible issuance and AI-owned resource identity."""

import json
import time
from dataclasses import replace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from app import shared_identity
from app.managed_oidc import (
    MFA_ACR,
    NS,
    PACK_BYTES,
    authorize,
    exchange,
    refresh,
    refresh_token,
    revoke_refresh,
    seconds_left,
    session_name,
    validate,
    with_confirmation,
)
from app.onesa_identity import (
    IdentityConfig,
    IdentityError,
    authorization_url,
    new_transaction,
    pkce_challenge,
)
from tests.auth0 import SESSION_CLAIM


@pytest.fixture
def signed():
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
    config = IdentityConfig(
        "https://issuer.example/",
        "ai-web",
        "test" * 10,
        "https://ai.example/callback",
        "ai",
        False,
        "https://api.ai.example",
        json.dumps({"keys": [{**public, "kid": "fixture"}]}),
        "https://legacy.example/api/v1/identity",
        "https://admin.example/account",
    )
    uid = str(uuid4())

    def pair(at=None, profile=None):
        now = int(time.time())
        shared = {"iss": config.issuer, "sub": "auth0|synthetic", "iat": now, "exp": now + 240}
        access = {
            **shared,
            "aud": config.audience,
            NS + "products": ["ai"],
            NS + "roles": ["user"],
            NS + "user_id": uid,
            **(at or {}),
        }
        user = {
            **shared,
            "aud": config.client_id,
            "email_verified": True,
            "email": "member@example.com",
            "name": "Member",
            "nonce": "registered-nonce",
            **(profile or {}),
        }
        return {
            k: jwt.encode(v, key, algorithm="RS256", headers={"kid": "fixture"})
            for k, v in [("access_token", access), ("id_token", user)]
        }

    return config, uid, pair


# ID-token audiences permit the singleton OIDC representation.
def test_singleton_id_token_audience_array_remains_compatible(signed):
    config, uid, pair = signed
    packed = json.dumps(
        pair(
            {"aud": config.audience},
            {"aud": [config.client_id]},
        )
    )
    identity = validate(config, packed)
    assert identity.subject == uid and identity.applications == ("ai",)


API = "https://api.ai.example"
TENANT_USERINFO = "https://example-tenant.eu.auth0.com/userinfo"


@pytest.mark.parametrize(
    "audience",
    [
        API,
        [API, TENANT_USERINFO],
        [TENANT_USERINFO, API],
        [API, "https://example-tenant.auth0.com/userinfo"],
        [API, "https://issuer.example/userinfo"],
    ],
)
def test_resource_token_may_name_the_providers_userinfo_endpoint(signed, audience):
    config, uid, pair = signed
    assert validate(config, json.dumps(pair({"aud": audience}))).subject == uid


@pytest.mark.parametrize(
    "audience",
    [
        # One string or the pair the provider really sends; nothing in between.
        [API],
        [API, API],
        [API, "https://other-product.example"],
        [API, TENANT_USERINFO, "https://other-product.example"],
        [API, TENANT_USERINFO, TENANT_USERINFO],
        [TENANT_USERINFO, "https://issuer.example/userinfo"],
        TENANT_USERINFO,
        [API, "http://example-tenant.eu.auth0.com/userinfo"],
        [API, "https://example-tenant.eu.auth0.com/userinfo/"],
        [API, "https://example-tenant.eu.auth0.com.example/userinfo"],
        [API, "https://a.b.eu.auth0.com/userinfo"],
        [API, "https://auth0.com/userinfo"],
        [API, 7],
    ],
)
def test_resource_token_for_anything_else_is_refused(signed, audience):
    config, _, pair = signed
    with pytest.raises(IdentityError):
        validate(config, json.dumps(pair({"aud": audience})))


def test_provider_exchange_and_local_key_restart(signed):
    config, uid, pair = signed
    state, nonce, verifier = new_transaction()
    url = urlsplit(authorization_url(config, state, nonce, verifier, reauthenticate=True))
    q = parse_qs(url.query)
    assert (
        url.path == "/authorize"
        and q["audience"] == [config.audience]
        and q["code_challenge_method"] == ["S256"]
    )

    def response(req):
        assert req.url.path == "/oauth/token" and req.method == "POST"
        assert parse_qs(req.content.decode())["code_verifier"] == [verifier]
        return httpx.Response(200, json={**pair(), "token_type": "Bearer"})

    with httpx.Client(transport=httpx.MockTransport(response)) as client:
        packed = exchange(config, "controlled-code", verifier, "registered-nonce", client)
        with pytest.raises(IdentityError):
            exchange(config, "controlled-code", verifier, "wrong-nonce", client)
    recovered = validate(replace(config), packed)
    assert recovered.subject == uid and recovered.issuer == config.issuer
    assert recovered.email == "member@example.com" and not recovered.global_admin


@pytest.mark.parametrize(
    ("changes", "profile"),
    [
        ({"aud": "other"}, {}),
        (
            {"aud": ["https://api.ai.example", "https://other.example"], "azp": "ai-web"},
            {},
        ),
        (
            {},
            {"aud": ["ai-web", "https://other.example"], "azp": "ai-web"},
        ),
        ({NS + "products": ["robot"]}, {}),
        ({NS + "user_id": "member@example.com"}, {}),
        ({NS + "roles": ["admin"]}, {}),
        ({NS + "roles": ["administrator"]}, {}),
        ({"exp": int(time.time()) + 600}, {}),
        ({"exp": 10}, {}),
        ({}, {"sub": "other"}),
        ({}, {"email_verified": False}),
        ({}, {"aud": "other"}),
    ],
)
def test_mismatch_or_privilege_denied(signed, changes, profile):
    config, _, pair = signed
    with pytest.raises(IdentityError):
        validate(config, json.dumps(pair(changes, profile)))


@pytest.mark.parametrize("role", ["admin", "administrator"])
def test_managed_administrator_retains_verified_mfa(signed, role):
    config, _, pair = signed
    claims = {NS + "roles": [role], NS + "mfa_time": int(time.time())}
    identity = validate(config, json.dumps(pair(claims)))
    assert identity.product_roles[config.product] == role
    assert "mfa" in identity.amr


@pytest.mark.parametrize("mobile", [False, True])
def test_managed_callback_preserves_legacy_ai_owner_and_conversation(
    api, pg, monkeypatch, signed, mobile
):
    from uuid import UUID

    from cryptography.fernet import Fernet
    from sqlalchemy.orm import Session

    from app import managed_oidc
    from app.models import SharedIdentity
    from tests.conftest import signup

    cfg, stable, pair = signed
    local = signup(api, "member@example.com")
    conversation = api.post("/api/v1/conversations", json={"title": "Retained research"})
    assert conversation.status_code == 201
    with Session(pg) as db:
        db.add(SharedIdentity(issuer=cfg.mapping_issuer, subject=stable, user_id=UUID(local["id"])))
        db.commit()
    api.cookies.clear()
    settings = api.app.state.settings
    api.app.state.settings = settings.model_copy(
        update={
            "identity_enabled": True,
            "identity_mobile_enabled": mobile,
            "identity_issuer": cfg.issuer,
            "identity_client_id": cfg.client_id,
            "identity_client_secret": cfg.client_secret,
            "identity_audience": cfg.audience,
            "identity_public_jwks": cfg.public_jwks,
            "identity_mapping_issuer": cfg.mapping_issuer,
            "identity_account_url": cfg.account_url,
            "identity_encryption_key": Fernet.generate_key().decode(),
            "identity_callback_url": settings.public_origin + "/api/v1/auth/onesa/callback",
        }
    )
    assert api.get("/api/v1/auth/onesa/config").json()["account_url"] == cfg.account_url
    next_path = "/?conversation=" + conversation.json()["id"]
    verifier = "v" * 41 + ".~" if mobile else None
    start_body = {"next": next_path, "mobile": mobile}
    if verifier is not None:
        start_body["code_challenge"] = pkce_challenge(verifier)
    start = api.post("/api/v1/auth/onesa/start", json=start_body)
    assert start.status_code == 200
    q = parse_qs(urlsplit(start.json()["authorize_url"]).query)
    assert q["audience"] == [cfg.audience]
    issued = pair(profile={"nonce": q["nonce"][0]})
    monkeypatch.setattr(
        managed_oidc, "_request", lambda *a, **k: {**issued, "token_type": "Bearer"}
    )
    end = api.get(
        "/api/v1/auth/onesa/callback",
        params={"code": "fixture", "state": q["state"][0]},
        follow_redirects=False,
    )
    assert end.status_code == 303
    if mobile:
        returned = urlsplit(end.headers["location"])
        assert returned.scheme == "onesaai" and returned.netloc == "account"
        assert returned.path == "/callback" and "set-cookie" not in end.headers
        data = {key: values[0] for key, values in parse_qs(returned.query).items()}
        assert data == {"state": q["state"][0], "code": "fixture"}
        endpoint = "/api/v1/auth/onesa/mobile/exchange"
        api.cookies.clear()
        assert api.post(endpoint, json=data).status_code == 422
        exchange_body = {**data, "code_verifier": verifier}
        accepted = api.post(endpoint, json=exchange_body)
        assert accepted.status_code == 200
        api.headers["X-CSRF-Token"] = accepted.json()["csrf"]
        assert api.post(endpoint, json=exchange_body).status_code == 400
        assert (
            api.post("/api/v1/conversations", json={"title": "Native follow-up"}).status_code == 201
        )
    else:
        assert end.headers["location"] == next_path
    user = api.get("/api/v1/auth/me")
    assert user.status_code == 200 and user.json()["id"] == local["id"]
    assert not user.json()["global_admin"]
    work = api.get("/api/v1/conversations")
    assert work.status_code == 200 and conversation.json()["id"] in work.text


def test_small_clock_differences_count_as_now(signed):
    config, _, pair = signed
    instant = int(time.time())
    ahead = {"iat": instant + 4, "exp": instant + 244}
    packed = json.dumps(pair({**ahead, NS + "mfa_time": instant + 4}, {"auth_time": instant + 4}))
    identity = validate(config, packed)
    assert identity.auth_time <= time.time() and identity.code_time <= time.time()
    assert identity.fresh(mfa=True)
    for late in (
        pair({"iat": instant + 20, "exp": instant + 260}),
        pair({NS + "mfa_time": instant + 20}),
        pair(None, {"auth_time": instant + 20}),
        # No tolerance for a token that has ended.
        pair({"iat": instant - 300, "exp": instant - 1}),
        pair(None, {"exp": instant - 1}),
        # A code entered after the token was issued cannot be in it.
        pair({"iat": instant - 60, NS + "mfa_time": instant}),
    ):
        with pytest.raises(IdentityError):
            validate(config, json.dumps(late))


@pytest.mark.parametrize("role", ["admin", "administrator"])
def test_administrator_access_lasts_eight_hours_after_the_code(signed, role):
    config, _, pair = signed

    def at(age):
        entered = int(time.time()) - age if age is not None else 0
        return validate(config, json.dumps(pair({NS + "roles": [role], NS + "mfa_time": entered})))

    assert at(10).fresh(mfa=True)
    for age in (301, 8 * 3600 - 5):
        identity = at(age)
        # Ordinary access goes on; a sensitive action needs a new code.
        assert identity.product_roles == {"ai": role} and not identity.fresh(mfa=True)
    for age in (None, 8 * 3600, 9 * 3600):
        with pytest.raises(IdentityError) as error:
            at(age)
        assert (error.value.status, error.value.code) == (403, "identity_mfa_required")


def test_a_new_password_is_not_a_new_code(signed):
    config, _, pair = signed
    instant = int(time.time())
    packed = json.dumps(pair({NS + "mfa_time": instant - 3600}, {"auth_time": instant}))
    identity = validate(config, packed)
    assert identity.fresh() and not identity.fresh(mfa=True)


def test_authorization_asks_for_offline_access_and_a_code_only_when_needed(signed):
    config, *_ = signed
    state, nonce, verifier = new_transaction()

    def asked(**options):
        return parse_qs(
            urlsplit(authorization_url(config, state, nonce, verifier, **options)).query
        )

    plain = asked()
    assert plain["scope"] == ["openid email profile offline_access"]
    assert not {"acr_values", "prompt", "max_age"} & set(plain)
    code, password = asked(reauthenticate=True), asked(reauthenticate=True, mfa=False)
    for query in (code, password):
        assert (query["prompt"], query["max_age"]) == (["login"], ["0"])
    assert code["acr_values"] == [MFA_ACR] and "acr_values" not in password
    assert "acr_values" not in authorize(config, {}, False)


OLD, NEW = "v1.old-" + "a" * 40, "v1.new-" + "b" * 40


def answering(respond):
    return httpx.Client(transport=httpx.MockTransport(respond))


def test_exchange_keeps_an_optional_refresh_token(signed):
    config, uid, pair = signed
    _, nonce, verifier = new_transaction()

    def grant(**extra):
        body = {**pair(), "token_type": "Bearer", **extra}
        with answering(lambda _: httpx.Response(200, json=body)) as client:
            return exchange(config, "controlled-code", verifier, "registered-nonce", client)

    without, kept = grant(), grant(refresh_token=OLD)
    assert refresh_token(without) is None and set(json.loads(without)) == {
        "access_token",
        "id_token",
    }
    assert refresh_token(kept) == OLD and validate(config, kept).subject == uid
    assert 0 < seconds_left(kept) <= 240
    # The previous release reads the first two values only, so it can take over a session.
    assert list(json.loads(kept)) == ["access_token", "id_token", "refresh_token"]
    for unusable in ("short", "with space " * 5, 7, "x" * 4097):
        with pytest.raises(IdentityError):
            grant(refresh_token=unusable)
    # The whole sign-in has to fit the existing encrypted column.
    large = pair({"scope": "s" * 1500})
    with pytest.raises(IdentityError):
        grant(refresh_token="x" * 4096, **large)


def test_a_sign_in_that_fails_validation_ends_its_refresh_token(signed):
    config, _, pair = signed
    _, _, verifier = new_transaction()
    ended = []

    def respond(request):
        form = parse_qs(request.content.decode())
        if request.url.path == "/oauth/revoke":
            ended.append(form["token"][0])
            return httpx.Response(200)
        return httpx.Response(200, json={**pair(), "token_type": "Bearer", "refresh_token": OLD})

    with answering(respond) as client, pytest.raises(IdentityError):
        exchange(config, "controlled-code", verifier, "another-nonce", client)
    assert ended == [OLD]


def test_refresh_returns_a_validated_pair_and_its_successor(signed):
    config, uid, pair = signed
    asked = []

    def respond(request):
        assert request.url.path == "/oauth/token"
        assert request.headers["authorization"].startswith("Basic ")
        asked.append(parse_qs(request.content.decode()))
        return httpx.Response(200, json={**pair(), "token_type": "Bearer", "refresh_token": NEW})

    packed = json.dumps({**pair({"exp": 100, "iat": 1}), "refresh_token": OLD})
    with answering(respond) as client:
        renewed = refresh(config, packed, client)
    assert asked == [
        {"grant_type": ["refresh_token"], "refresh_token": [OLD], "onesa_product": ["ai"]}
    ]
    assert refresh_token(renewed) == NEW and validate(config, renewed).subject == uid
    with pytest.raises(IdentityError):
        refresh(config, json.dumps(pair()))


def test_a_confirmation_is_kept_as_it_was_given(signed):
    config, _, pair = signed
    given = int(time.time()) - 200
    plain = json.dumps({**pair({"exp": 100, "iat": 1}), "refresh_token": OLD})
    assert with_confirmation(plain, given, True) != plain
    # The renewed tokens name a newer code. That is no confirmation, so the old time stays.
    newer = {NS + "roles": ["administrator"], NS + "mfa_time": int(time.time())}

    def respond(_):
        return httpx.Response(
            200, json={**pair(newer), "token_type": "Bearer", "refresh_token": NEW}
        )

    for packed, kept in ((with_confirmation(plain, given, True), given), (plain, 0)):
        with answering(respond) as client:
            identity = validate(config, refresh(config, packed, client))
        assert (identity.confirmed_at, identity.confirmed_by_code) == (kept, bool(kept))
        assert identity.fresh(mfa=True) and identity.confirmed(mfa=True) is bool(kept)
        assert not identity.confirmed(mfa=True, max_age=100)


def admin_claims(role="administrator"):
    return {NS + "roles": [role], NS + "mfa_time": int(time.time())}


def signed_in(config, body):
    """What the server keeps after a sign-in that Auth0 answered like this."""
    answer = {"token_type": "Bearer", "refresh_token": OLD, **body}
    with answering(lambda _: httpx.Response(200, json=answer)) as client:
        return exchange(config, "controlled-code", "v" * 43, "registered-nonce", client)


def renewed_with(config, packed, body):
    """Renew once; return the new stored sign-in and the form that was sent."""
    asked = []

    def respond(request):
        asked.append({k: v[0] for k, v in parse_qs(request.content.decode()).items()})
        return httpx.Response(200, json={"token_type": "Bearer", "refresh_token": NEW, **body})

    with answering(respond) as client:
        packed = refresh(config, packed, client)
    return packed, asked[0]


SESSION = "s-+/=&%" + "a" * 30
CONFIRMED = ',"confirmed":{"at":1800000000,"code":true}'
PLAIN_FORM = {"grant_type": "refresh_token", "refresh_token": OLD, "onesa_product": "ai"}


@pytest.mark.parametrize("role", ["admin", "administrator"])
def test_an_administrators_renewals_send_the_session_of_the_sign_in(signed, role):
    config, _, pair = signed
    packed = signed_in(config, pair(admin_claims(role), {SESSION_CLAIM: SESSION, "sid": "s" * 32}))
    # The previous release reads the first three values only, so it can take over a session.
    assert list(json.loads(packed)) == ["access_token", "id_token", "refresh_token", "session"]
    given = int(time.time()) - 60
    packed = with_confirmation(packed, given, True)
    tokens = [OLD, NEW + "1", NEW + "2", NEW + "3"]
    # Later ID tokens leave the claim out or name another session; the first value stays.
    for later in ({}, {SESSION_CLAIM: "another-session"}, {SESSION_CLAIM: None}):
        token = tokens.pop(0)
        body = {**pair(admin_claims(role), later), "refresh_token": tokens[0]}
        packed, form = renewed_with(config, packed, body)
        assert form == {**PLAIN_FORM, "refresh_token": token, "onesa_session": SESSION}
        assert session_name(packed) == SESSION
        assert validate(config, packed).confirmed_at == given


def test_nobody_else_keeps_or_sends_a_session(signed):
    config, _, pair = signed
    # Not an ordinary user, whatever the ID token says.
    packed = signed_in(config, pair(None, {SESSION_CLAIM: SESSION}))
    assert "session" not in json.loads(packed)
    assert renewed_with(config, packed, pair(None, {SESSION_CLAIM: SESSION}))[1] == PLAIN_FORM
    # Not without a refresh token: there is no renewal to send it with.
    alone = signed_in(
        config, {**pair(admin_claims(), {SESSION_CLAIM: SESSION}), "refresh_token": None}
    )
    assert "session" not in json.loads(alone)
    # The provider's own session ID is not the value Onesa Identity knows.
    assert "session" not in json.loads(signed_in(config, pair(admin_claims(), {"sid": SESSION})))
    # Whoever stops being an administrator loses it, and a new one never had it.
    packed = signed_in(config, pair(admin_claims(), {SESSION_CLAIM: SESSION}))
    demoted, form = renewed_with(config, packed, pair())
    assert form["onesa_session"] == SESSION and "session" not in json.loads(demoted)
    promoted, _ = renewed_with(config, signed_in(config, pair()), pair(admin_claims()))
    assert "session" not in json.loads(promoted)


def test_a_sign_in_stored_before_this_release_renews_as_before(signed):
    config, _, pair = signed
    for claims in (None, admin_claims()):
        packed = json.dumps({**pair(claims), "refresh_token": OLD})
        renewed, form = renewed_with(config, packed, pair(claims))
        assert form == PLAIN_FORM
        assert list(json.loads(renewed)) == ["access_token", "id_token", "refresh_token"]


@pytest.mark.parametrize(
    "name", [None, 7, True, "", "a" * 7, "a" * 513, "with a space", "a" * 9 + "\n", ["a" * 20]]
)
def test_an_unusable_session_name_is_left_out(signed, name):
    config, _, pair = signed
    packed = signed_in(config, pair(admin_claims(), {SESSION_CLAIM: name}))
    assert "session" not in json.loads(packed)
    damaged = json.dumps({**json.loads(packed), "session": name})
    assert renewed_with(config, damaged, pair(admin_claims()))[1] == PLAIN_FORM


@pytest.mark.parametrize(
    "name", ["a" * 8, "a" * 512, "\\" * 512], ids=["short", "long", "long when stored"]
)
def test_a_session_name_never_costs_a_sign_in_or_a_confirmation(signed, name):
    config, _, pair = signed
    # Long tokens, so that the stored sign-in ends up around the limit of its column.
    body = pair({**admin_claims(), "scope": "s" * 700}, {SESSION_CLAIM: name})
    fixed = len(json.dumps({**body, "refresh_token": ""}, separators=(",", ":")))
    kept = set()
    for size in range(PACK_BYTES - 1100, PACK_BYTES + 3):
        token = "x" * (size - fixed)
        if size > PACK_BYTES:
            with pytest.raises(IdentityError):
                signed_in(config, {**body, "refresh_token": token})
            continue
        packed = signed_in(config, {**body, "refresh_token": token})
        assert len(packed) <= PACK_BYTES and refresh_token(packed) == token
        kept.add(session_name(packed) == name)
        if size + len(CONFIRMED) <= PACK_BYTES:  # What it needed before the name was kept.
            confirmed = with_confirmation(packed, int(time.time()), True)
            assert len(confirmed) <= PACK_BYTES and refresh_token(confirmed) == token
            assert json.loads(confirmed)["confirmed"]["code"] is True
    assert kept == {True, False}


@pytest.mark.parametrize("role", ["user", "administrator"])
def test_a_confirmation_needs_the_password_time_of_the_id_token(signed, role):
    config, _, pair = signed
    now = int(time.time())
    admin = role != "user"

    def proof(started, password, code=now):
        claims = {NS + "roles": [role], NS + "mfa_time": code}
        profile = {} if password is None else {"auth_time": password}
        identity = validate(config, json.dumps(pair(claims, profile)))
        return shared_identity.confirmation(identity, {"started": started, "mfa": admin})

    assert proof(now - 20, now - 10, now - 5) == (now - 5 if admin else now - 10, admin)
    assert proof(now, now - 5) is not None, "the clocks may differ a little"
    # A code time alone is no proof: a trusted browser gets one although nobody typed a code.
    assert proof(now - 20, None) is None
    assert proof(now - 20, 0) is None
    assert proof(now - 20, now - 26) is None
    assert (proof(now - 20, now - 10, now - 26) is None) is admin, "an old code"
    for unknown in (None, True, str(now)):
        assert proof(unknown, now) is None


@pytest.mark.parametrize(
    "damaged", ["yes", {}, {"at": True, "code": True}, {"at": "1", "code": True}, [1], None]
)
def test_a_damaged_confirmation_counts_as_none(signed, damaged):
    config, _, pair = signed
    identity = validate(config, json.dumps({**pair(), "confirmed": damaged}))
    assert identity.confirmed_at == 0 and not identity.confirmed()


def test_a_password_confirmation_is_not_a_code(signed):
    config, _, pair = signed
    identity = validate(config, with_confirmation(json.dumps(pair()), int(time.time()), False))
    assert identity.confirmed() and not identity.confirmed(mfa=True)


def broken_off():
    """An answer that stops before its end, although it already names a refusal."""
    yield b'{"error":"access_denied"'
    raise httpx.ReadTimeout("synthetic")


@pytest.mark.parametrize(
    ("answer", "status"),
    [
        (httpx.Response(400, json={"error": "invalid_grant"}), 401),
        (httpx.Response(400, json={"error": "access_denied"}), 401),
        (httpx.Response(401, json={"error": "access_denied"}), 401),
        (httpx.Response(403, json={"error": "invalid_grant"}), 401),
        (httpx.Response(400, json={"error": "invalid_request"}), 503),
        (httpx.Response(401, json={"error": "invalid_client"}), 503),
        (httpx.Response(403, json={"error": "unauthorized_client"}), 503),
        (httpx.Response(403, text="<html>blocked</html>"), 503),
        (httpx.Response(429, json={"error": "too_many_requests"}), 503),
        (httpx.Response(429, json={"error": "access_denied"}), 503),
        (httpx.Response(500, json={"error": "access_denied"}), 401),
        (httpx.Response(503, json={"error": "access_denied"}), 401),
        (httpx.Response(500, json={"error": "server_error"}), 503),
        (httpx.Response(500, json={"error": "invalid_grant"}), 503),
        (httpx.Response(500, json={"error": "invalid_client"}), 503),
        (httpx.Response(500, json={"error": "unauthorized_client"}), 503),
        (httpx.Response(500, json={"error": "Access_denied"}), 503),
        (httpx.Response(500, json={"error": ["access_denied"]}), 503),
        (httpx.Response(500, json="access_denied"), 503),
        (httpx.Response(500, text="access_denied"), 503),
        (httpx.Response(500, text='{"error":"access_denied"}' + " " * 70000), 503),
        (httpx.Response(500, content=broken_off()), 503),
        (httpx.Response(500), 503),
        (httpx.Response(502, text="<html>access_denied</html>"), 503),
        (httpx.Response(503, json={"error": "temporarily_unavailable"}), 503),
        (httpx.Response(302, headers={"location": "https://other.example"}), 503),
        (httpx.Response(200, text="not json"), 503),
        (httpx.Response(200, json=[]), 503),
        (httpx.Response(200, json={"token_type": "Bearer"}), 503),
        (httpx.Response(200, text="x" * 70000), 503),
        (httpx.ReadTimeout("synthetic"), 503),
        (httpx.ConnectError("synthetic"), 503),
    ],
)
def test_refresh_tells_a_refusal_from_a_temporary_problem(signed, answer, status, caplog):
    config, _, pair = signed

    def respond(_):
        if isinstance(answer, Exception):
            raise answer
        return answer

    packed = json.dumps({**pair(), "refresh_token": OLD})
    with answering(respond) as client, pytest.raises(IdentityError) as error:
        refresh(config, packed, client)
    assert error.value.status == status
    assert error.value.code == ("identity_rejected" if status == 401 else "identity_unavailable")
    shown = repr(error.value) + error.value.message + caplog.text
    assert OLD not in shown and json.loads(packed)["access_token"] not in shown


def test_a_code_exchange_counts_every_server_error_as_temporary(signed):
    config, *_ = signed
    denied = httpx.Response(500, json={"error": "access_denied"})
    with answering(lambda _: denied) as client, pytest.raises(IdentityError) as error:
        exchange(config, "controlled-code", "v" * 43, "registered-nonce", client)
    assert (error.value.status, error.value.code) == (503, "identity_unavailable")


def test_refresh_requires_rotation_and_the_same_person(signed):
    config, _, pair = signed
    packed = json.dumps({**pair(), "refresh_token": OLD})
    other = str(uuid4())
    # The last column says whether an unusable successor has to be ended.
    for body, ended in [
        (pair(), []),
        ({**pair(), "refresh_token": OLD}, []),
        ({**pair({NS + "user_id": other}), "refresh_token": NEW}, [NEW]),
        ({**pair({"sub": "auth0|other"}, {"sub": "auth0|other"}), "refresh_token": NEW}, [NEW]),
        ({**pair({"aud": "https://other.example"}), "refresh_token": NEW}, [NEW]),
        ({**pair({NS + "products": ["robot"]}), "refresh_token": NEW}, [NEW]),
    ]:
        revoked = []

        def respond(request, body=body, revoked=revoked):
            if request.url.path == "/oauth/revoke":
                revoked.append(parse_qs(request.content.decode())["token"][0])
                return httpx.Response(200)
            return httpx.Response(200, json={**body, "token_type": "Bearer"})

        with answering(respond) as client, pytest.raises(IdentityError) as error:
            refresh(config, packed, client)
        assert error.value.status in {401, 403} and revoked == ended


def test_ending_a_refresh_token_never_raises_or_logs(signed, caplog):
    config, *_ = signed
    caplog.set_level("DEBUG")

    def failing(_):
        raise httpx.ConnectTimeout("synthetic")

    for respond, done in [
        (lambda _: httpx.Response(200), True),
        (lambda _: httpx.Response(503), False),
        (failing, False),
    ]:
        with answering(respond) as client:
            assert revoke_refresh(config, OLD, client) is done
    assert revoke_refresh(config, OLD, client) is False, "also over a closed connection"
    assert OLD not in caplog.text
