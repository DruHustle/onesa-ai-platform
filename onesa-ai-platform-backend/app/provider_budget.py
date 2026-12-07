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
from datetime import UTC, datetime, time, timedelta
from typing import Any

from sqlalchemy import Engine, func, update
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


class NeuronBudget:
    def __init__(self, engine: Engine | None, config: Settings):
        self.engine = engine
        self.limit = config.cloudflare_daily_neuron_limit * 1000

    def reserve(self, endpoint: str, amount: int) -> Reservation:
        account = re.search(r"/accounts/([a-f0-9]{32})/", endpoint)
        if self.engine is None or account is None or not 0 <= amount <= self.limit:
            raise BudgetExhausted
        # Cloudflare resets its daily allocation at 00:00 UTC.
        day = datetime.now(UTC).date()
        key = hashlib.sha256(
            f"cloudflare-neurons:{account.group(1)}:{day.isoformat()}".encode()
        ).hexdigest()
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
