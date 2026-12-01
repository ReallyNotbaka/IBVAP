"""Regression tests for P0/P1 audit fixes."""

from __future__ import annotations

from pathlib import Path

import pytest

from ibvap.api.routes.events import get_events
from ibvap.core.model_manager import ModelDownloadManager
from ibvap.core.probe import _redact_error
from ibvap.core.ssrf import SSRFError, check_http_redirect
from ibvap.core.upload import validate_filename
from ibvap.events.outbox import clear_all, transactional_write
from ibvap.services.stream_worker import _connect_endpoint


def test_probe_error_redacts_embedded_credentials() -> None:
    err = RuntimeError("HTTP error opening rtsp://admin:supersecret@10.0.0.5:554/stream1")
    redacted = _redact_error(err)
    assert "supersecret" not in redacted
    assert "admin" not in redacted
    assert "rtsp://***@10.0.0.5:554/stream1" in redacted


def test_connect_endpoint_uses_pinned_ip_when_raw_overridden() -> None:
    cam = {
        "id": "cam-1",
        "endpoint": "http://cam.local:8080/video",
        "_raw_endpoint": "http://cam.local:8080/video",
        "_enc": {},
    }
    pinned = "http://10.0.0.42:8080/video"
    resolved = _connect_endpoint({**cam, "endpoint": pinned, "_raw_endpoint": pinned})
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
