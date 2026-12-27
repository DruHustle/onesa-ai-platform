"""Opaque session cookies, CSRF and database-backed authentication throttling."""

import hashlib
import secrets
from datetime import datetime, timedelta
from typing import Annotated
from urllib.parse import urlencode

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import JSONResponse
from fastapi.security import APIKeyCookie
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.database import database
from app.errors import fail
from app.models import (
    AccessGrant,
    AuthSession,
    IdentitySession,
    NativeSession,
    RateBucket,
    User,
    now,
)
from app.onesa_identity import Identity
from app.schemas import (
    Credentials,
    PasswordChange,
    PasswordProof,
    ProfileUpdate,
    Register,
    SafeUser,
    SessionList,
    SessionOut,
    Strict,
)

router = APIRouter(prefix="/api/v1/auth", tags=["authentication"])
DB = Annotated[Session, Depends(database)]
hasher = PasswordHasher()
DUMMY = hasher.hash("unusable-dummy-password-for-timing")


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def origin(request: Request) -> None:
    if request.headers.get("origin") != request.app.state.settings.public_origin:
        fail(403, "origin_rejected", "Request origin is not allowed")


def throttle(request: Request, db: Session, identity: str) -> None:
    # The socket peer is authoritative; never trust arbitrary forwarding headers.
    peer = request.client.host if request.client else "unknown"
    instant = now()
    bucket = int(instant.timestamp()) // 60
    db.execute(delete(RateBucket).where(RateBucket.expires_at < instant))
    exceeded = False
    for scope, value, limit in [
        ("account", identity.casefold(), request.app.state.settings.auth_rate_limit),
        ("peer", peer, request.app.state.settings.auth_peer_rate_limit),
    ]:
        key = digest(f"auth:{scope}:{value}:{bucket}")
        stmt = insert(RateBucket).values(
            key=key, count=1, expires_at=instant + timedelta(minutes=2)
        )
        count = db.scalar(
            stmt.on_conflict_do_update(
                index_elements=[RateBucket.key], set_={"count": RateBucket.count + 1}
            ).returning(RateBucket.count)
        )
        exceeded = exceeded or (count is not None and count > limit)
    db.commit()
    if exceeded:
        fail(429, "rate_limited", "Too many authentication attempts; retry later")


def untouched(db: Session) -> bool:
    """Whether the caller has no transaction or unsaved work a renewal would have to keep."""
    return not (db.in_transaction() or db.new or db.dirty or db.deleted)


cookie_scheme = APIKeyCookie(name="onesa_session", auto_error=False)


def authenticated(
    request: Request, db: DB, token: Annotated[str | None, Depends(cookie_scheme)]
) -> tuple[User, AuthSession]:
    # Other product-scoped bearer credentials retain their existing handlers;
    # only the reserved native token prefix or Origin selects native authority.
    if request.headers.get("authorization", "").startswith("Bearer nai_") or (
        request.headers.get("origin") == "onesaai://native"
    ):
        from app.native_auth import authenticate_native

        return authenticate_native(request, db)
    reads_only = untouched(db)
    token = token or ""
    row = db.scalar(
        select(AuthSession).where(
            AuthSession.token_hash == digest(token),
            AuthSession.revoked_at.is_(None),
            AuthSession.expires_at > now(),
        )
    )
    user = db.get(User, row.user_id) if row else None
    if row is None or user is None or user.status != "active":
        fail(401, "unauthorized", "Sign in to continue")
    if request.app.state.settings.native_client_enabled and db.get(NativeSession, row.id):
        fail(401, "unauthorized", "Sign in to continue")
    validate_authority(request, db, user, row, reads_only=reads_only)
    if request.method not in {"GET", "HEAD", "OPTIONS"}:
        origin(request)
        csrf = request.headers.get("X-CSRF-Token", "")
        if not csrf or not secrets.compare_digest(digest(csrf), row.csrf_hash):
            fail(403, "csrf_rejected", "Invalid CSRF token")
    return user, row


def validate_authority(
    request: Request, db: Session, user: User, row: AuthSession, *, reads_only: bool = False
) -> None:
    """Both transports retain the same live central and local eligibility checks."""
    if request.app.state.settings.identity_enabled:
        from app.shared_identity import authenticate_shared

        authenticate_shared(request, db, user, row, reads_only=reads_only)
    elif not request.app.state.settings.local_credentials_allowed:
        fail(503, "identity_unavailable", "Onesa sign-in is temporarily unavailable")
    elif (
        db.scalar(text("SELECT to_regclass('identity_sessions') IS NOT NULL"))
        and db.get(IdentitySession, row.id) is not None
    ):
        # Flag rollback must not turn central authority into an unchecked native
        # session. Pre-migration schemas and genuine legacy sessions still work.
        fail(401, "shared_sign_in_required", "Shared sign-in is currently unavailable")
    eligible(request, db, user)


Auth = Annotated[tuple[User, AuthSession], Depends(authenticated)]


def eligible(request: Request, db: Session, user: User) -> None:
    settings = request.app.state.settings
    if settings.identity_enabled:
        from app.shared_identity import current_identity

        if current_identity(request, user.id) is None:
            fail(401, "shared_sign_in_required", "Continue with your Onesa account")
        return
    if (
        settings.registration_mode == "invitation"
        and str(user.id) not in settings.access_operator_user_ids
    ):
        grant = db.get(AccessGrant, user.id)
        if grant is None or grant.expires_at <= now():
            fail(403, "invitation_required", "An active invitation is required")


def issue(
    request: Request,
    response: Response,
    db: Session,
    user: User,
    *,
    shared: tuple[Identity, str] | None = None,
    fixed_end: datetime | None = None,
) -> str:
    """Open a session in this browser. A rotation passes the end its sign-in already has."""
    eligible(request, db, user)
    config = request.app.state.settings
    old_token = request.cookies.get("onesa_session")
    replaced = None
    unused: set[str] = set()
    if old_token:
        previous = update(AuthSession).where(AuthSession.token_hash == digest(old_token))
        if shared is None:
            previous = previous.where(AuthSession.user_id == user.id)
        # A shared-account switch replaces this browser's prior authority even
        # when the new immutable account owns a different native user record.
        replaced = db.execute(
            previous.values(revoked_at=now()).returning(AuthSession.id, AuthSession.user_id)
        ).one_or_none()
    token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    row = AuthSession(
        user_id=user.id,
        token_hash=digest(token),
        csrf_hash=digest(csrf),
        expires_at=now() + timedelta(hours=config.session_hours),
    )
    db.add(row)
    if shared is not None:
        from app.shared_identity import attach, end_sign_ins, forget_ended, release_sessions

        attach(request, db, row, shared[0], shared[1], fixed_end)
        # The new session holds this person's sign-in now. What only the replaced session or
        # an ended one held is ended below; a sign-in that another device shares goes on.
        unused = forget_ended(db, request, user.id)
        db.commit()
    else:
        db.commit()
    cookie_seconds = (
        config.session_hours * 3600
        if shared is None
        else max(1, int((row.expires_at - now()).total_seconds()))
    )
    response.set_cookie(
        "onesa_session",
        token,
        httponly=True,
        secure=config.secure_cookies,
        samesite="lax",
        max_age=cookie_seconds,
        path="/",
    )
    response.set_cookie(
        "onesa_csrf",
        csrf,
        httponly=False,
        secure=config.secure_cookies,
        samesite="lax",
        max_age=cookie_seconds,
        path="/",
    )
    if shared is not None:
        if replaced is not None and replaced.user_id != user.id:
            release_sessions(request, db, replaced.user_id, [replaced.id])
        end_sign_ins(request, unused)
    return csrf


@router.post("/register", status_code=201, response_model=SafeUser)
def register(body: Register, request: Request, response: Response, db: DB) -> User:
    origin(request)
    local_credentials(request)
    throttle(request, db, str(body.email))
    invitation = None
    if request.app.state.settings.registration_mode == "invitation":
        from app.identity import consume_invitation

        invitation = consume_invitation(request, db, body.invitation_token, str(body.email))
    with request.app.state.auth_hash_semaphore:
        password_hash = hasher.hash(body.password)
    user = User(
        email=str(body.email).casefold(),
        display_name=body.display_name,
        password_hash=password_hash,
    )
    db.add(user)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        fail(409, "account_unavailable", "Unable to register this account")
    if invitation is not None:
        db.add(AccessGrant(user_id=user.id, expires_at=invitation.grant_expires_at))
        db.flush()
    issue(request, response, db, user)
    return user


@router.post("/login", response_model=SafeUser)
def login(body: Credentials, request: Request, response: Response, db: DB) -> User:
    origin(request)
    local_credentials(request)
    throttle(request, db, str(body.email))
    # Account mutations and login serialize on the user before issuing sessions.
    user = db.scalar(select(User).where(User.email == str(body.email).casefold()).with_for_update())
    try:
        with request.app.state.auth_hash_semaphore:
            hasher.verify(user.password_hash if user else DUMMY, body.password)
    except (VerificationError, InvalidHashError):
        fail(401, "invalid_credentials", "Invalid email or password")
    if user is None or user.status != "active":
        fail(401, "invalid_credentials", "Invalid email or password")
    issue(request, response, db, user)
    return user


def local_credentials(request: Request) -> None:
    if not request.app.state.settings.local_credentials_allowed:
        fail(403, "shared_sign_in_required", "Continue with your Onesa account")


def safe_user(request: Request, user: User) -> SafeUser:
    from app.shared_identity import administrator, current_identity

    result = SafeUser.model_validate(user)
    identity = current_identity(request, user.id)
    if identity:
        result = result.model_copy(
            update={
                "identity_mode": "onesa",
                "email": identity.email,
                "display_name": identity.name[:80],
                "global_admin": identity.global_admin,
                "administrator": administrator(request, user.id),
            }
        )
    return result


@router.get("/me", response_model=SafeUser)
def me(request: Request, auth: Auth) -> SafeUser:
    return safe_user(request, auth[0])


@router.post("/refresh", response_model=SafeUser)
def refresh(request: Request, response: Response, db: DB, auth: Auth) -> SafeUser:
    lock_account(db, auth)
    # Serialize rotation: a consumed token cannot create another session.
    old = db.scalar(
        select(AuthSession)
        .where(AuthSession.id == auth[1].id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if old is None or old.revoked_at is not None:
        fail(401, "unauthorized", "Session already rotated")
    old.revoked_at = now()
    shared = None
    if request.app.state.settings.identity_enabled:
        from app.shared_identity import current_identity, decrypt, hold_family

        hold_family(db, auth[0].id)
        record = db.get(IdentitySession, old.id, populate_existing=True)
        identity = current_identity(request, auth[0].id)
        if record is None or identity is None:
            fail(401, "shared_sign_in_required", "Continue with your Onesa account")
        shared = (identity, decrypt(request, record.encrypted_token))
    issue(request, response, db, auth[0], shared=shared, fixed_end=old.expires_at)
    return safe_user(request, auth[0])


class LogoutOptions(Strict):
    browser: bool = False


class BrowserLogout(Strict):
    browser_logout_url: str


@router.post("/logout", status_code=204, responses={200: {"model": BrowserLogout}})
def logout(
    request: Request, response: Response, db: DB, options: LogoutOptions | None = None
) -> Response:
    # Local sign-out remains available when the identity provider is unavailable.
    # This narrowly scoped route still proves possession of the local session,
    # exact Origin and session-bound CSRF before revoking an active session.
    origin(request)
    response.status_code = 204
    settings = request.app.state.settings
    central_signed_out = not settings.identity_enabled
    browser_logout_url = None
    session = db.scalar(
        select(AuthSession)
        .where(AuthSession.token_hash == digest(request.cookies.get("onesa_session", "")))
        .with_for_update()
    )
    if session is not None and session.revoked_at is None and session.expires_at > now():
        csrf = request.headers.get("X-CSRF-Token", "")
        if not csrf or not secrets.compare_digest(digest(csrf), session.csrf_hash):
            fail(403, "csrf_rejected", "Invalid CSRF token")
        session.revoked_at = now()
        db.commit()
        if settings.identity_enabled:
            from app.shared_identity import release_sessions, sign_out

            binding = (
                db.get(IdentitySession, session.id)
                if options and options.browser and settings.identity_browser_logout_enabled
                else None
            )
            if binding and binding.issuer == settings.identity_issuer:
                query = urlencode(
                    {
                        "client_id": settings.identity_client_id,
                        "post_logout_redirect_uri": settings.public_origin + "/",
                    }
                )
                browser_logout_url = settings.identity_issuer + "oidc/logout?" + query
                release_sessions(request, db, session.user_id, [session.id])
            else:
                central_signed_out = sign_out(request, db, session)
    if browser_logout_url:
        response = JSONResponse(
            content=BrowserLogout(browser_logout_url=browser_logout_url).model_dump(),
            headers={"Cache-Control": "private, no-store"},
        )
    elif not central_signed_out:
        response = JSONResponse(
            status_code=503,
            content={
                "error": {
                    "code": "identity_logout_incomplete",
                    "message": "Signed out here. Central sign-out could not be confirmed",
                    "request_id": request.state.request_id,
                }
            },
        )
    response.delete_cookie("onesa_session", path="/")
    response.delete_cookie("onesa_csrf", path="/")
    return response


def lock_account(db: Session, auth: tuple[User, AuthSession]) -> User:
    """Recheck identity after locking; a revoked session cannot mutate an account."""
    user = db.scalar(
        select(User)
        .where(User.id == auth[0].id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    session = db.scalar(
        select(AuthSession)
        .where(AuthSession.id == auth[1].id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if (
        user is None
        or user.status != "active"
        or session is None
        or session.revoked_at is not None
        or session.expires_at <= now()
    ):
        fail(401, "unauthorized", "Sign in to continue")
    return user


def prove_password(
    request: Request, db: Session, auth: tuple[User, AuthSession], proof: PasswordProof
) -> User:
    throttle(request, db, auth[0].email)
    user = lock_account(db, auth)
    if request.app.state.settings.identity_enabled:
        from app.shared_identity import require_recent

        require_recent(request)
        return user
    try:
        with request.app.state.auth_hash_semaphore:
            hasher.verify(user.password_hash, proof.current_password)
    except (VerificationError, InvalidHashError):
        fail(403, "reauthentication_failed", "Current password is incorrect")
    return user


def require_confirmation(request: Request) -> None:
    """Before records leave or security settings change, a Onesa sign-in is confirmed again.

    Accounts with an AI password keep the rules these actions had before.
    """
    if request.app.state.settings.identity_enabled:
        from app.shared_identity import require_recent

        require_recent(request)


@router.patch("/profile", response_model=SafeUser)
def profile(body: ProfileUpdate, request: Request, db: DB, auth: Auth) -> User:
    local_credentials(request)
    user = lock_account(db, auth)
    user.display_name = body.display_name.strip()
    db.commit()
    return user


@router.get("/sessions", response_model=SessionList)
def sessions(db: DB, auth: Auth) -> SessionList:
    condition = (
        AuthSession.user_id == auth[0].id,
        AuthSession.revoked_at.is_(None),
        AuthSession.expires_at > now(),
    )
    rows = db.scalars(
        select(AuthSession)
        .where(*condition)
        .order_by(AuthSession.created_at.desc(), AuthSession.id)
        .limit(100)
    ).all()
    total = db.scalar(select(func.count()).select_from(AuthSession).where(*condition)) or 0
    return SessionList(
        items=[
            SessionOut(
                id=row.id,
                created_at=row.created_at,
                expires_at=row.expires_at,
                current=row.id == auth[1].id,
            )
            for row in rows
        ],
        total=total,
        limit=100,
    )


@router.post("/sessions/revoke-others", status_code=204)
def revoke_others(body: PasswordProof, request: Request, db: DB, auth: Auth) -> None:
    user = prove_password(request, db, auth, body)
    ended = db.scalars(
        update(AuthSession)
        .where(
            AuthSession.user_id == user.id,
            AuthSession.id != auth[1].id,
            AuthSession.revoked_at.is_(None),
        )
        .values(revoked_at=now())
        .returning(AuthSession.id)
    ).all()
    db.commit()
    if request.app.state.settings.identity_enabled:
        from app.shared_identity import release_sessions

        release_sessions(request, db, user.id, ended)


@router.post("/password", response_model=SafeUser)
def change_password(
    body: PasswordChange, request: Request, response: Response, db: DB, auth: Auth
) -> User:
    local_credentials(request)
    user = prove_password(request, db, auth, body)
    if body.new_password == body.current_password:
        fail(422, "password_unchanged", "Choose a different password")
    with request.app.state.auth_hash_semaphore:
        user.password_hash = hasher.hash(body.new_password)
    # Revoke every prior token, including this browser, then rotate its cookies.
    db.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=now())
    )
    issue(request, response, db, user)
    return user
