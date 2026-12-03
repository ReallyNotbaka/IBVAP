"""Tests for durable C2 outbox delivery status tracking and exponential-backoff relay."""

from __future__ import annotations

import time
from collections.abc import AsyncIterator
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select

from ibvap.config import DBConfig, Settings
from ibvap.core import dispatcher as dispatcher_module
from ibvap.core.dispatcher import SystemSettings, save_settings
from ibvap.core.remote import outbox_backlog
from ibvap.db import dispose_engine, get_sessionmaker
from ibvap.events import outbox as outbox_module
from ibvap.models import Outbox as DBOutbox
from ibvap.services import persistence as persistence_module


@pytest.fixture(autouse=True)
async def isolate_outbox() -> AsyncIterator[None]:
    outbox_module.clear_all()
    save_settings(SystemSettings())
    await dispose_engine()
    yield
    outbox_module.clear_all()
    save_settings(SystemSettings())
    await dispose_engine()


@pytest.mark.asyncio
async def test_deliver_outbox_entry_marks_done_in_memory_and_db(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_file = tmp_path / "relay_done.db"
    settings = Settings(db=DBConfig(url=f"sqlite+aiosqlite:///{db_file.as_posix()}"))
    await persistence_module.init_persistence(settings)

    sent_payloads: list[dict[str, object]] = []

    async def fake_post(url: str, payload: dict[str, object], timeout_s: float) -> httpx.Response:
        del url, timeout_s
        sent_payloads.append(payload)
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(dispatcher_module, "_post_webhook", fake_post)
    monkeypatch.setattr(
        dispatcher_module,
        "_CURRENT_SETTINGS",
        SystemSettings(c2_webhook_url="https://8.8.8.8/c2", c2_webhook_enabled=True, c2_min_severity="HIGH"),
    )

    entry = outbox_module.transactional_write(
        {"camera_id": "cam-1", "event_type": "zone_intrusion", "confidence": 0.91},
        dedup_key="relay-done-1",
    )
    await persistence_module.save_outbox_event_to_db(entry)

    outcome = await outbox_module.deliver_outbox_entry(entry)
    assert outcome == "delivered"
    assert len(sent_payloads) == 1
    assert entry.status == "done"
    assert outbox_backlog()["count"] == 0

    sm = get_sessionmaker(settings)
    async with sm() as session:
        row = (await session.execute(select(DBOutbox).where(DBOutbox.dedup_key == "relay-done-1"))).scalar_one()
        assert row.status == "done"
        assert row.next_attempt_at is None


@pytest.mark.asyncio
async def test_outbox_relay_backoff_and_recovery_after_outage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "relay_retry.db"
    settings = Settings(db=DBConfig(url=f"sqlite+aiosqlite:///{db_file.as_posix()}"))
    await persistence_module.init_persistence(settings)

    fail_mode = {"fail": True, "calls": 0}

    async def fake_post(url: str, payload: dict[str, object], timeout_s: float) -> httpx.Response:
        del url, payload, timeout_s
        fail_mode["calls"] += 1
        if fail_mode["fail"]:
            return httpx.Response(503, text="C2 unavailable")
        return httpx.Response(202, json={"accepted": True})

    monkeypatch.setattr(dispatcher_module, "_post_webhook", fake_post)
    monkeypatch.setattr(
        dispatcher_module,
        "_CURRENT_SETTINGS",
        SystemSettings(c2_webhook_url="https://8.8.8.8/c2", c2_webhook_enabled=True, c2_min_severity="HIGH"),
    )

    entry = outbox_module.transactional_write(
        {"camera_id": "cam-2", "event_type": "watchlist_hit", "confidence": 0.88},
        dedup_key="relay-retry-1",
    )
    await persistence_module.save_outbox_event_to_db(entry)

    t0 = time.time()
    summary1 = await outbox_module.relay_pending_outbox(now_ts=t0)
    assert summary1["retried"] == 1
    assert entry.status == "pending"
    assert entry.attempts == 1
    assert entry.next_attempt_at is not None and entry.next_attempt_at > t0
    assert outbox_backlog()["count"] == 1

    # Immediate re-poll within backoff window must NOT spam C2 webhook
    summary2 = await outbox_module.relay_pending_outbox(now_ts=t0 + 0.2)
    assert fail_mode["calls"] == 1
    assert summary2["delivered"] == 0 and summary2["retried"] == 0

    # WAN/C2 recovers and backoff deadline passes -> relay succeeds and persists "done"
    fail_mode["fail"] = False
    summary3 = await outbox_module.relay_pending_outbox(now_ts=entry.next_attempt_at + 1.0)
    assert summary3["delivered"] == 1
    assert fail_mode["calls"] == 2
    assert entry.status == "done"
    assert entry.next_attempt_at is None
    assert outbox_backlog()["count"] == 0

    sm = get_sessionmaker(settings)
    async with sm() as session:
        row = (await session.execute(select(DBOutbox).where(DBOutbox.dedup_key == "relay-retry-1"))).scalar_one()
        assert row.status == "done"
        assert row.next_attempt_at is None


@pytest.mark.asyncio
async def test_outbox_severity_filtered_events_mark_skipped(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "relay_skip.db"
    settings = Settings(db=DBConfig(url=f"sqlite+aiosqlite:///{db_file.as_posix()}"))
    await persistence_module.init_persistence(settings)

    monkeypatch.setattr(
        dispatcher_module,
        "_CURRENT_SETTINGS",
        SystemSettings(c2_webhook_url="https://8.8.8.8/c2", c2_webhook_enabled=True, c2_min_severity="CRITICAL"),
    )

    entry = outbox_module.transactional_write(
        {"camera_id": "cam-3", "event_type": "night_movement", "confidence": 0.7},
        dedup_key="relay-skip-1",
    )
    await persistence_module.save_outbox_event_to_db(entry)

    outcome = await outbox_module.deliver_outbox_entry(entry)
    assert outcome == "skipped"
    assert entry.status == "skipped"
    assert outbox_backlog()["count"] == 0

    sm = get_sessionmaker(settings)
    async with sm() as session:
        row = (await session.execute(select(DBOutbox).where(DBOutbox.dedup_key == "relay-skip-1"))).scalar_one()
        assert row.status == "skipped"


@pytest.mark.asyncio
async def test_pending_outbox_restored_after_restart_and_relayed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_file = tmp_path / "relay_restore.db"
    settings = Settings(db=DBConfig(url=f"sqlite+aiosqlite:///{db_file.as_posix()}"))
    await persistence_module.init_persistence(settings)

    sm = get_sessionmaker(settings)
    async with sm() as session:
        eid = await persistence_module.save_event_with_outbox(
            session,
            {"camera_id": "cam-4", "event_type": "zone_intrusion", "confidence": 0.92},
            dedup_key="relay-restore-1",
        )
        await session.commit()

    # Restart simulation: wipe in-memory state and restore from DB
    outbox_module.clear_all()
    assert outbox_backlog()["count"] == 0
    await persistence_module.init_persistence(settings)
    assert outbox_backlog()["count"] == 1

    async def fake_post(url: str, payload: dict[str, object], timeout_s: float) -> httpx.Response:
        del url, payload, timeout_s
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(dispatcher_module, "_post_webhook", fake_post)
    monkeypatch.setattr(
        dispatcher_module,
        "_CURRENT_SETTINGS",
        SystemSettings(c2_webhook_url="https://8.8.8.8/c2", c2_webhook_enabled=True, c2_min_severity="HIGH"),
    )

    summary = await outbox_module.relay_pending_outbox(now_ts=time.time() + 1.0)
    assert summary["delivered"] == 1
    assert outbox_module.OUTBOX_ID_INDEX[eid].status == "done"
    assert outbox_backlog()["count"] == 0
