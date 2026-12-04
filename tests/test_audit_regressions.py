"""Regression tests for P0/P1 audit fixes."""

from __future__ import annotations

from pathlib import Path

import pytest

from ibvap.api.routes.events import get_events
from ibvap.core.model_manager import ModelDownloadManager
from ibvap.core.probe import _redact_error  # pyright: ignore[reportPrivateUsage]
from ibvap.core.ssrf import SSRFError, check_http_redirect
from ibvap.core.upload import validate_filename
from ibvap.events.outbox import clear_all, transactional_write
from ibvap.services.stream_worker import _connect_endpoint  # pyright: ignore[reportPrivateUsage]


def test_probe_error_redacts_embedded_credentials() -> None:
    err = RuntimeError("HTTP error opening rtsp://admin:supersecret@10.0.0.5:554/stream1")
    redacted = _redact_error(err)
    assert "supersecret" not in redacted
    assert "admin" not in redacted
    assert "rtsp://***@10.0.0.5:554/stream1" in redacted


def test_connect_endpoint_uses_pinned_ip_when_raw_overridden() -> None:
    cam: dict[str, object] = {
        "id": "cam-1",
        "endpoint": "http://cam.local:8080/video",
        "_raw_endpoint": "http://cam.local:8080/video",
        "_enc": {},
    }
    pinned = "http://10.0.0.42:8080/video"
    resolved = _connect_endpoint({**cam, "endpoint": pinned, "_raw_endpoint": pinned})  # pyright: ignore[reportArgumentType]
    assert resolved == pinned


def test_upload_validate_filename_blocks_backslash_and_null() -> None:
    with pytest.raises(ValueError):
        validate_filename(r"..\..\evil.mp4")
    with pytest.raises(ValueError):
        validate_filename("clip\x00.mp4")


def test_ssrf_redirect_depth_fails_closed() -> None:
    with pytest.raises(SSRFError) as exc_info:
        check_http_redirect("http://example.com/video", _depth=3)
    assert exc_info.value.code == "blocked_redirect"


def test_model_save_rejects_traversal_name(tmp_path: Path) -> None:
    mgr = ModelDownloadManager(models_dir=tmp_path)
    with pytest.raises(ValueError):
        mgr.save_model_file("../escape", b"x" * 200)


async def test_events_exclude_types_filters_before_limit() -> None:
    clear_all()
    try:
        transactional_write(
            {"camera_id": "c1", "event_type": "zone_intrusion", "created_at": 100.0},
            dedup_key="test:intrusion:1",
            persist_to_db=False,
        )
        for i in range(10):
            transactional_write(
                {"camera_id": "c1", "event_type": "target_entered", "created_at": 200.0 + i},
                dedup_key=f"test:entered:{i}",
                persist_to_db=False,
            )
        res = await get_events(
            limit=5,
            offset=0,
            tab=None,
            camera_id=None,
            event_type=None,
            exclude_types="target_entered,target_exited,target_lost",
        )
        assert res["total"] == 1
        assert [ev["event_type"] for ev in res["items"]] == ["zone_intrusion"]
    finally:
        clear_all()


def test_match_vehicle_track_ignores_person_tracks() -> None:
    from types import SimpleNamespace

    from ibvap.core.ocr_worker import _match_vehicle_track  # pyright: ignore[reportPrivateUsage]

    person_track = SimpleNamespace(track_id=1, class_name="person", bbox_norm=(0.1, 0.1, 0.5, 0.5))
    car_track = SimpleNamespace(track_id=2, class_name="car", bbox_norm=(0.12, 0.12, 0.48, 0.48))
    matched = _match_vehicle_track((0.1, 0.1, 0.5, 0.5), [person_track, car_track])
    assert matched == 2


def test_sitrep_matches_plate_by_track_id_and_counts_failed_offline() -> None:
    from ibvap.core.sitrep import generate_military_sitrep

    cams = [
        {"id": "c1", "name": "Gate 1", "observed_state": "STREAMING"},
        {"id": "c2", "name": "Gate 2", "observed_state": "RECONNECTING"},
    ]
    obs = {
        "c1": {
            "tracks": [
                {"track_id": 10, "class_name": "car", "confidence": 0.9, "bbox_norm": [0.1, 0.1, 0.3, 0.3]},
                {"track_id": 20, "class_name": "truck", "confidence": 0.9, "bbox_norm": [0.5, 0.1, 0.8, 0.4]},
            ],
            "plates": [{"track_id": 20, "text": "WB02AB1234", "confidence": 0.95}],
        }
    }
    sitrep = generate_military_sitrep(cams, obs)
    assert "1 ONLINE / 1 OFFLINE" in sitrep.sections[0].content[0]
    assert "WB02AB1234" in sitrep.formatted_text


def test_tracker_identity_eviction_clears_match_history() -> None:
    from ibvap.core.tracker import CentroidTracker, Track

    tracker = CentroidTracker()
    t1 = Track(
        track_id=1,
        class_name="person",
        class_id=0,
        bbox_norm=(0.1, 0.1, 0.3, 0.5),
        confidence=0.9,
        hits=5,
        identity={"entry_id": "s1", "name": "Suspect", "score": 0.9, "threat_level": "CRITICAL"},
        identity_locked=True,
        match_history=[{"entry_id": "s1", "tier": "RED"}],
        last_bio_frame=10,
    )
    t2 = Track(
        track_id=2,
        class_name="person",
        class_id=0,
        bbox_norm=(0.6, 0.1, 0.8, 0.5),
        confidence=0.9,
        hits=2,
        identity={"entry_id": "s1", "name": "Suspect", "score": 0.7, "threat_level": "HIGH"},
        identity_locked=False,
        match_history=[{"entry_id": "s1", "tier": "RED"}],
        last_bio_frame=12,
    )
    tracker.tracks = {1: t1, 2: t2}
    tracker.update(
        [
            {"bbox_norm": (0.1, 0.1, 0.3, 0.5), "class_name": "person", "class_id": 0, "confidence": 0.9},
            {"bbox_norm": (0.6, 0.1, 0.8, 0.5), "class_name": "person", "class_id": 0, "confidence": 0.9},
        ],
        timestamp=1.0,
    )
    assert t1.identity is not None
    assert t2.identity is None
    assert t2.match_history == []
    assert t2.last_bio_frame == -999
