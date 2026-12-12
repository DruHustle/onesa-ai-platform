"""Daily Workers AI neuron ceiling that keeps platform usage inside the free allocation.

Cloudflare includes 10,000 neurons per account per UTC day on both Workers plans and
bills further usage only on Workers Paid. Before each provider call this ledger reserves
an upper bound for the call and refuses it when the day's total would pass the configured
ceiling. A completed generation that reports its usage is settled to that usage; any
other outcome keeps the full reservation. The ledger sees only this platform's calls:
other consumers of the same Cloudflare account are outside its view.
"""

import hashlib
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any, Literal

from sqlalchemy import Engine, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.config import Settings
from app.models import RateBucket

FREE_DAILY_NEURONS = 10_000
# Published Workers AI rates in neurons per million tokens. Configuration accepts only
# these Cloudflare models; recheck the pricing page before changing either.
GENERATION_RATES = {"@cf/google/gemma-4-26b-a4b-it": (9_091, 27_273)}  # input, output
EMBEDDING_RATES = {"@cf/qwen/qwen3-embedding-0.6b": 1_075}
# Chat templates add role markers and separators that do not appear in message text.
TEMPLATE_TOKENS_PER_TEXT = 16
TEMPLATE_TOKENS_PER_REQUEST = 64
PROTECTED_ENVIRONMENTS = frozenset({"staging", "production"})
# People see a coarse state of the shared allocation, never counts: "low" once less
# than a fifth of the day's ceiling remains.
LOW_ALLOWANCE_DIVISOR = 5
AllowanceState = Literal["available", "low", "used_up", "unmetered"]


class BudgetExhausted(ValueError):
    """The call would pass today's ceiling, or the ledger cannot prove it would not."""


@dataclass(frozen=True)
class Reservation:
    key: str
    amount: int  # milli-neurons


def milli_neurons(tokens: int, rate_per_million: int) -> int:
    """Round up: tokens * rate / 1e6 neurons, expressed in milli-neurons."""
    return -(-tokens * rate_per_million // 1000)


def token_ceiling(texts: Iterable[str]) -> int:
    """Byte-fallback tokenizers emit at most one text token per UTF-8 byte."""
    count = 0
    pieces = 0
    for text in texts:
        count += len(text.encode("utf-8"))
        pieces += 1
    return count + TEMPLATE_TOKENS_PER_TEXT * pieces + TEMPLATE_TOKENS_PER_REQUEST


def ledger_key(endpoint: str, day: date) -> str | None:
    """One ledger row per Cloudflare account and UTC day, shared by chat and embeddings."""
    account = re.search(r"/accounts/([a-f0-9]{32})/", endpoint)
    if account is None:
        return None
    return hashlib.sha256(
        f"cloudflare-neurons:{account.group(1)}:{day.isoformat()}".encode()
    ).hexdigest()


class NeuronBudget:
    def __init__(self, engine: Engine | None, config: Settings):
        self.engine = engine
        self.limit = config.cloudflare_daily_neuron_limit * 1000

    def reserve(self, endpoint: str, amount: int) -> Reservation:
        # Cloudflare resets its daily allocation at 00:00 UTC.
        day = datetime.now(UTC).date()
        key = ledger_key(endpoint, day)
        if self.engine is None or key is None or not 0 <= amount <= self.limit:
            raise BudgetExhausted
        with Session(self.engine) as db:
            # The upsert holds the row lock until commit, serialising concurrent callers.
            count = db.scalar(
                insert(RateBucket)
                .values(
                    key=key,
                    count=amount,
                    expires_at=datetime.combine(day + timedelta(days=2), time(), UTC),
                )
                .on_conflict_do_update(
                    index_elements=[RateBucket.key], set_={"count": RateBucket.count + amount}
                )
                .returning(RateBucket.count)
            )
            if count is None or count > self.limit:
                db.rollback()
                raise BudgetExhausted
            db.commit()
        return Reservation(key, amount)

    def settle(self, reservation: Reservation, actual: int) -> None:
        """Replace a reservation with the provider-reported cost of the same call."""
        delta = actual - reservation.amount
        if delta == 0 or self.engine is None:
            return
        with Session(self.engine) as db:
            db.execute(
                update(RateBucket)
                .where(RateBucket.key == reservation.key)
                .values(count=func.greatest(RateBucket.count + delta, 0))
            )
            db.commit()

    def used(self, endpoint: str) -> int | None:
        """Milli-neurons reserved or settled today for the endpoint's account."""
        key = ledger_key(endpoint, datetime.now(UTC).date())
        if self.engine is None or key is None:
            return None
        with Session(self.engine) as db:
            return db.scalar(select(RateBucket.count).where(RateBucket.key == key)) or 0


def attach(config: Settings, engine: Engine | None) -> None:
    config._neuron_budget = NeuronBudget(engine, config)


def current(config: Settings) -> NeuronBudget | None:
    """The attached ledger; protected environments without one must refuse the call."""
    value: Any = config._neuron_budget
    if isinstance(value, NeuronBudget):
        return value
    if config.environment in PROTECTED_ENVIRONMENTS:
        raise BudgetExhausted
    return None


def allowance(config: Settings) -> tuple[AllowanceState, datetime | None]:
    """Today's shared free allocation as a coarse state and its next 00:00 UTC reset.

    "used_up" means the smallest possible chat reply would be refused now, matching what
    a send does; an unreadable ledger also refuses calls, so it reads as "used_up".
    """
    if config.model_backend != "cloudflare":
        return "unmetered", None
    resets_at = datetime.combine(datetime.now(UTC).date() + timedelta(days=1), time(), UTC)
    try:
        budget = current(config)
    except BudgetExhausted:
        return "used_up", resets_at
    if budget is None:  # Development without a ledger: calls are not metered here.
        return "unmetered", None
    rates = GENERATION_RATES.get(config.model_name)
    try:
        used = budget.used(config.model_base_url)
    except Exception:
        used = None
    if rates is None or used is None:
        return "used_up", resets_at
    smallest_reply = milli_neurons(TEMPLATE_TOKENS_PER_REQUEST, rates[0]) + milli_neurons(
        config.model_max_output_tokens, rates[1]
    )
    remaining = budget.limit - used
    if remaining < smallest_reply:
        return "used_up", resets_at
    if remaining * LOW_ALLOWANCE_DIVISOR < budget.limit:
        return "low", resets_at
    return "available", resets_at
