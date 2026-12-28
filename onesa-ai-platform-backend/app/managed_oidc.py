"""Managed OIDC Code/PKCE. Public keys are provisioned independently of the issuer."""

import hmac
import json
import re
import time
from typing import Any
from urllib.parse import urlencode
from uuid import UUID

import httpx
import jwt

from app.onesa_identity import (
    PRODUCT_ROLES,
    Identity,
    IdentityConfig,
    IdentityError,
    _request,
    client_credentials,
    http_client,
)

NS = "https://onesa.eu/claims/"
MFA_ACR = "http://schemas.openid.net/pape/policies/2007/06/multi-factor"
ADMINISTRATORS = frozenset({"admin", "administrator"})
# An administrator stays signed in for up to eight hours after the security code.
ADMINISTRATOR_SECONDS = 8 * 3600
# The provider's clock and ours may differ by this much. It never extends an expiry.
CLOCK_SECONDS = 5
REFRESH_TOKEN = re.compile(r"[A-Za-z0-9._~+/=-]{20,4096}")
# The random name the sign-in rules give an administrator's sign-in with a code, in its ID
# token. Onesa Identity keeps the code under it. It is not the ID token's `sid`.
SESSION_CLAIM = "https://onesa.eu/session"
SESSION_NAME = re.compile(r"[!-~]{8,512}")
# The longest stored sign-in that still fits its encrypted column.
PACK_BYTES = 5900
# The provider gave new tokens, but our own checks did not take them.
UNUSABLE = (200, "")
# Auth0 names its UserInfo endpoint after the tenant, also behind a custom domain.
TENANT_USERINFO = re.compile(r"https://[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)?\.auth0\.com/userinfo")


def exact_audience(value: Any, expected: str) -> bool:
    """Accept only the exact product/client audience, never an additional audience."""
    return value == expected or (
        isinstance(value, list) and len(value) == 1 and value[0] == expected
    )


def resource_audience(value: Any, config: IdentityConfig) -> bool:
    """Accept this API alone, or this API with the provider's own UserInfo endpoint.

    Auth0 adds that endpoint to every access token requested with `openid`. A token
    that was also issued for another API is refused.
    """
    if value == config.audience:
        return True
    if not isinstance(value, list) or len(value) != 2 or value.count(config.audience) != 1:
        return False
    other = value[0] if value[1] == config.audience else value[1]
    return isinstance(other, str) and (
        other == config.issuer + "userinfo" or TENANT_USERINFO.fullmatch(other) is not None
    )


def rejected(answer: tuple[int, str] = (0, "")) -> IdentityError:
    return IdentityError(
        "identity_rejected", "Your Onesa session is no longer valid", answer=answer
    )


def unavailable(answer: tuple[int, str] = (0, "")) -> IdentityError:
    return IdentityError(
        "identity_unavailable", "Onesa sign-in is temporarily unavailable", 503, answer=answer
    )


def authorize(config: IdentityConfig, params: dict[str, str], code_required: bool) -> str:
    # With offline_access the provider may return a rotating refresh token. It is kept
    # encrypted on the server; without one, a sign-in ends with its first access token.
    params = {
        **params,
        "scope": "openid email profile offline_access",
        "audience": config.audience,
    }
    if code_required:
        params["acr_values"] = MFA_ACR
    return config.issuer + "authorize?" + urlencode(params)


def public_keys(raw: str) -> dict[str, Any]:
    keys = json.loads(raw)["keys"]
    if not isinstance(keys, list) or not 1 <= len(keys) <= 8:
        raise ValueError("Provision a bounded current/next RSA signing key set")
    by_id = {}
    for key in keys:
        if (
            not isinstance(key, dict)
            or key.get("kty") != "RSA"
            or key.get("alg", "RS256") != "RS256"
            or key.get("use", "sig") != "sig"
            or "verify" not in key.get("key_ops", ["verify"])
            or set(key).intersection({"d", "p", "q", "dp", "dq", "qi", "oth", "k"})
            or not isinstance(key.get("kid"), str)
            or not 0 < len(key["kid"]) <= 200
            or key["kid"] in by_id
        ):
            raise ValueError("Invalid or duplicate public signing key")
        public = jwt.PyJWK.from_dict(key, algorithm="RS256").key
        if getattr(public, "key_size", 0) < 2048:
            raise ValueError("Signing key must have at least 2048 bits")
        by_id[key["kid"]] = public
    return by_id


def claims(config: IdentityConfig, token: str, audience: str) -> dict[str, Any]:
    if not isinstance(token, str) or not 20 <= len(token) <= 12000:
        raise rejected()
    header = jwt.get_unverified_header(token)
    if header.get("alg") != "RS256" or header.get("crit"):
        raise rejected()
    kid = header.get("kid")
    if not isinstance(kid, str):
        raise rejected()
    key = public_keys(config.public_jwks).get(kid)
    if key is None:
        raise rejected()
    value = jwt.decode(
        token,
        key,
        algorithms=["RS256"],
        issuer=config.issuer,
        audience=audience,
        leeway=CLOCK_SECONDS,
        options={"require": ["sub", "iss", "aud", "iat", "exp"]},
    )
    # The tolerance is for a provider clock slightly ahead of ours, never for an old token.
    if type(value["exp"]) is not int or value["exp"] <= time.time():
        raise rejected()
    return value


def validate(config: IdentityConfig, packed: str, nonce: str | None = None) -> Identity:
    try:
        pair = json.loads(packed)
        access = claims(config, pair["access_token"], config.audience)
        profile = claims(config, pair["id_token"], config.client_id)
        # PyJWT's audience check accepts a matching member of a larger aud list.
        # This application contract is narrower for both tokens.
        if not resource_audience(access.get("aud"), config) or not exact_audience(
            profile.get("aud"), config.client_id
        ):
            raise rejected()
        if nonce is not None and (
            not isinstance(profile.get("nonce"), str)
            or not hmac.compare_digest(profile["nonce"], nonce)
        ):
            raise rejected()
        if access["sub"] != profile["sub"] or profile.get("email_verified") is not True:
            raise rejected()
        if "azp" in access and access["azp"] != config.client_id:
            raise rejected()
        if (
            "azp" in profile
            and profile["azp"] != config.client_id
            or isinstance(profile["aud"], list)
            and len(profile["aud"]) > 1
            and profile.get("azp") != config.client_id
        ):
            raise rejected()
        if (
            type(access["exp"]) is not int
            or type(access["iat"]) is not int
            or not (0 < access["exp"] - access["iat"] <= 300)
        ):
            raise rejected()
        stable_id = access[NS + "user_id"]
        if not isinstance(stable_id, str) or str(UUID(stable_id)) != stable_id:
            raise rejected()
        roles = access.get(NS + "roles")
        if (
            access.get(NS + "products") != [config.product]
            or not isinstance(roles, list)
            or len(roles) != 1
            or roles[0] not in PRODUCT_ROLES[config.product]
        ):
            raise IdentityError("application_access_required", "Onesa product access required", 403)
        email, name = profile["email"], profile.get("name") or profile["email"]
        if (
            not isinstance(email, str)
            or not re.fullmatch(r"[^\s@]{1,64}@[^\s@]{1,189}", email)
            or len(email) > 254
            or not isinstance(name, str)
            or not 0 < len(name.strip()) <= 200
        ):
            raise rejected()
        factor = access.get(NS + "mfa_time", 0)
        authenticated = profile.get("auth_time", 0)
        now = int(time.time())
        if any(
            type(t) is not int or not 0 <= t <= now + CLOCK_SECONDS for t in [factor, authenticated]
        ):
            raise rejected()
        if factor > access["iat"] + CLOCK_SECONDS:
            raise rejected()  # A code cannot be entered after its token was issued.
        factor, authenticated = min(factor, now), min(authenticated, now)
        # Ordinary administrator access follows a security code by up to eight hours.
        # Sensitive actions ask for a confirmation through Identity.confirmed(mfa=True).
        if roles[0] in ADMINISTRATORS and (not factor or now - factor >= ADMINISTRATOR_SECONDS):
            raise IdentityError(
                "identity_mfa_required", "Complete MFA for administrator access", 403
            )
        confirmed_at, by_code = confirmation(packed)
        return Identity(
            config.issuer,
            stable_id,
            email.casefold(),
            name.strip(),
            min(access["exp"], profile["exp"]),
            max(factor, authenticated),
            ("mfa",) if factor else (),
            (),
            (config.product,),
            {config.product: roles[0]},
            (),
            mfa_time=factor,
            password_time=authenticated,
            confirmed_at=confirmed_at,
            confirmed_by_code=by_code,
        )
    except IdentityError:
        raise
    except (ValueError, KeyError, TypeError, jwt.PyJWTError, AttributeError, RecursionError):
        raise rejected() from None


def _stored(packed: str) -> dict[str, Any]:
    try:
        value = json.loads(packed)
    except (ValueError, TypeError, RecursionError):
        return {}
    return value if isinstance(value, dict) else {}


def _unverified(token: Any) -> dict[str, Any]:
    """Read a token this server validated before it was stored. Never use it for access."""
    try:
        return jwt.decode(token, options={"verify_signature": False})
    except (jwt.PyJWTError, ValueError, TypeError, AttributeError, RecursionError):
        return {}


def refresh_token(packed: str) -> str | None:
    """Return the refresh token kept with a stored sign-in, if the provider gave one."""
    value = _stored(packed).get("refresh_token")
    return value if isinstance(value, str) and REFRESH_TOKEN.fullmatch(value) else None


def session_name(packed: str) -> str | None:
    """Return the session name kept with an administrator's sign-in, if there is one."""
    value = _stored(packed).get("session")
    return value if isinstance(value, str) and SESSION_NAME.fullmatch(value) else None


def _with_session_name(packed: str, name: Any) -> str:
    """Keep the session name of an administrator's sign-in; without a usable one change nothing.

    Onesa Identity finds the security code by it. It proves nothing here and never ends a
    sign-in: if it does not fit, the administrator only has to sign in again sooner.
    """
    if not isinstance(name, str) or not SESSION_NAME.fullmatch(name):
        return packed
    value = json.dumps({**_stored(packed), "session": name}, separators=(",", ":"))
    return value if len(value.encode()) <= PACK_BYTES else packed


def confirmation(packed: str) -> tuple[int, bool]:
    """When the person confirmed this sign-in, zero if never, and whether with a code."""
    kept = _stored(packed).get("confirmed")
    if not isinstance(kept, dict) or type(kept.get("at")) is not int:
        return 0, False
    return kept["at"], kept.get("code") is True


def with_confirmation(packed: str, at: int, by_code: bool) -> str:
    """Record a confirmation in the sign-in that proved it; only the callback does this."""
    value = {**_stored(packed), "confirmed": {"at": at, "code": by_code}}
    value.pop("session", None)  # Added again below, so that it never stands in the way.
    confirmed = _bounded(json.dumps(value, separators=(",", ":")))
    return _with_session_name(confirmed, session_name(packed))


def seconds_left(packed: str) -> float:
    """How long the stored token pair is still good for; zero or less once it has ended."""
    pair = _stored(packed)
    ends: list[int] = []
    for key in ("access_token", "id_token"):
        end = _unverified(pair.get(key)).get("exp")
        if type(end) is not int:
            return 0.0
        ends.append(end)
    return min(ends) - time.time()


def _pack(data: dict[str, Any], successor: str | None, confirmed: Any = None) -> str:
    pair = {key: data.get(key) for key in ("access_token", "id_token")}
    if str(data.get("token_type", "")).lower() != "bearer" or not all(
        isinstance(token, str) and token for token in pair.values()
    ):
        raise unavailable(UNUSABLE)
    if successor is not None:
        pair["refresh_token"] = successor
    if confirmed is not None:
        pair["confirmed"] = confirmed
    return json.dumps(pair, separators=(",", ":"))


def _bounded(packed: str) -> str:
    # Preserve the existing encrypted-token column bound; fail before writing any session.
    if len(packed.encode()) > PACK_BYTES:
        raise rejected()
    return packed


def exchange(
    config: IdentityConfig, code: str, verifier: str, nonce: str, client: httpx.Client | None = None
) -> str:
    if not code or len(code) > 4096 or not re.fullmatch(r"[A-Za-z0-9._~-]{43,128}", verifier):
        raise rejected()
    data = _request(
        config,
        "oauth/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": verifier,
            "redirect_uri": config.redirect_uri,
        },
        client=client,
    )
    granted = data.get("refresh_token")
    if granted is not None and not (isinstance(granted, str) and REFRESH_TOKEN.fullmatch(granted)):
        raise rejected()
    try:
        packed = _bounded(_pack(data, granted))
        identity = validate(config, packed, nonce)
    except IdentityError:
        if granted is not None:
            revoke_refresh(config, granted, client)
        raise
    # Only a sign-in names the session, so an administrator's renewals carry the name on.
    if granted is None or identity.product_roles[config.product] not in ADMINISTRATORS:
        return packed
    return _with_session_name(packed, _unverified(data["id_token"]).get(SESSION_CLAIM))


def _refused(error: IdentityError) -> bool:
    """Whether the provider ended this sign-in, rather than failing to answer for it."""
    status, reason = error.answer
    if reason in {"invalid_client", "unauthorized_client"}:
        return False  # Our own registration is wrong; the person did nothing.
    if status == 400:
        return reason in {"invalid_grant", "access_denied"}
    if status >= 500:
        # Auth0 may answer 500 when a sign-in rule refuses a renewal. All else is an outage.
        return reason == "access_denied"
    # The provider always names its reason. A bare page comes from something in between.
    return status in {401, 403} and bool(reason)


def refresh(
    config: IdentityConfig,
    packed: str,
    client: httpx.Client | None = None,
    *,
    patience: float = 5.0,
) -> str:
    """Exchange the stored refresh token once for a new validated pair and its successor.

    The provider runs Onesa's sign-in rules again, so a removed grant or a blocked
    account is refused here. A temporary problem is reported as status 503. The caller
    must hold the family lock and store the result at once: the old token is spent.

    A recorded confirmation is carried over as it is. The new tokens cannot renew it.

    Auth0 names no session at a renewal. An administrator's renewal therefore sends the name
    kept from the sign-in, so that Onesa Identity finds the security code and its real time.
    """
    token = refresh_token(packed)
    if token is None:
        raise rejected()
    stored = _stored(packed)
    before = _unverified(stored.get("access_token"))
    form = {
        "grant_type": "refresh_token",
        "refresh_token": token,
        # Identity checks this product's grant again for every renewal.
        "onesa_product": config.product,
    }
    name = session_name(packed)
    if name is not None and before.get(NS + "roles") in [[role] for role in ADMINISTRATORS]:
        form["onesa_session"] = name
    try:
        data = _request(
            config,
            "oauth/token",
            data=form,
            client=client,
            patience=patience,
        )
    except IdentityError as error:
        raise (rejected if _refused(error) else unavailable)(error.answer) from None
    successor = data.get("refresh_token")
    renewed = _pack(
        data, successor if isinstance(successor, str) else None, stored.get("confirmed")
    )
    # Rotation is required: never keep renewing with one token.
    if successor == token or refresh_token(renewed) is None:
        raise rejected(UNUSABLE)
    try:
        identity = validate(config, _bounded(renewed))
        after = _unverified(_stored(renewed)["access_token"])
        if identity.subject != before.get(NS + "user_id") or after.get("sub") != before.get("sub"):
            raise rejected()
    except IdentityError as error:
        error.answer = UNUSABLE
        revoke_refresh(config, str(successor), client)
        raise
    if identity.product_roles[config.product] not in ADMINISTRATORS:
        return renewed
    return _with_session_name(renewed, name)


def revoke_refresh(
    config: IdentityConfig, token: str, client: httpx.Client | None = None, *, patience: float = 3.0
) -> bool:
    """Ask the provider to end a refresh token. Best effort: it never raises or logs."""
    connection = client
    try:
        connection = client or http_client(patience)
        with connection.stream(
            "POST",
            config.issuer + "oauth/revoke",
            auth=client_credentials(config),
            data={"token": token, "token_type_hint": "refresh_token"},
            headers={"Accept": "application/json"},
            follow_redirects=False,
            timeout=httpx.Timeout(patience, connect=min(patience, 2.0)),
        ) as response:
            return response.status_code == 200
    except Exception:
        return False
    finally:
        if client is None and connection is not None:
            connection.close()
