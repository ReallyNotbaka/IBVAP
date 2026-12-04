"""Events timeline - Phase 3 slice."""

from __future__ import annotations

from datetime import datetime
from functools import lru_cache
from typing import Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from ibvap.api.auth import require_api_token
from ibvap.events.outbox import (
    acknowledge_events,
    clear_events,
    list_events,
    list_outbox,
    try_get_recent_events_page,
)

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/v1/events", tags=["events"])


@lru_cache(maxsize=16384)
def _parse_iso_timestamp(val: str) -> float:
    try:
        return float(val)
    except ValueError:
        try:
            return datetime.fromisoformat(val).timestamp()
        except Exception:
            return 0.0


def _parse_timestamp(val: Any) -> float:
    if isinstance(val, float):
        return val
    if isinstance(val, int):
        return float(val)
    if isinstance(val, str):
        return _parse_iso_timestamp(val)
    return 0.0


# Hoisted tab-category sets to avoid per-event set allocations.
_WATCHLIST_TABS = {"watchlist", "watchlist_matches", "watchlist matches"}
_INTRUSION_TABS = {"intrusions", "intrusion"}
_EXIT_TABS = {"exits", "exit"}
_SYSTEM_TABS = {"system", "sys"}
# Task 5: every accepted tab value (422 on anything else — never silently dump).
_VALID_TABS = _WATCHLIST_TABS | _INTRUSION_TABS | _EXIT_TABS | _SYSTEM_TABS | {"all"}


@router.get("", response_model=dict[str, Any])
async def get_events(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    tab: str | None = Query(None, description="Category tab: all, watchlist, intrusions, exits, system"),
    camera_id: str | None = Query(None),
    event_type: str | None = Query(None),
    exclude_types: str | None = Query(None, description="Comma-separated event types to exclude"),
    include_acknowledged: bool = Query(True, description="Include already-acknowledged alerts"),
) -> dict[str, Any]:
    tab_clean = tab.lower().strip() if tab else None
    if tab_clean and tab_clean not in _VALID_TABS:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_tab", "message": f"Unknown events tab: {tab!r}"},
        )
    if (
        (tab_clean is None or tab_clean == "all")
        and camera_id is None
        and not exclude_types
        and event_type is None
        and include_acknowledged
    ):
        fast_page = try_get_recent_events_page(limit, offset)
        if fast_page is not None:
            items, total = fast_page
            return {"items": items, "total": total, "limit": limit, "offset": offset}

    raw = list_events()
    # Hoist filter keys out of the loop (avoids per-event lower()/strip()).
    event_type_lower = event_type.lower() if event_type else None
    excluded_types: set[str] = (
        {t.strip().lower() for t in exclude_types.split(",") if t.strip()} if exclude_types else set()
    )
    want_watchlist = tab_clean in _WATCHLIST_TABS if tab_clean else False
    want_intrusion = tab_clean in _INTRUSION_TABS if tab_clean else False
    want_exit = tab_clean in _EXIT_TABS if tab_clean else False
    want_system = tab_clean in _SYSTEM_TABS if tab_clean else False

    matches: list[dict[str, Any]] = []
    match_ts: list[float] = []
    prev_ts = -1e100
    strictly_ascending = True
    parse_ts = _parse_timestamp
    for ev in raw:
        if not include_acknowledged and bool(ev.get("acknowledged", False)):
            continue
        if camera_id and ev.get("camera_id") != camera_id:
            continue
        etype = str(ev.get("event_type", "")).lower()
        if excluded_types and etype in excluded_types:
            continue
        if event_type_lower and etype != event_type_lower:
            continue

        if tab_clean:
            if want_watchlist:
                if not ("watchlist" in etype or "suspect" in etype):
                    continue
            elif want_intrusion:
                if "intrusion" not in etype:
                    continue
            elif want_exit:
                if "exit" not in etype:
                    continue
            elif want_system and not (
                "system" in etype or "low_vis" in etype or "offline" in etype or "reconnect" in etype
            ):
                continue

        ts = parse_ts(ev.get("created_at"))
        if ts <= prev_ts:
            strictly_ascending = False
        prev_ts = ts
        matches.append(ev)
        match_ts.append(ts)

    if len(matches) > 1:
        if strictly_ascending:
            matches.reverse()
        else:
            # Sort indices using pre-parsed float timestamps (preserves stable tie order)
            order = sorted(range(len(matches)), key=lambda i: match_ts[i], reverse=True)
            matches = [matches[i] for i in order]
    total = len(matches)
    # Task 5: bounded page (OOM-safe on large fleets) + total for UI paging.
    return {"items": matches[offset : offset + limit], "total": total, "limit": limit, "offset": offset}


class AcknowledgeRequest(BaseModel):
    actor: str = Field(default="operator", max_length=120)
    note: str = Field(default="", max_length=500)


class BatchAcknowledgeRequest(AcknowledgeRequest):
    event_ids: list[str] = Field(default_factory=list, max_length=200)


@router.post("/acknowledge", response_model=dict[str, Any])
async def acknowledge_event_batch(
    payload: BatchAcknowledgeRequest,
    _auth: bool = Depends(require_api_token),
) -> dict[str, Any]:
    from ibvap.services.persistence import persist_acknowledged_events_to_db

    records = acknowledge_events(payload.event_ids, actor=payload.actor, note=payload.note)
    await persist_acknowledged_events_to_db(records)
    return {
        "status": "acknowledged",
        "acknowledged_ids": [str(ev.get("id")) for _, ev in records],
        "count": len(records),
    }


@router.post("/{event_id}/acknowledge", response_model=dict[str, Any])
async def acknowledge_single_event(
    event_id: str,
    payload: AcknowledgeRequest | None = None,
    _auth: bool = Depends(require_api_token),
) -> dict[str, Any]:
    from ibvap.services.persistence import persist_acknowledged_events_to_db

    req = payload or AcknowledgeRequest()
    records = acknowledge_events([event_id], actor=req.actor, note=req.note)
    if not records:
        raise HTTPException(
            status_code=404,
            detail={"code": "event_not_found", "message": f"Event {event_id!r} not found"},
        )
    await persist_acknowledged_events_to_db(records)
    return {
        "status": "acknowledged",
        "acknowledged_ids": [str(ev.get("id")) for _, ev in records],
        "event": records[0][1],
    }


@router.delete("", response_model=dict[str, Any])
async def delete_events(_auth: bool = Depends(require_api_token)) -> dict[str, Any]:
    # Task 1 P0: mutating route now behind API-token guard.
    from ibvap.events.outbox import clear_all
    from ibvap.services.persistence import clear_outbox_events_from_db

    count = clear_events()
    clear_all()
    db_count = await clear_outbox_events_from_db()
    return {"status": "cleared", "deleted_count": count, "db_deleted_count": db_count}


@router.get("/outbox", response_model=list[dict[str, Any]])
async def get_outbox() -> list[dict[str, Any]]:
    return [
        {
            "id": o.id,
            "topic": o.topic,
            "status": o.status,
            "dedup_key": o.dedup_key,
            "attempts": o.attempts,
            "next_attempt_at": o.next_attempt_at,
        }
        for o in list_outbox()
    ]
