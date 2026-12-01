"""Transactional outbox - in-mem Phase 3 slice.

Production uses PostgreSQL table `outbox` with FOR UPDATE SKIP LOCKED polling (ADR-0005).
Phase 3 slice uses in-mem list but preserves same API: atomic write of event+outbox.
"""

from __future__ import annotations

import asyncio
import contextlib
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import Any

MAX_EVENTS = 10_000
MAX_OUTBOX = 10_000

_LOCK = threading.RLock()
_MAIN_LOOP: asyncio.AbstractEventLoop | None = None


def set_main_event_loop(loop: asyncio.AbstractEventLoop | None) -> None:
    global _MAIN_LOOP
    _MAIN_LOOP = loop


def get_main_event_loop() -> asyncio.AbstractEventLoop | None:
    return _MAIN_LOOP


@dataclass
class OutboxEntry:
    id: str
    topic: str
    payload: dict[str, Any]
    dedup_key: str | None
    status: str = "pending"
    created_at: float = field(default_factory=time.time)


_OUTBOX: deque[OutboxEntry] = deque()
_EVENTS: deque[dict[str, Any]] = deque()
# O(1) indexes to avoid O(n) scans per write/deliver on large streams.
_DEDUP_EVENT_INDEX: dict[str, dict[str, Any]] = {}
_DEDUP_OUTBOX_INDEX: dict[str, OutboxEntry] = {}
_OUTBOX_ID_INDEX: dict[str, OutboxEntry] = {}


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
        if dedup_key:
            existing = _DEDUP_OUTBOX_INDEX.get(dedup_key)
            if existing is not None and _DEDUP_EVENT_INDEX.get(dedup_key) is not None:
                return existing
        eid = str(event.get("id")) if event.get("id") else str(uuid.uuid4())
        event["id"] = eid
        event["dedup_key"] = dedup_key
        if event.get("created_at") is None:
            event["created_at"] = time.time()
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

        # Evict oldest outbox entries if exceeding MAX_OUTBOX (O(1) popleft)
        while len(_OUTBOX) > MAX_OUTBOX:
            evicted_out = _OUTBOX.popleft()
            _OUTBOX_ID_INDEX.pop(evicted_out.id, None)
            if evicted_out.dedup_key and _DEDUP_OUTBOX_INDEX.get(evicted_out.dedup_key) is evicted_out:
                _DEDUP_OUTBOX_INDEX.pop(evicted_out.dedup_key, None)

    # Non-blocking async C2 webhook dispatch and durable DB outbox persist
    should_persist_db = persist_to_db and entry_id is None
    try:
        from ibvap.core.dispatcher import dispatch_c2_webhook
        from ibvap.services.persistence import save_outbox_event_to_db

        main_loop = get_main_event_loop()
        if main_loop is not None and main_loop.is_running():
            try:
                curr_loop = asyncio.get_running_loop()
            except RuntimeError:
                curr_loop = None

            if curr_loop is main_loop:
                t1 = main_loop.create_task(dispatch_c2_webhook(dict(event)))
                _BACKGROUND_TASKS.add(t1)
                t1.add_done_callback(_on_background_done)
                if should_persist_db:
                    t2 = main_loop.create_task(save_outbox_event_to_db(entry))
                    _BACKGROUND_TASKS.add(t2)
                    t2.add_done_callback(_on_background_done)
            else:
                f1 = asyncio.run_coroutine_threadsafe(dispatch_c2_webhook(dict(event)), main_loop)
                f1.add_done_callback(_consume_future_exc)
                if should_persist_db:
                    f2 = asyncio.run_coroutine_threadsafe(save_outbox_event_to_db(entry), main_loop)
                    f2.add_done_callback(_consume_future_exc)
    except RuntimeError:
        pass

    return entry


def list_events() -> list[dict[str, Any]]:
    with _LOCK:
        return list(_EVENTS)


def list_outbox(status: str | None = None) -> list[OutboxEntry]:
    with _LOCK:
        if status:
            return [o for o in _OUTBOX if o.status == status]
        return list(_OUTBOX)


def mark_delivered(outbox_id: str) -> None:
    with _LOCK:
        entry = _OUTBOX_ID_INDEX.get(outbox_id)
        if entry is not None:
            entry.status = "done"


def clear_events() -> int:
    with _LOCK:
        count = len(_EVENTS)
        _EVENTS.clear()
        _DEDUP_EVENT_INDEX.clear()
        return count


def clear_all() -> None:
    with _LOCK:
        _EVENTS.clear()
        _OUTBOX.clear()
        _DEDUP_EVENT_INDEX.clear()
        _DEDUP_OUTBOX_INDEX.clear()
        _OUTBOX_ID_INDEX.clear()
