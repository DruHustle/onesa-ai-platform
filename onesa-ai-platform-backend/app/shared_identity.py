"""Shared Onesa sign-in adapter for native AI ownership and host-only sessions."""

import json
import re
import secrets
import time
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode, urlsplit
from uuid import UUID

from argon2.exceptions import InvalidHashError, VerificationError
from cryptography.fernet import Fernet, InvalidToken
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import Field
from sqlalchemy import delete, or_, select, true, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app import managed_oidc
from app.auth import DB, authenticated, digest, hasher, origin, throttle
from app.errors import fail
from app.identity_renewal import Renewals, forget, lock_family, opened
from app.models import (
    AuthSession,
    IdentityAudit,
    IdentitySession,
    IdentityTransaction,
    SharedIdentity,
    User,
    now,
)
from app.onesa_identity import (
    Identity,
    IdentityConfig,
    IdentityError,
    authorization_url,
    exchange_code,
    new_transaction,
    pkce_challenge,
    revoke_session,
    validate_session,
)
from app.schemas import PasswordProof, Strict

router = APIRouter(prefix="/api/v1/auth/onesa", tags=["shared Onesa identity"])
FLOW_COOKIE = "onesa_identity_flow"


class Start(Strict):
    next: str = Field(default="/", max_length=1000)
    reauthenticate: bool = False
    mobile: bool = False
    code_challenge: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{43}$")


class MobileExchange(Strict):
    state: str = Field(pattern=r"^native_[A-Za-z0-9_-]{43}$")
    code: str = Field(min_length=1, max_length=4096)
    code_verifier: str = Field(min_length=43, max_length=128, pattern=r"^[A-Za-z0-9._~-]+$")


class Authorization(Strict):
    authorize_url: str


class Method(Strict):
    enabled: bool
    account_url: str | None = None


class Link(PasswordProof):
    email: str = Field(min_length=3, max_length=254)


def configuration(request: Request, *, native: bool = False) -> IdentityConfig:
    config = request.app.state.settings
    if not config.identity_enabled:
        fail(404, "identity_disabled", "Shared Onesa sign-in is not enabled")
    if native and not config.identity_mobile_enabled:
        fail(404, "native_identity_disabled", "Native Onesa sign-in is not configured")
    return IdentityConfig(
        config.identity_issuer,
        config.identity_client_id,
        config.identity_client_secret,
        config.identity_callback_url,
        "ai",
        config.environment in {"development", "test"},
        config.identity_audience,
        config.identity_public_jwks,
        config.identity_mapping_issuer,
        config.identity_account_url,
    )


def cipher(request: Request) -> Fernet:
    return Fernet(request.app.state.settings.identity_encryption_key.encode("ascii"))


def encrypt(request: Request, value: str) -> str:
    return cipher(request).encrypt(value.encode()).decode("ascii")


def decrypt(request: Request, value: str) -> str:
    try:
        return cipher(request).decrypt(value.encode("ascii")).decode()
    except (InvalidToken, ValueError, UnicodeError):
        fail(401, "identity_rejected", "Your Onesa session is no longer valid")


def safe_next(value: str) -> str:
    parsed = urlsplit(value)
    if (
        not value.startswith("/")
        or value.startswith("//")
        or "\\" in value
        or any(ord(char) < 32 for char in value)
        or parsed.scheme
        or parsed.netloc
        or parsed.fragment
        or "%" in parsed.path
        or parsed.path.startswith("/api/")
    ):
        fail(422, "invalid_return_path", "Choose an application page to return to")
    return value


def live_identity(request: Request, token: str) -> Identity:
    try:
        identity = validate_session(configuration(request), token)
    except IdentityError as error:
        fail(error.status, error.code, error.message)
    request.state.onesa_identity = identity
    return identity


def renewals(request: Request) -> Renewals:
    result: Renewals = request.app.state.identity_renewals
    return result


def release_sessions(
    request: Request, db: Session, user_id: UUID, session_ids: Sequence[UUID]
) -> None:
    """Drop the stored sign-in of sessions that have ended. Commit their end first."""
    renewals(request).release(db, configuration(request), cipher(request), user_id, session_ids)


def end_sign_ins(request: Request, tokens: set[str]) -> None:
    """End refresh tokens that no session here holds. Best effort and bounded.

    The provider may be slow: commit or roll back first, so no lock or connection waits for it.
    """
    if tokens:
        renewals(request).revoke(configuration(request), tokens)


def drop_account_sign_ins(db: Session, request: Request, user_id: UUID) -> set[str]:
    """Remove every stored sign-in of an account about to be deleted, in its transaction.

    A renewal that is still running then finds no session and ends its own new token.
    """
    return forget(db, cipher(request), user_id, true())


def forget_ended(db: Session, request: Request, user_id: UUID) -> set[str]:
    """Keep no token of a session that has ended or was replaced; part of a new sign-in.

    Returns the tokens to end after the commit. One that another device still uses is left out.
    """
    ended = or_(AuthSession.revoked_at.is_not(None), AuthSession.expires_at <= now())
    return forget(db, cipher(request), user_id, ended)


def abandoned_tokens(request: Request, payloads: Sequence[str]) -> set[str]:
    """Return the refresh tokens of sign-ins that never got past connecting an old account."""
    found = set()
    for encrypted in payloads:
        payload = json.loads(opened(cipher(request), encrypted) or "{}")
        if payload.get("pending_link") is True:
            found.add(managed_oidc.refresh_token(payload["token"]))
    return {token for token in found if token is not None}


def hold_family(db: Session, user_id: UUID) -> None:
    """Wait for a running renewal before copying its token. User and session rows come first."""
    try:
        lock_family(db, user_id)
    except SQLAlchemyError:
        db.rollback()
        fail(503, "identity_unavailable", "Onesa sign-in is temporarily unavailable")


def authenticate_shared(
    request: Request, db: Session, user: User, session: AuthSession, *, reads_only: bool = False
) -> Identity:
    """Check the central sign-in, renewing it first when needed.

    reads_only says the caller holds no lock and no unsaved work, so its connection can go
    back to the pool while a renewal runs.
    """
    user_id, session_id = user.id, session.id
    try:
        return _authenticate_shared(request, db, user_id, session_id, reads_only)
    except HTTPException as error:
        if error.status_code in {401, 403}:
            # Explicitly rejected authority must never revive when access is
            # later restored. Discard pending work before committing only the
            # local revocation; generation checks also use this boundary.
            db.rollback()
            db.execute(
                update(AuthSession)
                .where(AuthSession.id == session_id, AuthSession.revoked_at.is_(None))
                .values(revoked_at=now())
            )
            db.commit()
            release_sessions(request, db, user_id, [session_id])
            request.state.onesa_identity = None
            request.state.onesa_user_id = None
        # Temporary issuer failures remain retryable on the same valid session.
        raise


def _authenticate_shared(
    request: Request, db: Session, user_id: UUID, session_id: UUID, reads_only: bool
) -> Identity:
    record = db.get(IdentitySession, session_id, populate_existing=True)
    if record is None or record.issuer != request.app.state.settings.identity_issuer:
        fail(401, "shared_sign_in_required", "Continue with your Onesa account")
    subject, token = record.subject, decrypt(request, record.encrypted_token)
    if Renewals.due(token):
        if reads_only:
            db.commit()
        try:
            token = renewals(request).renew(
                configuration(request), cipher(request), user_id, session_id, token
            )
        except IdentityError as error:
            fail(error.status, error.code, error.message)
        # The renewal used its own connection; this session may still hold the old row.
        db.get(IdentitySession, session_id, populate_existing=True)
    identity = live_identity(request, token)
    if identity.subject != subject:
        fail(401, "identity_rejected", "Your Onesa session is no longer valid")
    # The issuer call can take several seconds. A concurrent local logout or
    # account disable must not be hidden by SQLAlchemy's earlier identity map.
    current_user = db.scalar(
        select(User).where(User.id == user_id).execution_options(populate_existing=True)
    )
    current_session = db.scalar(
        select(AuthSession)
        .where(AuthSession.id == session_id)
        .execution_options(populate_existing=True)
    )
    if (
        current_user is None
        or current_user.status != "active"
        or current_session is None
        or current_session.revoked_at is not None
        or current_session.expires_at <= now()
        or current_session.user_id != current_user.id
    ):
        fail(401, "unauthorized", "Sign in to continue")
    mapping = db.scalar(
        select(SharedIdentity).where(
            SharedIdentity.issuer == (configuration(request).mapping_issuer or identity.issuer),
            SharedIdentity.subject == identity.subject,
            SharedIdentity.user_id == user_id,
        )
    )
    if mapping is None:
        fail(401, "identity_rejected", "Your Onesa session is no longer valid")
    request.state.onesa_user_id = str(user_id)
    return identity


def current_identity(request: Request, user_id: object | None = None) -> Identity | None:
    identity = getattr(request.state, "onesa_identity", None)
    if (
        not request.app.state.settings.identity_enabled
        or not isinstance(identity, Identity)
        or (user_id is not None and getattr(request.state, "onesa_user_id", None) != str(user_id))
    ):
        return None
    return identity


def administrator(request: Request, user_id: object) -> bool:
    identity = current_identity(request, user_id)
    ai_role = identity.product_roles.get("ai") if identity else None
    return bool(
        identity
        and (identity.global_admin or ai_role in {"admin", "administrator"})
        and {"otp", "mfa"}.intersection(identity.amr)
    )


def administrator_role(identity: Identity) -> bool:
    return (
        "global_admin" in identity.roles
        or identity.product_roles.get("ai") in managed_oidc.ADMINISTRATORS
    )


def code_required(request: Request, identity: Identity, user_id: UUID) -> bool:
    """Whether this person confirms a sign-in with a security code.

    Administrators always do. An ordinary account has no code with managed Onesa sign-in,
    so its password is enough. The older issuer offers one to listed operators, who need
    it for their extra access.
    """
    settings = request.app.state.settings
    return administrator_role(identity) or (
        not settings.identity_audience
        and str(user_id)
        in {
            *settings.cybersecurity_operator_user_ids,
            *settings.documentation_engineering_user_ids,
        }
    )


def confirmation(identity: Identity, payload: dict[str, Any]) -> tuple[int, bool] | None:
    """Return when this sign-in answered the confirmation it was started for, and if by code.

    A person can change the sign-in address in their own browser, and a trusted browser gets a
    new code time although nobody typed a code. So the password step must have happened as
    well: the ID token itself has to name a time that is not before the start.
    """
    started = payload.get("started")
    if type(started) is not int:
        return None
    # An administrator never confirms without a code, whatever the role was at the start.
    code = payload.get("mfa") is not False or administrator_role(identity)
    if not identity.fresh(mfa=code):
        return None
    # The older issuer has no ID token; it reports one time for both.
    password = identity.auth_time if identity.password_time is None else identity.password_time
    proved = identity.code_time if code else password
    if min(proved, password) < started - managed_oidc.CLOCK_SECONDS:
        return None
    return proved, code


def require_recent(request: Request, *, mfa: bool = False) -> None:
    """Require a session confirmed in the last five minutes, by code for administrators.

    With managed Onesa sign-in only the confirmation flow counts (`reauthenticate`), and only
    in the session it opened. Neither an ordinary sign-in nor a renewal does: Identity can
    report a new code time for a trusted browser in which nobody typed a code.
    """
    identity = current_identity(request)
    if identity is None or not identity.confirmed(mfa=mfa or administrator_role(identity)):
        fail(403, "identity_reauthentication_required", "Confirm your Onesa sign-in to continue")


def session_end(
    request: Request, identity: Identity, token: str, plain: datetime, started: datetime | None
) -> datetime:
    """When a session ends for good.

    A sign-in the provider lets us renew lasts the configured days, for an administrator
    up to eight hours after the security code. Any other ends with its token, as before.
    `started` is the end already fixed for a sign-in that only changes its cookie.
    """
    if managed_oidc.refresh_token(token) is None:
        return min(plain, datetime.fromtimestamp(identity.expires_at, UTC))
    end = started or now() + timedelta(days=request.app.state.settings.identity_session_days)
    if administrator_role(identity):
        code_ends = identity.code_time + managed_oidc.ADMINISTRATOR_SECONDS
        end = min(end, datetime.fromtimestamp(code_ends, UTC))
    return end


def attach(
    request: Request,
    db: Session,
    session: AuthSession,
    identity: Identity,
    token: str,
    fixed_end: datetime | None = None,
) -> None:
    session.expires_at = session_end(request, identity, token, session.expires_at, fixed_end)
    db.flush()
    db.add(
        IdentitySession(
            session_id=session.id,
            issuer=identity.issuer,
            subject=identity.subject,
            encrypted_token=encrypt(request, token),
        )
    )


def sign_out(request: Request, db: Session, session: AuthSession) -> bool:
    """End the central sign-in of a session that is already revoked here."""
    record = db.get(IdentitySession, session.id)
    signed_out = False
    db.commit()  # Only reads are open; hold no connection while the provider is asked.
    if record is not None:
        try:
            signed_out = revoke_session(
                configuration(request), decrypt(request, record.encrypted_token), all_sessions=True
            )
        except (IdentityError, HTTPException):
            # Losing an encryption key invalidates this local session but cannot
            # establish that the remote authority revoked its other sessions.
            signed_out = False
    release_sessions(request, db, session.user_id, [session.id])
    return signed_out


@router.get("/config", response_model=Method)
def method(request: Request) -> Method:
    if not request.app.state.settings.identity_enabled:
        if not request.app.state.settings.local_credentials_allowed:
            fail(503, "identity_unavailable", "Onesa sign-in is temporarily unavailable")
        return Method(enabled=False)
    config = configuration(request)
    if config.audience:
        return Method(enabled=True, account_url=config.account_url)
    # Legacy account URL remains available while migration is disabled.
    return Method(
        enabled=True, account_url=config.issuer.removesuffix("/api/v1/identity") + "/account"
    )


@router.post("/start", response_model=Authorization)
def start(body: Start, request: Request, response: Response, db: DB) -> Authorization:
    config = configuration(request, native=body.mobile)
    origin(request)
    throttle(request, db, "shared-sign-in")
    if body.mobile and (body.reauthenticate or body.code_challenge is None):
        fail(422, "invalid_flow", "Native sign-in requires a fresh PKCE challenge")
    if not body.mobile and body.code_challenge is not None:
        fail(422, "invalid_flow", "PKCE challenge is only valid for native sign-in")
    target = safe_next(body.next)
    binding, needs_code = None, False
    if body.reauthenticate:
        user, session = authenticated(request, db, request.cookies.get("onesa_session"))
        identity = current_identity(request, user.id)
        if identity is None:
            fail(401, "shared_sign_in_required", "Continue with your Onesa account")
        needs_code = code_required(request, identity, user.id)
        binding = {
            "user_id": str(user.id),
            "session_id": str(session.id),
            "subject": identity.subject,
            "issuer": identity.issuer,
        }
    state, nonce, verifier = new_transaction()
    if body.mobile:
        state = "native_" + state
    browser = secrets.token_urlsafe(32)
    browser_hash = digest(browser)
    if body.mobile:
        challenge = body.code_challenge
        if challenge is None:
            fail(422, "invalid_flow", "Native sign-in requires a fresh PKCE challenge")
        browser_hash = digest("native:" + challenge)
    expired = db.scalars(
        delete(IdentityTransaction)
        .where(IdentityTransaction.expires_at <= now())
        .returning(IdentityTransaction.payload)
        .execution_options(synchronize_session=False)
    ).all()
    db.add(
        IdentityTransaction(
            state_hash=digest(state),
            browser_hash=browser_hash,
            payload=encrypt(
                request,
                json.dumps(
                    {
                        "nonce": nonce,
                        "verifier": None if body.mobile else verifier,
                        "code_challenge": body.code_challenge,
                        "native": body.mobile,
                        "next": target,
                        "reauthenticate": body.reauthenticate,
                        "started": int(time.time()),
                        "mfa": needs_code,
                        "binding": binding,
                    }
                ),
            ),
            expires_at=now() + timedelta(minutes=5),
        )
    )
    db.commit()
    end_sign_ins(request, abandoned_tokens(request, expired))
    if not body.mobile:
        response.set_cookie(
            FLOW_COOKIE,
            state + "." + browser,
            httponly=True,
            secure=request.app.state.settings.secure_cookies,
            samesite="lax",
            max_age=300,
            path="/api/v1/auth/onesa",
        )
    return Authorization(
        authorize_url=authorization_url(
            config,
            state,
            nonce,
            None if body.mobile else verifier,
            reauthenticate=body.reauthenticate,
            mfa=needs_code,
            code_challenge=body.code_challenge,
        )
    )


def transaction(request: Request, db: Session, state: str | None = None) -> IdentityTransaction:
    pieces = request.cookies.get(FLOW_COOKIE, "").split(".")
    if (
        len(pieces) != 2
        or not re.fullmatch(r"(?:native_)?[A-Za-z0-9_-]{43}", pieces[0])
        or not re.fullmatch(r"[A-Za-z0-9_-]{43}", pieces[1])
    ):
        fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
    if state is not None and not secrets.compare_digest(pieces[0], state):
        fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
    row = db.scalar(
        select(IdentityTransaction)
        .where(IdentityTransaction.state_hash == digest(pieces[0]))
        .with_for_update()
    )
    if (
        row is None
        or row.expires_at <= now()
        or not secrets.compare_digest(row.browser_hash, digest(pieces[1]))
    ):
        fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
    return row


def issue_shared(
    request: Request, response: Response, db: Session, user: User, identity: Identity, token: str
) -> str:
    from app.auth import issue

    if user.status != "active":
        fail(403, "account_disabled", "This application account is disabled")
    request.state.onesa_identity = identity
    request.state.onesa_user_id = str(user.id)
    csrf = issue(request, response, db, user, shared=(identity, token))
    response.delete_cookie(FLOW_COOKIE, path="/api/v1/auth/onesa")
    return csrf


def refusal(error: str, description: str) -> str:
    """Say why Onesa sent the person back. The text itself never reaches the page."""
    if error == "access_denied":
        if description.startswith("Onesa email verification "):
            return "email_unconfirmed"
        if description.startswith("Onesa access is unavailable "):
            return "not_open"
    return "cancelled"


@router.get("/callback", include_in_schema=False)
def callback(
    request: Request,
    db: DB,
    state: str = "",
    code: str = "",
    error: str = "",
    error_description: str = "",
) -> Response:
    native = re.fullmatch(r"native_[A-Za-z0-9_-]{43}", state) is not None
    config = configuration(request, native=native)
    if native:
        pairs = request.query_params
        row = db.get(IdentityTransaction, digest(state))
        if (
            not row
            or row.consumed_at
            or row.expires_at <= now()
            or any(len(pairs.getlist(key)) != 1 for key in pairs)
            or pairs.get("iss", config.issuer) != config.issuer
            or set(pairs) - {"state", "code", "error", "error_description", "iss"}
        ):
            fail(400, "identity_callback_invalid", "Start sign-in again")
        params = {"state": state}
        if error or not code or len(code) > 4096:
            params["error"] = "cancelled"
        else:
            params["code"] = code
        return RedirectResponse("onesaai://account/callback?" + urlencode(params), status_code=303)
    return finish_sign_in(
        request, db, state, code, error, refused=refusal(error, error_description)
    )


@router.post("/mobile/exchange", include_in_schema=False)
def mobile_exchange(body: MobileExchange, request: Request, db: DB) -> Response:
    origin(request)
    response = finish_sign_in(
        request, db, body.state, body.code, "", native_verifier=body.code_verifier
    )
    if response.status_code != 200:
        fail(403, "mobile_sign_in_unavailable", "Sign-in requires account support or a new attempt")
    return response


def finish_sign_in(
    request: Request,
    db: Session,
    state: str,
    code: str,
    error: str,
    *,
    native_verifier: str | None = None,
    refused: str = "cancelled",
) -> Response:
    row: IdentityTransaction | None
    if native_verifier is None:
        row = transaction(request, db, state)
    else:
        configuration(request, native=True)
        row = db.scalar(
            select(IdentityTransaction)
            .where(IdentityTransaction.state_hash == digest(state))
            .with_for_update()
        )
        if row is None or row.expires_at <= now() or row.consumed_at is not None:
            fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
        native_payload = json.loads(decrypt(request, row.payload))
        challenge = native_payload.get("code_challenge")
        if (
            native_payload.get("native") is not True
            or not isinstance(challenge, str)
            or not secrets.compare_digest(row.browser_hash, digest("native:" + challenge))
            or not secrets.compare_digest(pkce_challenge(native_verifier), challenge)
        ):
            fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
    if row.consumed_at is not None:
        fail(400, "identity_callback_invalid", "Sign-in has already been used. Please start again")
    payload = json.loads(decrypt(request, row.payload))
    if payload.get("native") is not state.startswith("native_"):
        fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
    row.consumed_at = now()
    db.commit()  # Code exchange is never retried after an ambiguous network result.
    if error or not code:
        response: Response = RedirectResponse("/?identity=" + refused, status_code=303)
        response.delete_cookie(FLOW_COOKIE, path="/api/v1/auth/onesa")
        return response
    try:
        config = configuration(request, native=payload.get("native") is True)
        verifier = native_verifier if payload.get("native") is True else payload["verifier"]
        if not isinstance(verifier, str):
            fail(400, "identity_callback_invalid", "Sign-in has expired. Please start again")
        if config.audience:
            token = managed_oidc.exchange(config, code, verifier, payload["nonce"])
        else:
            token = exchange_code(config, code, verifier)
    except IdentityError:
        response = RedirectResponse("/?identity=unavailable", status_code=303)
        response.delete_cookie(FLOW_COOKIE, path="/api/v1/auth/onesa")
        return response
    accepted = False
    try:
        response, accepted = complete_sign_in(request, db, row, payload, state, token)
        return response
    finally:
        held = managed_oidc.refresh_token(token)
        if not accepted and held is not None:
            db.rollback()  # A refused confirmation still holds the account's row locks.
            end_sign_ins(request, {held})


def complete_sign_in(
    request: Request,
    db: Session,
    row: IdentityTransaction,
    payload: dict[str, Any],
    state: str,
    token: str,
) -> tuple[Response, bool]:
    """Open the session. The second value says whether the sign-in is now kept here."""
    try:
        identity = live_identity(request, token)
    except HTTPException as failure:
        reason = (
            "access_required"
            if isinstance(failure.detail, dict)
            and failure.detail.get("code") == "application_access_required"
            else "unavailable"
        )
        response: Response = RedirectResponse("/?identity=" + reason, status_code=303)
        response.delete_cookie(FLOW_COOKIE, path="/api/v1/auth/onesa")
        return response, False
    if payload.get("reauthenticate"):
        binding = payload["binding"]
        current_user = db.scalar(
            select(User)
            .where(User.id == UUID(binding["user_id"]))
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        current_session = db.scalar(
            select(AuthSession)
            .where(
                AuthSession.id == UUID(binding["session_id"]),
                AuthSession.user_id == UUID(binding["user_id"]),
                AuthSession.token_hash == digest(request.cookies.get("onesa_session", "")),
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        proof = confirmation(identity, payload)
        if (
            current_user is None
            or current_user.status != "active"
            or current_session is None
            or current_session.revoked_at is not None
            or current_session.expires_at <= now()
            or identity.subject != binding["subject"]
            or identity.issuer != binding["issuer"]
            or proof is None
        ):
            fail(
                403,
                "identity_reauthentication_required",
                "Confirm with the same Onesa account and a new sign-in",
            )
        if configuration(request).audience:
            try:
                token = managed_oidc.with_confirmation(token, *proof)
            except IdentityError as error:
                fail(error.status, error.code, error.message)
    mapping = db.scalar(
        select(SharedIdentity).where(
            SharedIdentity.issuer == (configuration(request).mapping_issuer or identity.issuer),
            SharedIdentity.subject == identity.subject,
        )
    )
    user = (
        db.scalar(
            select(User)
            .where(User.id == mapping.user_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if mapping
        else None
    )
    if payload.get("reauthenticate") and (
        user is None or str(user.id) != payload["binding"]["user_id"]
    ):
        fail(403, "identity_reauthentication_required", "Your application account has changed")
    if mapping is None:
        existing = db.scalar(select(User).where(User.email == identity.email))
        if existing is not None:
            # Email is never proof of ownership of an existing native account.
            row.payload = encrypt(
                request,
                json.dumps(
                    {
                        "pending_link": True,
                        "token": token,
                        "subject": identity.subject,
                        "email": identity.email,
                        "next": payload["next"],
                    }
                ),
            )
            row.expires_at = now() + timedelta(minutes=5)
            db.commit()
            return RedirectResponse("/?identity=link_required", status_code=303), True
        user = User(
            email=identity.email,
            display_name=identity.name[:80],
            password_hash="!shared-identity-no-local-password",
        )
        db.add(user)
        try:
            db.flush()
            db.add(
                SharedIdentity(
                    issuer=configuration(request).mapping_issuer or identity.issuer,
                    subject=identity.subject,
                    user_id=user.id,
                )
            )
            db.flush()
        except IntegrityError:
            db.rollback()
            fail(
                409, "identity_link_conflict", "Account changed during sign-in. Please start again"
            )
        db.add(IdentityAudit(actor_id=user.id, event="identity.created", record_id=user.id))
    if user is None:
        fail(401, "identity_rejected", "The application account is unavailable")
    if state.startswith("native_"):
        # The CSRF value travels in a cookie as it does on the web. Returning it
        # here lets the native client retain the header value in its OS keychain.
        response = Response(headers={"cache-control": "no-store"}, media_type="application/json")
        db.delete(row)
        csrf = issue_shared(request, response, db, user, identity, token)
        response.body = json.dumps({"csrf": csrf}).encode()
        response.headers["content-length"] = str(len(response.body))
        return response, True
    response = RedirectResponse(safe_next(payload["next"]), status_code=303)
    db.delete(row)
    issue_shared(request, response, db, user, identity, token)
    return response, True


@router.post("/link")
def link(body: Link, request: Request, response: Response, db: DB) -> dict[str, str]:
    configuration(request)
    origin(request)
    throttle(request, db, body.email)
    row = transaction(request, db)
    payload = json.loads(decrypt(request, row.payload))
    if payload.get("pending_link") is not True:
        fail(400, "identity_link_invalid", "Begin Onesa sign-in before connecting your account")
    identity = live_identity(request, payload["token"])
    if identity.subject != payload["subject"] or body.email.casefold() != payload["email"]:
        fail(403, "identity_link_invalid", "Account details do not match this sign-in")
    user = db.scalar(select(User).where(User.email == body.email.casefold()).with_for_update())
    try:
        from app.auth import DUMMY

        with request.app.state.auth_hash_semaphore:
            hasher.verify(user.password_hash if user else DUMMY, body.current_password)
    except (VerificationError, InvalidHashError):
        fail(
            403,
            "identity_link_invalid",
            "The existing application credentials could not be verified",
        )
    if user is None or user.status != "active":
        fail(
            403,
            "identity_link_invalid",
            "The existing application credentials could not be verified",
        )
    if db.scalar(select(SharedIdentity.id).where(SharedIdentity.user_id == user.id)):
        fail(409, "identity_link_conflict", "This application account is already connected")
    db.add(
        SharedIdentity(
            issuer=configuration(request).mapping_issuer or identity.issuer,
            subject=identity.subject,
            user_id=user.id,
        )
    )
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        fail(409, "identity_link_conflict", "This Onesa identity is already connected")
    db.add(IdentityAudit(actor_id=user.id, event="identity.linked", record_id=user.id))
    target = safe_next(payload["next"])
    db.delete(row)
    issue_shared(request, response, db, user, identity, payload["token"])
    return {"next": target}
