"""Cross-Camera Target Handover and Intelligence Dossier engine.

Tracks and correlates targets (intruders, suspects, vehicles) moving across
multiple cameras into unified subject trajectories and investigative dossiers.
"""

from __future__ import annotations

import math
import threading
import time
import uuid
from typing import Any, cast

from pydantic import BaseModel, Field


class SightingRecord(BaseModel):
    camera_id: str
    camera_name: str
    timestamp: float
    track_id: int | None = None
    bbox_norm: list[float] | tuple[float, float, float, float]
    confidence: float
    identity: str | None = None
    plate: str | None = None
    is_intrusion: bool = False


def _empty_sightings() -> list[SightingRecord]:
    return []


class SubjectDossier(BaseModel):
    dossier_id: str
    subject_type: str = "person"
    label: str
    threat_level: str = "LOW"
    first_seen_ts: float
    last_seen_ts: float
    cameras_visited: list[str] = Field(default_factory=list)
    sightings: list[SightingRecord] = Field(default_factory=_empty_sightings)
    plate: str | None = None
    is_active: bool = True


class HandoverEngine:
    """Manages cross-camera target handover correlation and dossiers."""

    def __init__(self, max_dossiers: int = 100, handover_window_s: float = 60.0) -> None:
        self.max_dossiers = max_dossiers
        self.handover_window_s = handover_window_s
        self._lock = threading.Lock()
        self.dossiers: dict[str, SubjectDossier] = {}
        # Track-to-dossier lookup: (camera_id, track_id) -> dossier_id
        self._track_map: dict[tuple[str, int], str] = {}
        # Identity to dossier lookup: name -> dossier_id
        self._identity_map: dict[str, str] = {}
        # Plate to dossier lookup: plate -> dossier_id
        self._plate_map: dict[str, str] = {}
        self._last_obs_frame_at: dict[str, float] = {}

    def update_observations(
        self,
        cameras: list[dict[str, Any]] | dict[str, Any],
        observations_map: dict[str, dict[str, Any]],
    ) -> list[SubjectDossier]:
        with self._lock:
            now = time.time()
            cam_list = list(cameras.values()) if isinstance(cameras, dict) else cameras

            for cam in cam_list:
                if isinstance(cam, dict):
                    cam_dict = cast("dict[str, Any]", cam)
                    cam_id = str(cam_dict.get("id", ""))
                    cam_name = str(cam_dict.get("name", cam_id[:8]))
                else:
                    cam_id = str(cam)
                    cam_name = cam_id[:8]
                obs = observations_map.get(cam_id)
                if not obs:
                    continue
                frame_at = obs.get("frame_at")
                if frame_at is not None:
                    frame_at_f = float(frame_at)
                    if self._last_obs_frame_at.get(cam_id) == frame_at_f:
                        continue
                    self._last_obs_frame_at[cam_id] = frame_at_f

                tracks = obs.get("tracks", [])
                for track in tracks:
                    track_id = track.get("track_id")
                    bbox = track.get("bbox_norm")
                    if track_id is None or not bbox or len(bbox) < 4:
                        continue

                    class_name = track.get("class_name", "person")
                    identity_obj = track.get("identity")
                    identity_name = identity_obj.get("name") if identity_obj else None
                    track_plate = track.get("plate")
                    threat = "LOW"
                    is_intrusion = bool(track.get("intrusion"))

                    if is_intrusion:
                        threat = "CRITICAL"
                    elif identity_obj and identity_obj.get("threat_level"):
                        threat = str(identity_obj["threat_level"]).upper()

                    dossier_id = None

                    # 1. Match by identity if known
                    if identity_name and identity_name in self._identity_map:
                        candidate_id = self._identity_map[identity_name]
                        if candidate_id in self.dossiers:
                            dossier_id = candidate_id
                        else:
                            self._identity_map.pop(identity_name, None)

                    # 1.5. Match by license plate if known
                    if not dossier_id and track_plate and track_plate in self._plate_map:
                        candidate_id = self._plate_map[track_plate]
                        if candidate_id in self.dossiers:
                            dossier_id = candidate_id
                        else:
                            self._plate_map.pop(track_plate, None)

                    # 2. Match by camera & track ID
                    if not dossier_id and (cam_id, track_id) in self._track_map:
                        candidate_id = self._track_map[(cam_id, track_id)]
                        if candidate_id in self.dossiers:
                            dossier_id = candidate_id
                        else:
                            self._track_map.pop((cam_id, track_id), None)

                    # 3. Spatio-temporal association for unassigned tracks
                    if not dossier_id:
                        # Only associate into unverified dossiers of same class that recently exited
                        for d in self.dossiers.values():
                            # Never merge unverified tracks into biometric-locked or high/critical dossiers
                            if not d.label.startswith(f"{d.subject_type.upper()} #"):
                                continue
                            if d.threat_level in ("HIGH", "CRITICAL"):
                                continue

                            time_since_seen = now - d.last_seen_ts
                            # Cannot be simultaneously active on source camera (< 3.0s ago)
                            if time_since_seen < 3.0:
                                continue

                            if (
                                d.subject_type == class_name
                                and time_since_seen <= self.handover_window_s
                                and cam_name not in d.cameras_visited
                                and all(s.camera_id != cam_id for s in d.sightings)
                            ):
                                dossier_id = d.dossier_id
                                break

                    # 4. Create new dossier if still unassigned
                    if not dossier_id:
                        short_id = uuid.uuid4().hex[:6].upper()
                        dossier_id = f"DOS-{short_id}"
                        label = identity_name or f"{class_name.upper()} #{track_id}"
                        new_dossier = SubjectDossier(
                            dossier_id=dossier_id,
                            subject_type=class_name,
                            label=label,
                            threat_level=threat,
                            first_seen_ts=now,
                            last_seen_ts=now,
                            cameras_visited=[cam_name],
                            sightings=[],
                            plate=track_plate,
                            is_active=True,
                        )
                        self.dossiers[dossier_id] = new_dossier

                    # Update matched dossier
                    dossier = self.dossiers[dossier_id]
                    dossier.last_seen_ts = now
                    dossier.is_active = True
                    if cam_name not in dossier.cameras_visited:
                        dossier.cameras_visited.append(cam_name)
                    if identity_name and not dossier.label.startswith("DOS-"):
                        dossier.label = identity_name
                        self._identity_map[identity_name] = dossier_id
                    if track_plate:
                        dossier.plate = track_plate
                        self._plate_map[track_plate] = dossier_id

                    if is_intrusion or threat == "CRITICAL":
                        dossier.threat_level = "CRITICAL"
                    elif threat == "HIGH" and dossier.threat_level not in {"CRITICAL"}:
                        dossier.threat_level = "HIGH"

                    self._track_map[(cam_id, track_id)] = dossier_id

                    raw_conf = track.get("confidence", 0.0)
                    conf_val = float(raw_conf) if raw_conf is not None else 0.0
                    if not math.isfinite(conf_val):
                        conf_val = 0.0

                    sighting = SightingRecord(
                        camera_id=cam_id,
                        camera_name=cam_name,
                        timestamp=now,
                        track_id=track_id,
                        bbox_norm=bbox[:4],
                        confidence=conf_val,
                        identity=identity_name,
                        plate=track_plate,
                        is_intrusion=is_intrusion,
                    )
                    dossier.sightings.append(sighting)
                    del dossier.sightings[:-20]  # Keep last 20 sightings

                # Associate plates with vehicle dossiers
                for plate in obs.get("plates", []):
                    plate_text = plate.get("text")
                    if not plate_text:
                        continue
                    plate_track_id = plate.get("track_id")
                    matched_dossier_id = None
                    if plate_track_id is not None and (cam_id, plate_track_id) in self._track_map:
                        matched_dossier_id = self._track_map[(cam_id, plate_track_id)]
                    elif plate_text in self._plate_map:
                        matched_dossier_id = self._plate_map[plate_text]

                    if matched_dossier_id and matched_dossier_id in self.dossiers:
                        d = self.dossiers[matched_dossier_id]
                        d.plate = plate_text
                        self._plate_map[plate_text] = matched_dossier_id

            # Mark inactive dossiers (not seen for > 30s)
            for d in self.dossiers.values():
                if now - d.last_seen_ts > 30.0:
                    d.is_active = False

            # Prune old dossiers if exceeded max_dossiers
            if len(self.dossiers) > self.max_dossiers:
                sorted_dossiers = sorted(self.dossiers.items(), key=lambda item: item[1].last_seen_ts)
                to_remove = len(self.dossiers) - self.max_dossiers
                evicted_ids: set[str] = set()
                for k, _ in sorted_dossiers[:to_remove]:
                    del self.dossiers[k]
                    evicted_ids.add(k)

                if evicted_ids:
                    self._track_map = {k: v for k, v in self._track_map.items() if v not in evicted_ids}
                    self._identity_map = {k: v for k, v in self._identity_map.items() if v not in evicted_ids}
                    self._plate_map = {k: v for k, v in self._plate_map.items() if v not in evicted_ids}

            return list(self.dossiers.values())


# Global singleton handover engine
_GLOBAL_HANDOVER_ENGINE = HandoverEngine()


def get_handover_engine() -> HandoverEngine:
    return _GLOBAL_HANDOVER_ENGINE
