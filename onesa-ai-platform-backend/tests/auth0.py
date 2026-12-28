"""A stand-in for managed Auth0 that behaves like the real one, awkward parts included.

Its access tokens last 300 seconds and name the tenant's UserInfo endpoint beside the API.
Refresh tokens rotate, and presenting a used one ends the whole family. Every renewal runs
the sign-in rules again. No network is involved.
"""

import base64
import hashlib
import json
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import cache
from typing import Any
from urllib.parse import parse_qs, unquote_plus, urlsplit
from uuid import uuid4

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from app.managed_oidc import MFA_ACR, NS

ISSUER = "https://auth.example.test/"
USERINFO = "https://example-tenant.eu.auth0.com/userinfo"
AUDIENCE = "https://api.ai.example.test"
CLIENT_ID = "ai-web"
CLIENT_SECRET = "synthetic+secret/" + "x" * 30
ADMINISTRATOR_SECONDS = 8 * 3600
# The name Onesa Identity's sign-in rule uses. Written out, not imported from the app:
# a different name on either side fails silently, so a change in the app must fail here.
SESSION_CLAIM = "https://onesa.eu/session"


@cache
def signing_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


def public_jwks() -> str:
    public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(signing_key().public_key()))
    return json.dumps({"keys": [{**public, "kid": "fixture"}]})


def signed(claims: dict[str, Any]) -> str:
    return jwt.encode(claims, signing_key(), algorithm="RS256", headers={"kid": "fixture"})


def unsigned(token: str) -> dict[str, Any]:
    return jwt.decode(token, options={"verify_signature": False})


@dataclass
class Person:
    email: str
    role: str = "user"
    allowed: bool = True
    user_id: str = field(default_factory=lambda: str(uuid4()))
    sub: str = field(default_factory=lambda: "auth0|" + secrets.token_hex(8))


@dataclass
class Family:
    """One sign-in and every refresh token that came from it.

    code_time is what the live rules report on every renewal. It can move forward without
    this application: the person signed in to another product, or used a trusted browser.
    """

    person: Person
    current: str
    password_time: int
    code_time: int
    # The random name of this sign-in with a code. Only the sign-in brings it; a renewal finds
    # the code only if the application sends the same value back.
    session: str = field(default_factory=lambda: "s-" + secrets.token_urlsafe(24))
    used: set[str] = field(default_factory=set)
    alive: bool = True


class Auth0:
    def __init__(self) -> None:
        self.guard = threading.Lock()
        self.pending: dict[str, dict[str, Any]] = {}
        self.families: list[Family] = []
        self.secrets: set[str] = set()
        self.offline_access = True
        self.repeats_auth_time = False
        self.checks_codes = True
        self.names_session = True
        # Auth0 is reported to answer 500 when a sign-in rule refuses a renewal.
        self.denial_status = 403
        self.forms: list[dict[str, str]] = []
        self.delay = 0.0
        # What the next renewals meet, in order; afterwards they are answered normally.
        self.trouble: list[Any] = []
        self.outage: Any = None
        self.revocation_outage: Any = None
        self.renewals = 0
        self.reused = 0
        self.revoked: list[str] = []
        # Called while a revocation is under way, to look at what the application holds then.
        self.on_revoke: Callable[[], None] = lambda: None

    def client(self, patience: float = 5.0) -> httpx.Client:
        return httpx.Client(transport=httpx.MockTransport(self.handle), timeout=patience)

    # The browser's part of a sign-in.

    def approve(
        self,
        authorize_url: str,
        person: Person,
        *,
        code: bool | None = None,
        password_age: int = 0,
        code_age: int = 0,
    ) -> tuple[str, str]:
        """Sign in at the hosted page and return the state and authorization code."""
        query = {key: value[0] for key, value in parse_qs(urlsplit(authorize_url).query).items()}
        assert query["client_id"] == CLIENT_ID and query["audience"] == AUDIENCE
        instant = int(time.time())
        entered = person.role != "user" if code is None else code
        grant = "code-" + secrets.token_urlsafe(24)
        self.pending[grant] = {
            "person": person,
            "query": query,
            "password_time": instant - password_age,
            "code_time": instant - code_age if entered else 0,
        }
        return query["state"], grant

    @staticmethod
    def asks_for_code(authorize_url: str) -> bool:
        return parse_qs(urlsplit(authorize_url).query).get("acr_values") == [MFA_ACR]

    # The server-to-server part.

    def handle(self, request: httpx.Request) -> httpx.Response:
        raw = base64.b64decode(request.headers["authorization"].removeprefix("Basic ")).decode()
        name, _, secret = raw.partition(":")
        if (unquote_plus(name), unquote_plus(secret)) != (CLIENT_ID, CLIENT_SECRET):
            return httpx.Response(401, json={"error": "invalid_client"})
        form = {key: value[0] for key, value in parse_qs(request.content.decode()).items()}
        if request.url.path == "/oauth/revoke":
            return self.revoke(request, form)
        assert request.url.path == "/oauth/token"
        if form["grant_type"] == "authorization_code":
            return self.exchange(form)
        assert form["grant_type"] == "refresh_token"
        self.forms.append(form)
        return self.renew(request, form["refresh_token"], form.get("onesa_session"))

    def exchange(self, form: dict[str, str]) -> httpx.Response:
        with self.guard:
            sign_in = self.pending.pop(form["code"], None)
            if sign_in is None:
                return httpx.Response(403, json={"error": "invalid_grant"})
            query = sign_in["query"]
            challenge = hashlib.sha256(form["code_verifier"].encode()).digest()
            assert query["code_challenge"] == (
                base64.urlsafe_b64encode(challenge).decode().rstrip("=")
            )
            family = Family(
                sign_in["person"],
                "v1." + secrets.token_urlsafe(40),
                sign_in["password_time"],
                sign_in["code_time"],
            )
            # Auth0's own `sid` is a different value, so that no test can rely on it.
            profile = {"nonce": query["nonce"], "sid": secrets.token_urlsafe(24)}
            if self.names_session and family.code_time:
                profile[SESSION_CLAIM] = family.session
                self.secrets.add(family.session)
            if "max_age" in query:
                profile["auth_time"] = family.password_time
            offline = self.offline_access and "offline_access" in query["scope"].split()
            if offline:
                self.families.append(family)
            return self.tokens(family, profile, refresh=offline)

    def renew(self, request: httpx.Request, token: str, session: str | None) -> httpx.Response:
        if self.delay:
            time.sleep(self.delay)
        with self.guard:
            self.renewals += 1
            met = self.trouble.pop(0) if self.trouble else self.outage
            if met == "timeout":
                raise httpx.ReadTimeout("synthetic timeout", request=request)
            if isinstance(met, httpx.Response):
                return met
            if isinstance(met, int):
                return httpx.Response(met, json={"error": "temporarily_unavailable"})
            family = next(
                (row for row in self.families if token == row.current or token in row.used), None
            )
            if family is None or not family.alive:
                return httpx.Response(403, json={"error": "invalid_grant"})
            if token in family.used:
                self.reused += 1
                family.alive = False
                return httpx.Response(403, json={"error": "invalid_grant"})
            person = family.person
            late = self.checks_codes and (
                session != family.session or time.time() - family.code_time >= ADMINISTRATOR_SECONDS
            )
            if not person.allowed or (person.role != "user" and late):
                return httpx.Response(
                    self.denial_status,
                    json={
                        "error": "access_denied",
                        "error_description": "Onesa access is unavailable for this application.",
                    },
                )
            family.used.add(token)
            if met == "same token":
                family.current = token
            elif met != "no successor":
                family.current = "v1." + secrets.token_urlsafe(40)
            profile = {"auth_time": family.password_time} if self.repeats_auth_time else {}
            answer = self.tokens(family, profile, refresh=met != "no successor")
            if met == "answer lost":
                raise httpx.ReadTimeout("synthetic timeout", request=request)
            return answer

    def revoke(self, request: httpx.Request, form: dict[str, str]) -> httpx.Response:
        assert form["token_type_hint"] == "refresh_token"
        self.on_revoke()
        with self.guard:
            self.revoked.append(form["token"])
            if self.revocation_outage == "timeout":
                raise httpx.ConnectTimeout("synthetic timeout", request=request)
            if self.revocation_outage:
                return httpx.Response(self.revocation_outage)
            for family in self.families:
                if form["token"] == family.current or form["token"] in family.used:
                    family.alive = False
            return httpx.Response(200)

    def tokens(self, family: Family, profile: dict[str, Any], *, refresh: bool) -> httpx.Response:
        instant, person = int(time.time()), family.person
        shared = {"iss": ISSUER, "sub": person.sub, "iat": instant, "azp": CLIENT_ID}
        access = {
            **shared,
            "aud": [AUDIENCE, USERINFO],
            "exp": instant + 300,
            "scope": "openid email profile offline_access",
            NS + "user_id": person.user_id,
            NS + "products": ["ai"],
            NS + "roles": [person.role],
        }
        if family.code_time:
            access[NS + "mfa_time"] = family.code_time
        body = {
            "access_token": signed(access),
            "id_token": signed(
                {
                    "iss": ISSUER,
                    "sub": person.sub,
                    "iat": instant,
                    "aud": CLIENT_ID,
                    "exp": instant + 36000,
                    "email": person.email,
                    "email_verified": True,
                    "name": "Synthetic Person",
                    **profile,
                }
            ),
            "token_type": "Bearer",
            "expires_in": 300,
        }
        if refresh:
            body["refresh_token"] = family.current
        self.secrets.update(body[key] for key in ("access_token", "id_token"))
        self.secrets.add(family.current)
        return httpx.Response(200, json=body)

    def family(self, person: Person) -> Family:
        """The person's newest sign-in."""
        return [row for row in self.families if row.person is person][-1]
