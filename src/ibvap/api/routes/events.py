"""Events timeline - Phase 3 slice."""

from __future__ import annotations

from datetime import datetime
from typing import Any

import structlog
from fastapi import APIRouter, Depends, HTTPException, Query

from ibvap.api.auth import require_api_token
from ibvap.events.outbox import clear_events, list_events, list_outbox

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/v1/events", tags=["events"])


def _parse_timestamp(val: Any) -> float:
    if val is None:
        return 0.0
    if isinstance(val, (int, float)):
        return float(val)
    if isinstance(val, str):
        try:
            return float(val)
        except ValueError:
            try:
                return datetime.fromisoformat(val).timestamp()
            except Exception:
                return 0.0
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
) -> dict[str, Any]:
    tab_clean = tab.lower().strip() if tab else None
    if tab_clean and tab_clean not in _VALID_TABS:
        raise HTTPException(
            status_code=422,
            detail={"code": "invalid_tab", "message": f"Unknown events tab: {tab!r}"},
        )
    raw = list_events()
    # Hoist filter keys out of the loop (avoids per-event lower()/strip()).
    event_type_lower = event_type.lower() if event_type else None
    excluded_types = {t.strip().lower() for t in exclude_types.split(",") if t.strip()} if exclude_types else set()
    want_watchlist = tab_clean in _WATCHLIST_TABS if tab_clean else False
    want_intrusion = tab_clean in _INTRUSION_TABS if tab_clean else False
    want_exit = tab_clean in _EXIT_TABS if tab_clean else False
    want_system = tab_clean in _SYSTEM_TABS if tab_clean else False

    matches: list[dict[str, Any]] = []
    for ev in raw:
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

        matches.append(ev)

    matches.sort(key=lambda ev: _parse_timestamp(ev.get("created_at")), reverse=True)
    total = len(matches)
    # Task 5: bounded page (OOM-safe on large fleets) + total for UI paging.
    return {"items": matches[offset : offset + limit], "total": total, "limit": limit, "offset": offset}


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
    return [{"id": o.id, "topic": o.topic, "status": o.status, "dedup_key": o.dedup_key} for o in list_outbox()]
