"""Transactional outbox - in-mem Phase 3 slice.

Production uses PostgreSQL table `outbox` with FOR UPDATE SKIP LOCKED polling (ADR-0005).
Phase 3 slice uses in-mem list but preserves same API: atomic write of event+outbox.
"""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import threading
import time
import uuid
from collections import deque
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

MAX_EVENTS = 10_000
MAX_OUTBOX = 10_000

_LOCK = threading.RLock()
_main_loop: asyncio.AbstractEventLoop | None = None


def set_main_event_loop(loop: asyncio.AbstractEventLoop | None) -> None:
    global _main_loop
    _main_loop = loop


def get_main_event_loop() -> asyncio.AbstractEventLoop | None:
    return _main_loop


@dataclass
class OutboxEntry:
    id: str
    topic: str
    payload: dict[str, Any]
    dedup_key: str | None
    status: str = "pending"
    created_at: float = field(default_factory=time.time)
    attempts: int = 0
    next_attempt_at: float | None = None


_OUTBOX: deque[OutboxEntry] = deque()
_EVENTS: deque[dict[str, Any]] = deque()
# O(1) indexes to avoid O(n) scans per write/deliver on large streams.
_DEDUP_EVENT_INDEX: dict[str, dict[str, Any]] = {}
_DEDUP_OUTBOX_INDEX: dict[str, OutboxEntry] = {}
_OUTBOX_ID_INDEX: dict[str, OutboxEntry] = {}
_INFLIGHT_OUTBOX_IDS: set[str] = set()
_LAST_EVENT_TS: float = -1e100
_EVENTS_STRICTLY_ASC: bool = True
_EVENTS_TRACKED_COUNT: int = 0


_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()


def _consume_future_exc(fut: Any) -> None:
    if not fut.cancelled():
        with contextlib.suppress(Exception):
            fut.exception()


def _on_background_done(task: asyncio.Task[Any]) -> None:
    _BACKGROUND_TASKS.discard(task)
    _consume_future_exc(task)


def transactional_write(
    event: dict[str, Any],
    dedup_key: str | None = None,
    topics: tuple[str, ...] = ("event.created",),
    entry_id: str | None = None,
    persist_to_db: bool = True,
) -> OutboxEntry:
    """Simulate single PG transaction writing event + outbox. Idempotent via dedup_key.

    ``entry_id`` pins the outbox entry id (DB-backed callers pass the row id so
    in-mem and durable ids match, e.g. for ``mark_delivered``); ``None``
    preserves the legacy random-uuid behavior.
    """
    with _LOCK:
        global _LAST_EVENT_TS, _EVENTS_STRICTLY_ASC, _EVENTS_TRACKED_COUNT
        if dedup_key:
            existing = _DEDUP_OUTBOX_INDEX.get(dedup_key)
            if existing is not None and _DEDUP_EVENT_INDEX.get(dedup_key) is not None:
                return existing
        eid = str(event.get("id")) if event.get("id") else str(uuid.uuid4())
        event["id"] = eid
        event["dedup_key"] = dedup_key
        if event.get("created_at") is None:
            event["created_at"] = time.time()
        created_raw = event["created_at"]
        if len(_EVENTS) != _EVENTS_TRACKED_COUNT:
            _EVENTS_STRICTLY_ASC = False  # pyright: ignore[reportConstantRedefinition]
        if _EVENTS_STRICTLY_ASC and isinstance(created_raw, (int, float)):
            created_f = float(created_raw)
            if created_f > _LAST_EVENT_TS:
                _LAST_EVENT_TS = created_f  # pyright: ignore[reportConstantRedefinition]
            else:
                _EVENTS_STRICTLY_ASC = False  # pyright: ignore[reportConstantRedefinition]
        else:
            _EVENTS_STRICTLY_ASC = False  # pyright: ignore[reportConstantRedefinition]

        _EVENTS.append(event)
        entry = OutboxEntry(
            id=str(entry_id) if entry_id is not None else str(uuid.uuid4()),
            topic=topics[0],
            payload=event,
            dedup_key=dedup_key,
        )
        _OUTBOX.append(entry)
        _OUTBOX_ID_INDEX[entry.id] = entry
        if dedup_key:
            _DEDUP_EVENT_INDEX[dedup_key] = event
            _DEDUP_OUTBOX_INDEX[dedup_key] = entry

        # Evict oldest events if exceeding MAX_EVENTS to prevent memory leak (O(1) popleft)
        while len(_EVENTS) > MAX_EVENTS:
            evicted_evt = _EVENTS.popleft()
            e_key = evicted_evt.get("dedup_key")
            if e_key and _DEDUP_EVENT_INDEX.get(e_key) is evicted_evt:
                _DEDUP_EVENT_INDEX.pop(e_key, None)

        _EVENTS_TRACKED_COUNT = len(_EVENTS)  # pyright: ignore[reportConstantRedefinition]

        # Evict oldest outbox entries if exceeding MAX_OUTBOX (O(1) popleft)
        while len(_OUTBOX) > MAX_OUTBOX:
            evicted_out = _OUTBOX.popleft()
            _OUTBOX_ID_INDEX.pop(evicted_out.id, None)
            if evicted_out.dedup_key and _DEDUP_OUTBOX_INDEX.get(evicted_out.dedup_key) is evicted_out:
                _DEDUP_OUTBOX_INDEX.pop(evicted_out.dedup_key, None)

    # Non-blocking async C2 webhook dispatch and durable DB outbox persist
    should_persist_db = persist_to_db and entry_id is None
    try:
        main_loop = get_main_event_loop()
        if main_loop is not None and main_loop.is_running():
            try:
                curr_loop = asyncio.get_running_loop()
            except RuntimeError:
                curr_loop = None

            if curr_loop is main_loop:
                t1 = main_loop.create_task(_persist_and_deliver(entry, persist_to_db=should_persist_db))
                _BACKGROUND_TASKS.add(t1)
                t1.add_done_callback(_on_background_done)
            else:
                f1 = asyncio.run_coroutine_threadsafe(
                    _persist_and_deliver(entry, persist_to_db=should_persist_db), main_loop
                )
                f1.add_done_callback(_consume_future_exc)
    except RuntimeError:
        pass

    return entry


def update_outbox_status(
    outbox_id: str,
    status: str,
    *,
    attempts: int | None = None,
    next_attempt_at: float | None = None,
) -> None:
    """Update delivery state of an in-memory outbox entry under lock."""
    with _LOCK:
        entry = _OUTBOX_ID_INDEX.get(outbox_id)
        if entry is not None:
            entry.status = status
            if attempts is not None:
                entry.attempts = attempts
            entry.next_attempt_at = next_attempt_at


def _retry_backoff_seconds(attempts: int) -> float:
    return min(300.0, 2.0 * float(2 ** min(max(0, attempts - 1), 7)))


async def deliver_outbox_entry(entry: OutboxEntry, *, now_ts: float | None = None) -> str:
    """Deliver a single outbox entry to the configured C2 webhook and persist status.

    Returns one of: ``"delivered"``, ``"skipped"``, ``"retried"``, ``"disabled"``,
    or ``"inflight"``.
    """
    from ibvap.core.dispatcher import classify_c2_delivery_target, dispatch_c2_webhook
    from ibvap.services.persistence import update_outbox_delivery_in_db

    with _LOCK:
        if entry.status != "pending":
            return entry.status
        if entry.id in _INFLIGHT_OUTBOX_IDS:
            return "inflight"
        _INFLIGHT_OUTBOX_IDS.add(entry.id)

    try:
        should_send, label = classify_c2_delivery_target(dict(entry.payload))
        if label == "disabled":
            return "disabled"
        if not should_send:
            update_outbox_status(entry.id, "skipped", next_attempt_at=None)
            await update_outbox_delivery_in_db(entry.id, status="skipped", next_attempt_at=None)
            return "skipped"

        ok = await dispatch_c2_webhook(dict(entry.payload))
        if ok:
            mark_delivered(entry.id)
            await update_outbox_delivery_in_db(entry.id, status="done", next_attempt_at=None)
            return "delivered"

        ts = time.time() if now_ts is None else now_ts
        new_attempts = entry.attempts + 1
        next_at = ts + _retry_backoff_seconds(new_attempts)
        update_outbox_status(entry.id, "pending", attempts=new_attempts, next_attempt_at=next_at)
        await update_outbox_delivery_in_db(entry.id, status="pending", next_attempt_at=next_at)
        return "retried"
    finally:
        with _LOCK:
            _INFLIGHT_OUTBOX_IDS.discard(entry.id)


async def _persist_and_deliver(entry: OutboxEntry, *, persist_to_db: bool) -> None:
    if persist_to_db:
        from ibvap.services.persistence import save_outbox_event_to_db

        await save_outbox_event_to_db(entry)
    await deliver_outbox_entry(entry)


async def relay_pending_outbox(limit: int = 50, now_ts: float | None = None) -> dict[str, int]:
    """Attempt delivery for due pending outbox entries respecting exponential backoff."""
    from ibvap.core.dispatcher import get_settings

    summary = {"delivered": 0, "skipped": 0, "retried": 0}
    settings = get_settings()
    if not settings.c2_webhook_enabled or not settings.c2_webhook_url:
        return summary

    ts = time.time() if now_ts is None else now_ts
    with _LOCK:
        due = [
            o
            for o in _OUTBOX
            if o.status == "pending"
            and o.id not in _INFLIGHT_OUTBOX_IDS
            and (o.next_attempt_at is None or o.next_attempt_at <= ts)
        ][: max(1, limit)]

    for entry in due:
        outcome = await deliver_outbox_entry(entry, now_ts=ts)
        if outcome in summary:
            summary[outcome] += 1
    return summary


async def run_outbox_relay_loop(interval_seconds: float = 5.0) -> None:
    """Periodic background C2 outbox retry loop cancelled on app shutdown."""
    while True:
        await asyncio.sleep(interval_seconds)
        with contextlib.suppress(Exception):
            await relay_pending_outbox()


def list_events() -> list[dict[str, Any]]:
    with _LOCK:
        return list(_EVENTS)


def try_get_recent_events_page(limit: int, offset: int) -> tuple[list[dict[str, Any]], int] | None:
    """Fast O(limit) reverse page when all events are monotonically timestamped in insertion order."""
    with _LOCK:
        if not _EVENTS_STRICTLY_ASC or len(_EVENTS) != _EVENTS_TRACKED_COUNT:
            return None
        total = len(_EVENTS)
        if offset >= total or limit <= 0:
            return [], total
        items = list(itertools.islice(reversed(_EVENTS), offset, offset + limit))
        return items, total


def list_outbox(status: str | None = None) -> list[OutboxEntry]:
    with _LOCK:
        if status:
            return [o for o in _OUTBOX if o.status == status]
        return list(_OUTBOX)


def mark_delivered(outbox_id: str) -> None:
    update_outbox_status(outbox_id, "done", next_attempt_at=None)


def acknowledge_events(
    event_ids: Sequence[str],
    *,
    actor: str = "operator",
    note: str = "",
) -> list[tuple[str | None, dict[str, Any]]]:
    """Mark matching events acknowledged in memory and return ``(outbox_id, event)`` pairs."""
    targets = {str(eid).strip() for eid in event_ids if str(eid).strip()}
    if not targets:
        return []
    now = time.time()
    actor_clean = actor.strip() or "operator"
    note_clean = note.strip()
    updated: list[tuple[str | None, dict[str, Any]]] = []
    seen_event_ids: set[str] = set()

    with _LOCK:
        for entry in _OUTBOX:
            eid = str(entry.payload.get("id") or "")
            if eid in targets and eid not in seen_event_ids:
                entry.payload["acknowledged"] = True
                entry.payload["acknowledged_at"] = now
                entry.payload["acknowledged_by"] = actor_clean
                entry.payload["alert_state"] = "acknowledged"
                if note_clean:
                    entry.payload["ack_note"] = note_clean
                updated.append((entry.id, dict(entry.payload)))
                seen_event_ids.add(eid)

        for ev in _EVENTS:
            eid = str(ev.get("id") or "")
            if eid in targets:
                ev["acknowledged"] = True
                ev["acknowledged_at"] = now
                ev["acknowledged_by"] = actor_clean
                ev["alert_state"] = "acknowledged"
                if note_clean:
                    ev["ack_note"] = note_clean
                if eid not in seen_event_ids:
                    updated.append((None, dict(ev)))
                    seen_event_ids.add(eid)

    return updated


def clear_events() -> int:
    global _LAST_EVENT_TS, _EVENTS_STRICTLY_ASC, _EVENTS_TRACKED_COUNT
    with _LOCK:
        count = len(_EVENTS)
        _EVENTS.clear()
        _DEDUP_EVENT_INDEX.clear()
        _LAST_EVENT_TS = -1e100  # pyright: ignore[reportConstantRedefinition]
        _EVENTS_STRICTLY_ASC = True  # pyright: ignore[reportConstantRedefinition]
        _EVENTS_TRACKED_COUNT = 0  # pyright: ignore[reportConstantRedefinition]
        return count


def clear_all() -> None:
    global _LAST_EVENT_TS, _EVENTS_STRICTLY_ASC, _EVENTS_TRACKED_COUNT
    with _LOCK:
        _EVENTS.clear()
        _OUTBOX.clear()
        _DEDUP_EVENT_INDEX.clear()
        _DEDUP_OUTBOX_INDEX.clear()
        _OUTBOX_ID_INDEX.clear()
        _INFLIGHT_OUTBOX_IDS.clear()
        _LAST_EVENT_TS = -1e100  # pyright: ignore[reportConstantRedefinition]
        _EVENTS_STRICTLY_ASC = True  # pyright: ignore[reportConstantRedefinition]
        _EVENTS_TRACKED_COUNT = 0  # pyright: ignore[reportConstantRedefinition]


OUTBOX_LOCK = _LOCK
EVENTS_STORE = _EVENTS
OUTBOX_STORE = _OUTBOX
OUTBOX_ID_INDEX = _OUTBOX_ID_INDEX
DEDUP_EVENT_INDEX = _DEDUP_EVENT_INDEX
DEDUP_OUTBOX_INDEX = _DEDUP_OUTBOX_INDEX
