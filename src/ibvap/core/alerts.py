"""Alert workflow - Phase 5, spec 17.

States: open -> acknowledged -> assigned -> resolved/dismissed with audit.
"""

from __future__ import annotations

import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Literal

AlertState = Literal["open", "acknowledged", "assigned", "resolved", "dismissed"]
AlertSeverity = Literal["low", "medium", "high", "critical"]


def _empty_audit() -> list[dict[str, Any]]:
    return []


@dataclass
class Alert:
    id: str
    event_id: str
    camera_id: str
    severity: AlertSeverity
    state: AlertState = "open"
    assignee: str | None = None
    audit: list[dict[str, Any]] = field(default_factory=_empty_audit)
    max_audit: int = 100  # bound per-alert audit memory

    def log(self, action: str, actor: str, note: str = "") -> None:
        self.audit.append({"ts": time.time(), "action": action, "actor": actor, "note": note, "state": self.state})
        if len(self.audit) > self.max_audit:
            del self.audit[: len(self.audit) - self.max_audit]

    def acknowledge(self, actor: str) -> None:
        if self.state != "open":
            raise ValueError(f"Cannot acknowledge from {self.state}")
        self.state = "acknowledged"
        self.log("acknowledge", actor)

    def assign(self, assignee: str, actor: str) -> None:
        if self.state not in {"open", "acknowledged"}:
            raise ValueError(f"Cannot assign from {self.state}")
        self.assignee = assignee
        self.state = "assigned"
        self.log("assign", actor, note=f"to {assignee}")

    def resolve(self, actor: str) -> None:
        if self.state not in {"acknowledged", "assigned"}:
            raise ValueError(f"Cannot resolve from {self.state}")
        self.state = "resolved"
        self.log("resolve", actor)

    def dismiss(self, actor: str, reason: str) -> None:
        if not reason:
            raise ValueError("Dismiss reason required")
        self.state = "dismissed"
        self.log("dismiss", actor, note=reason)


_ALERTS: dict[str, Alert] = {}


def create_alert(event_id: str, camera_id: str, severity: AlertSeverity = "high") -> Alert:
    aid = str(uuid.uuid4())
    a = Alert(id=aid, event_id=event_id, camera_id=camera_id, severity=severity)
    a.log("create", "system")
    _ALERTS[aid] = a
    return a


def get_alert(alert_id: str) -> Alert | None:
    return _ALERTS.get(alert_id)
