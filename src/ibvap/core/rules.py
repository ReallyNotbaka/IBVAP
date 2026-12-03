"""Rule engine - Phase 4."""

from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Literal

from ibvap.core.geometry import intersect, point_in_polygon

TripDirection = Literal["outside_to_inside", "inside_to_outside", "both"]


@dataclass(frozen=True)
class Tripwire:
    id: str
    name: str
    p1: tuple[float, float]
    p2: tuple[float, float]
    direction: TripDirection = "both"
    hysteresis: float = 0.02


def _side(p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


@dataclass
class TripwireState:
    last_side: float | None = None
    armed: bool = True
    last_cross: float = 0.0
    last_pos: tuple[float, float] | None = None


@dataclass
class LoiterState:
    enter_ts: float | None = None
    dwell_triggered: bool = False
    outside_streak: int = 0


_VEHICLE_CLASSES = frozenset({"car", "truck", "bus", "motorcycle"})


@dataclass
class BehaviorState:
    history: deque[tuple[float, tuple[float, float]]] = field(default_factory=lambda: deque(maxlen=40))
    anchor_pos: tuple[float, float] | None = None
    stationary_since: float | None = None
    stopped_triggered: bool = False


class RuleEngine:
    def __init__(
        self,
        zones: list[dict[str, Any]] | None = None,
        tripwires: list[Tripwire] | None = None,
        loiter_seconds: float = 10.0,
        cooldown_seconds: float = 5.0,
    ) -> None:
        self.zones = zones or []
        self.tripwires = {tw.id: tw for tw in (tripwires or [])}
        self.loiter_seconds = loiter_seconds
        self.cooldown_seconds = cooldown_seconds
        self._trip_state: dict[int, dict[str, TripwireState]] = {}
        self._loiter_state: dict[int, dict[str, LoiterState]] = {}
        self._behavior_state: dict[int, BehaviorState] = {}
        self._last_event_at: dict[str, float] = {}

    def reset(self) -> None:
        """Clear per-track dwell/side state. Call on stream epoch bumps:
        tracker IDs restart at 1, so a new track 1 must never inherit the
        previous track 1's dwell time or tripwire side.
        """
        self._trip_state.clear()
        self._loiter_state.clear()
        self._behavior_state.clear()
        self._last_event_at.clear()

    def clear_loiter_state(self) -> None:
        """Clear accumulated zone loitering dwell timers when the zone changes."""
        self._loiter_state.clear()

    def check_tripwire(self, track_id: int, footpoint: tuple[float, float], timestamp: float) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for tw_id, tw in self.tripwires.items():
            # get() chains avoid constructing a TripwireState default on every
            # per-track-per-frame call (setdefault evaluates its default eagerly).
            per_track = self._trip_state.get(track_id)
            if per_track is None:
                per_track = self._trip_state[track_id] = {}
            st = per_track.get(tw_id)
            if st is None:
                st = per_track[tw_id] = TripwireState()
            # Canonical orientation: endpoint order is a drawing detail and
            # must not flip sides (and hence directional filtering).
            a, b = (tw.p1, tw.p2) if tw.p1 <= tw.p2 else (tw.p2, tw.p1)
            side = _side(footpoint, a, b)
            if not st.armed:
                if st.last_side is not None and abs(side - st.last_side) > tw.hysteresis:
                    st.armed = True
                else:
                    continue
            if st.last_side is None or st.last_pos is None:
                st.last_side = side
                st.last_pos = footpoint
                continue
            # A side flip alone is not a crossing (walking around the
            # segment's end flips the infinite-line side): the movement
            # segment must actually intersect the tripwire segment.
            crossed = (st.last_side * side) < 0 and intersect(st.last_pos, footpoint, a, b)
            if crossed:
                direction_ok = (
                    tw.direction == "both"
                    or (tw.direction == "outside_to_inside" and st.last_side > 0 and side < 0)
                    or (tw.direction == "inside_to_outside" and st.last_side < 0 and side > 0)
                )
                if direction_ok:
                    dedup = f"trip:{tw_id}:{track_id}"
                    if self._should_emit(dedup, timestamp):
                        events.append({"type": "tripwire_cross", "tripwire_id": tw_id, "direction": tw.direction})
                        st.armed = False
                        st.last_cross = timestamp
            if abs(side) > 1e-12:
                st.last_side = side
                st.last_pos = footpoint
        return events

    def check_zones(self, track_id: int, footpoint: tuple[float, float], timestamp: float) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for zone in self.zones:
            zid = zone["id"]
            poly = zone["polygon"]
            inside = point_in_polygon(footpoint[0], footpoint[1], poly)
            # Same setdefault-alloc avoidance as check_tripwire.
            per_track_loiter = self._loiter_state.get(track_id)
            if per_track_loiter is None:
                per_track_loiter = self._loiter_state[track_id] = {}
            ls = per_track_loiter.get(zid)
            if ls is None:
                ls = per_track_loiter[zid] = LoiterState()
            if inside:
                ls.outside_streak = 0
                if ls.enter_ts is None:
                    ls.enter_ts = timestamp
                dwell = timestamp - ls.enter_ts
                if dwell >= self.loiter_seconds and not ls.dwell_triggered:
                    dedup = f"loiter:{zid}:{track_id}"
                    if self._should_emit(dedup, timestamp):
                        events.append({"type": "loitering", "zone_id": zid, "dwell": dwell})
                        ls.dwell_triggered = True
            else:
                # Hysteresis: one stray outside frame (edge jitter, YOLO wobble)
                # must not zero seconds of dwell. Reset only after 3
                # consecutive outside frames (~0.3s at 10fps).
                ls.outside_streak += 1
                if ls.outside_streak >= 3:
                    ls.enter_ts = None
                    ls.dwell_triggered = False
        return events

    def check_behavior(
        self,
        track_id: int,
        class_name: str,
        footpoint: tuple[float, float],
        timestamp: float,
    ) -> list[dict[str, Any]]:
        """Detect erratic perimeter pacing and unattended/stopped vehicles."""
        events: list[dict[str, Any]] = []
        bs = self._behavior_state.get(track_id)
        if bs is None:
            bs = self._behavior_state[track_id] = BehaviorState()

        if not bs.history or (timestamp - bs.history[-1][0]) >= 0.2:
            bs.history.append((timestamp, footpoint))
            while bs.history and (timestamp - bs.history[0][0]) > 15.0:
                bs.history.popleft()

        if class_name in _VEHICLE_CLASSES:
            moved = (
                bs.anchor_pos is None
                or math.hypot(footpoint[0] - bs.anchor_pos[0], footpoint[1] - bs.anchor_pos[1]) >= 0.025
            )
            if moved:
                bs.anchor_pos = footpoint
                bs.stationary_since = timestamp
                bs.stopped_triggered = False
            elif bs.stationary_since is not None:
                dwell = timestamp - bs.stationary_since
                stopped_thresh = max(15.0, self.loiter_seconds * 2.0)
                if (
                    dwell >= stopped_thresh
                    and not bs.stopped_triggered
                    and self._should_emit(f"stopped_veh:{track_id}", timestamp)
                ):
                    events.append({"type": "stopped_vehicle", "dwell": round(dwell, 1), "class_name": class_name})
                    bs.stopped_triggered = True
        elif len(bs.history) >= 6 and (bs.history[-1][0] - bs.history[0][0]) >= 3.0:
            path_len = 0.0
            reversals = 0
            sig_steps = 0
            prev_vec: tuple[float, float, float] | None = None
            pts = list(bs.history)
            anchor = pts[0][1]
            for idx in range(1, len(pts)):
                pt = pts[idx][1]
                dx = pt[0] - anchor[0]
                dy = pt[1] - anchor[1]
                step = math.hypot(dx, dy)
                if step < 0.022:
                    continue
                path_len += step
                sig_steps += 1
                if prev_vec is not None:
                    px, py, pstep = prev_vec
                    cos_sim = (dx * px + dy * py) / max(1e-9, step * pstep)
                    if cos_sim < -0.35:
                        reversals += 1
                prev_vec = (dx, dy, step)
                anchor = pt

            first_pt = pts[0][1]
            last_pt = pts[-1][1]
            net_disp = math.hypot(last_pt[0] - first_pt[0], last_pt[1] - first_pt[1])
            if (
                sig_steps >= 4
                and path_len >= 0.15
                and reversals >= 3
                and net_disp <= 0.18
                and self._should_emit(f"pacing:{track_id}", timestamp)
            ):
                events.append(
                    {
                        "type": "suspicious_pacing",
                        "reversals": reversals,
                        "path_length": round(path_len, 3),
                    }
                )
        return events

    def prune_track(self, track_id: int) -> None:
        """Evict state for a terminated track to prevent unbounded memory growth."""
        self._trip_state.pop(track_id, None)
        self._loiter_state.pop(track_id, None)
        self._behavior_state.pop(track_id, None)

    def _should_emit(self, dedup: str, now: float) -> bool:
        if self.cooldown_seconds <= 0:
            return True
        last = self._last_event_at.get(dedup)
        if last is not None and (now - last) < self.cooldown_seconds:
            return False
        self._last_event_at[dedup] = now
        if len(self._last_event_at) > 1000:
            cutoff = now - max(self.cooldown_seconds * 2, 60.0)
            self._last_event_at = {k: v for k, v in self._last_event_at.items() if v >= cutoff}
        return True

    def explain(self, event: dict[str, Any]) -> dict[str, Any]:
        etype = event.get("type")
        if etype == "loitering":
            threshold: object = self.loiter_seconds
        elif etype == "suspicious_pacing":
            threshold = "erratic reversals >= 3 with net displacement <= 0.18"
        elif etype == "stopped_vehicle":
            threshold = max(15.0, self.loiter_seconds * 2.0)
        else:
            threshold = "tripwire direction"
        return {
            "rule": etype,
            "observed": event,
            "threshold": threshold,
        }
