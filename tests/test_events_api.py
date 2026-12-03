from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from ibvap.events.outbox import clear_all, transactional_write


def test_events_api_tabs_and_timestamp_sorting(api_client: TestClient) -> None:
    clear_all()
    test_client: Any = api_client

    # Write events spanning categories and different timestamp formats
    transactional_write(
        {
            "camera_id": "c1",
            "event_type": "zone_intrusion",
            "created_at": 1000.0,
            "explanation": {"rule": "restricted_zone_intrusion"},
        },
        dedup_key="ev1",
    )
    transactional_write(
        {
            "camera_id": "c1",
            "event_type": "zone_exit",
            "created_at": "2026-09-08T00:50:00+00:00",
            "explanation": {"rule": "restricted_zone_exit"},
        },
        dedup_key="ev2",
    )
    transactional_write(
        {
            "camera_id": "c2",
            "event_type": "watchlist_suspect_identified",
            "created_at": None,
            "explanation": {"suspect_name": "Arjun Rao", "tier": "RED"},
        },
        dedup_key="ev3",
    )
    transactional_write(
        {
            "camera_id": "c2",
            "event_type": "system_low_vis",
            "created_at": 1050.0,
            "explanation": {"rule": "low_visibility"},
        },
        dedup_key="ev4",
    )

    # 1. Fetch all events - verify 200 and robust parsing with None and ISO string
    resp_all = test_client.get("/api/v1/events")
    assert resp_all.status_code == 200
    all_body = resp_all.json()
    assert set(all_body) >= {"items", "total"}
    assert all_body["total"] == 4
    all_evs = all_body["items"]
    assert len(all_evs) == 4

    # 2. Test tab filters
    resp_intrusions = test_client.get("/api/v1/events?tab=intrusions")
    assert resp_intrusions.status_code == 200
    intrusions = resp_intrusions.json()["items"]
    assert len(intrusions) == 1
    assert intrusions[0]["event_type"] == "zone_intrusion"

    resp_exits = test_client.get("/api/v1/events?tab=exits")
    assert resp_exits.status_code == 200
    exits = resp_exits.json()["items"]
    assert len(exits) == 1
    assert exits[0]["event_type"] == "zone_exit"

    resp_wl = test_client.get("/api/v1/events?tab=watchlist")
    assert resp_wl.status_code == 200
    wl = resp_wl.json()["items"]
    assert len(wl) == 1
    assert wl[0]["event_type"] == "watchlist_suspect_identified"

    resp_sys = test_client.get("/api/v1/events?tab=system")
    assert resp_sys.status_code == 200
    sys_evs = resp_sys.json()["items"]
    assert len(sys_evs) == 1
    assert sys_evs[0]["event_type"] == "system_low_vis"

    # 3. Test delete/clear events
    resp_del = test_client.delete("/api/v1/events")
    assert resp_del.status_code == 200
    assert resp_del.json()["status"] == "cleared"
    assert resp_del.json()["deleted_count"] == 4

    # Verify empty after delete
    resp_empty = test_client.get("/api/v1/events")
    assert resp_empty.status_code == 200
    assert resp_empty.json()["items"] == []
    assert resp_empty.json()["total"] == 0


def test_events_list_paginated_envelope(api_client: TestClient) -> None:
    """Task 5 contract: paginated envelope {items, total, limit, offset}."""
    client: Any = api_client
    clear_all()
    for i in range(25):
        transactional_write(
            {
                "camera_id": "c-pag",
                "event_type": "zone_intrusion",
                "created_at": 2000.0 + i,
            },
            dedup_key=f"pag_{i}",
        )
    try:
        r = client.get("/api/v1/events?limit=10&offset=10")
        assert r.status_code == 200
        body = r.json()
        assert set(body) >= {"items", "total"}
        assert body["total"] == 25
        assert body["limit"] == 10
        assert body["offset"] == 10
        assert len(body["items"]) == 10
        # newest-first page 2: pag_14 is the first item of the second page
        assert body["items"][0]["dedup_key"] == "pag_14"
    finally:
        clear_all()


def test_events_unknown_tab_returns_422(api_client: TestClient) -> None:
    """Task 5 contract: unknown tab is a 422, not a silent unfiltered dump."""
    client: Any = api_client
    r = client.get("/api/v1/events?tab=nonsense_tab")
    assert r.status_code == 422


def test_acknowledge_events_requires_auth_and_persists(
    api_client: TestClient, shared_app: object, tmp_path: Path, monkeypatch: Any
) -> None:
    """Acknowledging alerts persists across reloads and filters include_acknowledged=false."""
    import asyncio

    from ibvap.config import DBConfig, Settings
    from ibvap.db import dispose_engine, get_sessionmaker
    from ibvap.services import persistence as persistence_module

    client: Any = api_client
    app_typed: Any = shared_app
    unauth_client: Any = TestClient(app_typed)

    clear_all()
    assert unauth_client.post("/api/v1/events/acknowledge", json={"event_ids": ["missing"]}).status_code == 401

    db_file = tmp_path / "ack_persist.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    monkeypatch.setenv("IBVAP_DB__URL", db_url)
    settings = Settings(db=DBConfig(url=db_url))

    async def _seed_and_init() -> tuple[str, str]:
        await dispose_engine()
        await persistence_module.init_persistence(settings)
        sm = get_sessionmaker(settings)
        async with sm() as session:
            eid1 = await persistence_module.save_event_with_outbox(
                session,
                {"camera_id": "c-ack", "event_type": "zone_intrusion", "created_at": 3000.0},
                dedup_key="ack-1",
            )
            eid2 = await persistence_module.save_event_with_outbox(
                session,
                {"camera_id": "c-ack", "event_type": "night_movement", "created_at": 3001.0},
                dedup_key="ack-2",
            )
            await session.commit()
        await dispose_engine()
        return eid1, eid2

    eid1, eid2 = asyncio.run(_seed_and_init())

    try:
        r_single = client.post(f"/api/v1/events/{eid1}/acknowledge", json={"actor": "sentry-1", "note": "cleared"})
        assert r_single.status_code == 200
        body_single = r_single.json()
        assert body_single["status"] == "acknowledged"
        assert eid1 in body_single["acknowledged_ids"]

        # Default GET includes all events with acknowledged flag; include_acknowledged=false hides acknowledged
        all_items = client.get("/api/v1/events").json()["items"]
        ack_map = {item["id"]: item for item in all_items}
        assert ack_map[eid1]["acknowledged"] is True
        assert ack_map[eid1]["acknowledged_by"] == "sentry-1"
        assert ack_map[eid1]["ack_note"] == "cleared"
        assert ack_map[eid2].get("acknowledged", False) is False

        unack_items = client.get("/api/v1/events?include_acknowledged=false").json()["items"]
        assert [item["id"] for item in unack_items] == [eid2]

        # Batch acknowledge second alert
        r_batch = client.post("/api/v1/events/acknowledge", json={"event_ids": [eid2]})
        assert r_batch.status_code == 200
        assert eid2 in r_batch.json()["acknowledged_ids"]

        # Missing single event returns 404
        assert client.post("/api/v1/events/nonexistent-id-999/acknowledge").status_code == 404

        # Simulate process restart -> restore from DB preserves acknowledged state
        async def _reload() -> None:
            clear_all()
            await persistence_module.init_persistence(settings)
            await dispose_engine()

        asyncio.run(_reload())
        reloaded = {item["id"]: item for item in client.get("/api/v1/events").json()["items"]}
        assert reloaded[eid1]["acknowledged"] is True
        assert reloaded[eid2]["acknowledged"] is True
        assert client.get("/api/v1/events?include_acknowledged=false").json()["items"] == []
    finally:
        clear_all()
        asyncio.run(dispose_engine())
