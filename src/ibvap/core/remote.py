"""Remote / offline - spec 23.

Durable outbox counts, storage pressure thresholds.
"""

from __future__ import annotations

import shutil
import time
from dataclasses import dataclass
from pathlib import Path

from ibvap.events.outbox import list_outbox


@dataclass(frozen=True)
class StoragePressure:
    level: str  # normal|warning|constrained|critical|emergency
    used_percent: float
    runway_days: float | None


def storage_pressure(path: str = "data") -> StoragePressure:
    target = Path(path)
    while not target.exists() and target != target.parent:
        target = target.parent
    usage = shutil.disk_usage(target)
    used = (usage.used / usage.total) * 100 if usage.total else 0.0
    if used >= 95:
        level = "emergency"
    elif used >= 90:
        level = "critical"
    elif used >= 80:
        level = "constrained"
    elif used >= 70:
        level = "warning"
    else:
        level = "normal"
    # runway estimate would use write rate
    return StoragePressure(level=level, used_percent=used, runway_days=None)


def outbox_backlog() -> dict[str, int | float | None]:
    pending = list(list_outbox(status="pending"))
    oldest_age = round(max(0.0, time.time() - min(o.created_at for o in pending)), 1) if pending else 0.0
    return {
        "count": len(pending),
        "bytes": sum(len(str(o.payload)) for o in pending),
        "oldest_age": oldest_age,
    }


def should_accept_upload(pressure: StoragePressure) -> bool:
    # per spec 23: stop accepting new uploads first under pressure
    return pressure.level in {"normal", "warning"}
