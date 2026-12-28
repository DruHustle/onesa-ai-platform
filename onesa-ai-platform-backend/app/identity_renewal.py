"""Keep a managed Onesa sign-in going on the server, using each refresh token once.

The provider ends every token of a sign-in when a used refresh token is presented again.
A browser session and the phone session made from it hold the same token, and a page load
sends several requests at once. So one renewal runs at a time for each person: threads of
this process take turns first, then a database lock covers other processes.

Renewals use their own small connection pool. A request that waits for one may hold a
connection, a row lock or unsaved work of its own, and none of that may be touched here.
Lock order: user row, session row, family lock, then identity_sessions rows by session id.
A renewal never locks a user or session row, so a waiting caller cannot block the one it needs.

Signing out needs neither the family lock nor this pool, so a slow provider cannot keep a
token stored here. See forget().
"""

import hashlib
import json
import logging
import threading
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from uuid import UUID

from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import ColumnElement, Engine, delete, func, select, text, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.orm import Session

from app import managed_oidc
from app.database import make_engine
from app.models import AuthSession, IdentitySession, now
from app.onesa_identity import IdentityConfig, IdentityError

logger = logging.getLogger("onesa.requests")

# How many people can renew at the same time. A renewal keeps its connection while the provider
# answers. Others wait up to the pool's two seconds, so an outage cannot pile requests up.
CONNECTIONS = 5
# Renew once the access token has this many seconds or less left.
RENEW_WITHIN = 60.0
# The longest a request whose token has ended waits for another request's renewal.
PATIENCE = 8.0
# How long the provider may take. A given-up exchange can still spend the token, so this
# is generous and never shortened.
ANSWER_SECONDS = 6.0
# After a temporary failure, a token that is still good is used this long before trying again.
PAUSE = 10.0
# Below the five-second statement limit, so a busy lock is reported as such.
LOCK_SECONDS = 4.5


def lock_family(db: Session, user_id: UUID, wait: float = LOCK_SECONDS) -> None:
    """Hold the person's sign-in tokens still until this transaction ends.

    Needed to copy or renew a stored token. Take any user or session row lock first.
    Raises an SQLAlchemy error when the lock stays busy.
    """
    key = hashlib.sha256(f"onesa-identity-family:{user_id}".encode()).digest()
    db.execute(
        text("SELECT set_config('lock_timeout', :wait, true)"), {"wait": f"{int(wait * 1000)}ms"}
    )
    db.execute(select(func.pg_advisory_xact_lock(int.from_bytes(key[:8], "big", signed=True))))


@dataclass
class _Turn:
    lock: threading.Lock = field(default_factory=threading.Lock)
    waiting: int = 0


@dataclass(frozen=True)
class _Held:
    """One session's stored sign-in, decrypted for the length of a renewal."""

    session_id: UUID
    packed: str = field(repr=False)
    live: bool

    @property
    def token(self) -> str | None:
        return managed_oidc.refresh_token(self.packed)


def _report(outcome: str, answer: tuple[int, str] | None = None) -> None:
    # Fixed words, and for a renewal the provider's HTTP status and bounded OAuth error name.
    # Never a token, a person, a session or the provider's own text.
    event: dict[str, str | int] = {"event": "identity_renewal", "outcome": outcome}
    if answer is not None:
        event["status"], event["error"] = answer
    logger.warning(json.dumps(event))


class Renewals:
    """One per application process, created with it and disposed with it."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url
        self._engine: Engine | None = None
        self._guard = threading.Lock()
        self._turns: dict[UUID, _Turn] = {}
        self._failed: dict[UUID, float] = {}

    @property
    def engine(self) -> Engine:
        """A pool of its own, made only where Onesa sign-in is used."""
        with self._guard:
            if self._engine is None:
                self._engine = make_engine(self._database_url, pool_size=CONNECTIONS)
            return self._engine

    def dispose(self) -> None:
        if self._engine is not None:
            self._engine.dispose()

    @staticmethod
    def due(packed: str) -> bool:
        return (
            managed_oidc.refresh_token(packed) is not None
            and managed_oidc.seconds_left(packed) <= RENEW_WITHIN
        )

    def renew(
        self, config: IdentityConfig, cipher: Fernet, user_id: UUID, session_id: UUID, packed: str
    ) -> str:
        """Return a sign-in to validate now: a renewed one, or the current one while it lasts.

        Raises status 503 when neither is possible yet, and 401 or 403 when the provider or
        our own checks ended the sign-in.
        """
        arrived = time.monotonic()
        good = managed_oidc.seconds_left(packed)
        if good > PAUSE and arrived - self._failed.get(user_id, float("-inf")) < PAUSE:
            return packed
        # A token that still works needs no waiting: whoever is renewing it will finish.
        patience = PATIENCE if good <= 1 else 0.0
        try:
            with self._turn(user_id, patience):
                if self._failed.get(user_id, arrived) > arrived:
                    raise managed_oidc.unavailable()  # Failed while this request waited.
                return self._renew(config, cipher, user_id, session_id, arrived, good)
        except IdentityError as error:
            if error.status < 500:
                raise
        except PoolTimeout:
            self._remember_failure(user_id, "renewals_busy")
        except SQLAlchemyError:
            self._remember_failure(user_id, "database_busy")
        if managed_oidc.seconds_left(packed) > 1:
            return packed
        raise managed_oidc.unavailable()

    def _renew(
        self,
        config: IdentityConfig,
        cipher: Fernet,
        user_id: UUID,
        session_id: UUID,
        arrived: float,
        good: float,
    ) -> str:
        with Session(self.engine) as db:
            lock_family(db, user_id, LOCK_SECONDS if good <= 1 else 0.5)
            held = _stored(db, cipher, user_id)
            current = next((row for row in held if row.session_id == session_id), None)
            if current is None or not current.live:
                raise managed_oidc.rejected()
            if not self.due(current.packed):
                return current.packed  # Renewed while this request waited.
            if time.monotonic() - arrived > PATIENCE:
                raise managed_oidc.unavailable()
            family = [row.session_id for row in held if row.token == current.token]
            try:
                renewed = managed_oidc.refresh(config, current.packed, patience=ANSWER_SECONDS)
            except IdentityError as error:
                if error.status >= 500:
                    self._remember_failure(user_id, "provider_unavailable", error.answer)
                    raise
                # The sign-in is over for every session that holds it; none may present it again.
                _report("refused", error.answer)
                db.execute(delete(IdentitySession).where(IdentitySession.session_id.in_(family)))
                db.commit()
                # A refusal may leave the token usable, for example once access is given back.
                self.revoke(config, {current.token or ""})
                raise
            if not self._store(db, cipher, user_id, family, renewed):
                # Everyone who held it signed out meanwhile.
                self.revoke(config, {managed_oidc.refresh_token(renewed) or ""})
                raise managed_oidc.rejected()
            with self._guard:
                self._failed.pop(user_id, None)
            return renewed

    def _store(
        self, db: Session, cipher: Fernet, user_id: UUID, family: list[UUID], renewed: str
    ) -> int:
        """Commit the successor for every session that held the spent token."""
        # A session that has just ended is included: its sign-out reads the newest token.
        in_order = (
            select(IdentitySession.session_id)
            .where(IdentitySession.session_id.in_(family))
            .order_by(IdentitySession.session_id)
            .with_for_update()
        )
        change = (
            update(IdentitySession)
            .where(IdentitySession.session_id.in_(family))
            .values(encrypted_token=cipher.encrypt(renewed.encode()).decode("ascii"))
            .returning(IdentitySession.session_id)
        )
        try:
            db.execute(in_order)
            written = len(db.scalars(change).all())
            db.commit()
            return written
        except SQLAlchemyError:
            db.rollback()
        # The old token cannot be used again, so try once more on another connection.
        with Session(self.engine) as again:
            lock_family(again, user_id)
            again.execute(in_order)
            written = len(again.scalars(change).all())
            again.commit()
            return written

    def release(
        self,
        db: Session,
        config: IdentityConfig,
        cipher: Fernet,
        user_id: UUID,
        session_ids: Sequence[UUID],
    ) -> None:
        """Forget ended sessions, then end their refresh tokens that nobody else still uses.

        Call it after the local sign-out is committed; it commits the caller's session and holds
        no connection while the provider is asked. It is bounded and never raises, so an outage
        cannot hold up or undo a sign-out.
        """
        if not session_ids:
            return
        for last in (False, True):
            try:
                tokens = forget(db, cipher, user_id, AuthSession.id.in_(session_ids))
                db.commit()
                break
            except SQLAlchemyError:
                db.rollback()
                if last:
                    # The person's next sign-in removes these rows and ends their tokens.
                    _report("sign_out_cleanup_deferred")
                    return
        self.revoke(config, tokens)

    @staticmethod
    def revoke(config: IdentityConfig, tokens: set[str]) -> None:
        """End refresh tokens that no session here holds any more. Best effort and bounded."""
        stop = time.monotonic() + 5
        ended = [
            time.monotonic() < stop and managed_oidc.revoke_refresh(config, token)
            for token in tokens
        ]
        if not all(ended):
            _report("token_not_ended")

    def _remember_failure(
        self, user_id: UUID, outcome: str, answer: tuple[int, str] | None = None
    ) -> None:
        instant = time.monotonic()
        with self._guard:
            self._failed = {key: at for key, at in self._failed.items() if instant - at < PATIENCE}
            self._failed[user_id] = instant
        _report(outcome, answer)

    @contextmanager
    def _turn(self, user_id: UUID, patience: float) -> Iterator[None]:
        with self._guard:
            turn = self._turns.setdefault(user_id, _Turn())
            turn.waiting += 1
        try:
            if not turn.lock.acquire(timeout=patience):
                raise managed_oidc.unavailable()
            try:
                yield
            finally:
                turn.lock.release()
        finally:
            with self._guard:
                turn.waiting -= 1
                if not turn.waiting:
                    del self._turns[user_id]


def forget(db: Session, cipher: Fernet, user_id: UUID, ended: ColumnElement[bool]) -> set[str]:
    """Delete the person's stored sign-ins that match, in the caller's transaction.

    Returns the refresh tokens that no live session still holds. Commit, then end them. A
    session that is signing out must be committed as ended before, or be ended right here.

    This is safe during a renewal. A renewal writes its successor to every session of the
    family in one step. If a row is deleted before that step, the others still show the same
    old token; if after, it holds the same successor as they do. So a token that another
    session needs is always seen here. If nobody is left, the renewal ends its own successor.
    """
    dropped = db.execute(
        select(IdentitySession.session_id, IdentitySession.encrypted_token)
        .join(AuthSession, AuthSession.id == IdentitySession.session_id)
        .where(AuthSession.user_id == user_id, ended)
        .order_by(IdentitySession.session_id)
        .with_for_update(of=IdentitySession)
    ).all()
    if not dropped:
        return set()
    db.execute(
        delete(IdentitySession)
        .where(IdentitySession.session_id.in_([row.session_id for row in dropped]))
        .execution_options(synchronize_session=False)
    )
    needed = {row.token for row in _stored(db, cipher, user_id) if row.live}
    return tokens_in(cipher, [row.encrypted_token for row in dropped]) - needed


def _stored(db: Session, cipher: Fernet, user_id: UUID) -> list[_Held]:
    rows = db.execute(
        select(
            IdentitySession.session_id,
            IdentitySession.encrypted_token,
            AuthSession.revoked_at,
            AuthSession.expires_at,
        )
        .join(AuthSession, AuthSession.id == IdentitySession.session_id)
        .where(AuthSession.user_id == user_id)
    ).all()
    return [
        _Held(session_id, packed, revoked_at is None and expires_at > now())
        for session_id, encrypted, revoked_at, expires_at in rows
        if (packed := opened(cipher, encrypted)) is not None
    ]


def opened(cipher: Fernet, encrypted: str) -> str | None:
    try:
        return cipher.decrypt(encrypted.encode("ascii")).decode()
    except (InvalidToken, ValueError, UnicodeError):
        return None


def tokens_in(cipher: Fernet, encrypted: Sequence[str]) -> set[str]:
    packs = [opened(cipher, value) for value in encrypted]
    found = [managed_oidc.refresh_token(packed) for packed in packs if packed is not None]
    return {token for token in found if token is not None}
