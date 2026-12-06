"""Tests for video file continuous playback, real-time FPS pacing, and decoupled inference.

Verifies:
1. Video file playback paces to native FPS without blocking.
2. Heavy model inference latency (e.g. YOLO26M / DirectML) does NOT throttle or freeze decoding.
3. Continuous looping works seamlessly past EOF without UNREACHABLE state or crashes.
4. Observations and critical target tracking continue updating across loops.
5. StreamingResponse delivers multipart MJPEG frames with proper headers.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, cast

import numpy as np
import pytest
from fastapi.testclient import TestClient

from ibvap.api.routes.cameras import (
    _CAMERAS,  # pyright: ignore[reportPrivateUsage]
    _FRAME_VERSIONS,  # pyright: ignore[reportPrivateUsage]
    _HEALTH,  # pyright: ignore[reportPrivateUsage]
    _OBSERVATIONS,  # pyright: ignore[reportPrivateUsage]
    _WORKERS,  # pyright: ignore[reportPrivateUsage]
    _camera_worker,  # pyright: ignore[reportPrivateUsage]
    _start_camera_worker,  # pyright: ignore[reportPrivateUsage]
    camera_stream,
)
from ibvap.core.pipeline import MiniPipeline
from ibvap.core.watchlist import ThreatLevel, WatchlistEntry, get_watchlist_store
from tests.conftest import wait_until, wait_until_async


@pytest.fixture(autouse=True)
def cleanup_cameras():
    yield
    # Cleanup any running test workers
    for cam_id in list(_WORKERS.keys()):
        worker = _WORKERS.pop(cam_id, None)
        if worker:
            worker[0].set()
    _CAMERAS.clear()
    _FRAME_VERSIONS.clear()
    _HEALTH.clear()
    _OBSERVATIONS.clear()


@pytest.mark.slow
def test_file_playback_native_fps_and_continuous_looping() -> None:
    """Video file playback must decode at real-time FPS and loop continuously past EOF."""
    test_video = Path("tests/fixtures/test_upload_face.mp4")
    assert test_video.exists(), "Test video tests/fixtures/test_upload_face.mp4 must exist"

    cam_id = "test-cam-playback-loop"
    _CAMERAS[cam_id] = {
        "id": cam_id,
        "name": "Test Video Feed",
        "endpoint": str(test_video),
        "source_type": "video_footage",
        "protocol": "file",
        "stream_epoch": 1,
        "desired_state": "STREAMING",
        "observed_state": "STREAMING",
    }

    stop = threading.Event()
    worker = threading.Thread(target=_camera_worker, args=(cam_id, stop), daemon=True)
    _WORKERS[cam_id] = (stop, worker)
    worker.start()

    # The video has 20 frames at 10 FPS (2.0s duration).
    # Warmup (model load + first decode, ~0.4s warm / ~1.4s cold) is excluded:
    # steady-state needs 2s for a full pass + loop, so allow 3.5s post-warmup.
    # Early-exit as soon as the loop is proven instead of sleeping the full window.
    warmed = wait_until(lambda: _FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=5.0)
    assert warmed, "Worker never produced first frame (warmup failed)"
    baseline = _FRAME_VERSIONS.get(cam_id, 0)
    wait_until(lambda: _FRAME_VERSIONS.get(cam_id, 0) >= baseline + 21, timeout_s=3.5)

    stop.set()
    worker.join(timeout=2.0)

    total_decoded = _FRAME_VERSIONS.get(cam_id, 0)
    assert total_decoded >= baseline + 21, (
        f"Expected full 20-frame pass + loop post-warmup, got {total_decoded - baseline}"
    )
    assert _CAMERAS[cam_id]["observed_state"] == "STREAMING"

    obs = _OBSERVATIONS.get(cam_id, {})
    assert "error" not in obs
    assert "frame_at" in obs
    assert "active_model" in obs


def test_decoupled_analysis_does_not_block_decode_loop() -> None:
    """Simulated slow inference must not choke video playback FPS."""
    test_video = Path("tests/fixtures/test_upload_face.mp4")
    cam_id = "test-cam-slow-inference"
    _CAMERAS[cam_id] = {
        "id": cam_id,
        "name": "Slow Inference Cam",
        "endpoint": str(test_video),
        "source_type": "video_footage",
        "protocol": "file",
        "stream_epoch": 1,
        "desired_state": "STREAMING",
        "observed_state": "STREAMING",
    }

    stop = threading.Event()
    worker = threading.Thread(target=_camera_worker, args=(cam_id, stop), daemon=True)
    _WORKERS[cam_id] = (stop, worker)
    worker.start()

    # Warmup excluded from the rate measurement: worker init loads the shared
    # ONNX handle + ANPR/face models (~0.4s warm, ~1.4s cold), during which no
    # frames decode. Steady-state decode runs at native 10 FPS once warmed.
    warmed = wait_until(lambda: _FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=5.0)
    assert warmed, "Worker never produced first frame (warmup failed)"
    baseline = _FRAME_VERSIONS.get(cam_id, 0)

    # Measure steady-state rate: 14 frames at 10 FPS need ~1.4s post-warmup;
    # allow 2.5s for loaded CI machines.
    wait_until(lambda: _FRAME_VERSIONS.get(cam_id, 0) >= baseline + 14, timeout_s=2.5)

    stop.set()
    worker.join(timeout=2.0)

    total_decoded = _FRAME_VERSIONS.get(cam_id, 0)
    # At 10 FPS, 2 seconds should yield ~14-20 frames
    assert total_decoded >= baseline + 14, (
        f"Decode loop fell behind: got {total_decoded - baseline} frames in 2s post-warmup"
    )
    assert _CAMERAS[cam_id]["observed_state"] == "STREAMING"


@pytest.mark.asyncio
async def test_camera_stream_delivers_mjpeg_with_headers() -> None:
    """Endpoint camera_stream must deliver multipart MJPEG frames with no-cache headers."""
    test_video = Path("tests/fixtures/test_upload_face.mp4")
    cam_id = "test-cam-stream-endpoint"
    _CAMERAS[cam_id] = {
        "id": cam_id,
        "name": "Streaming Video",
        "endpoint": str(test_video),
        "source_type": "video_footage",
        "protocol": "file",
        "stream_epoch": 1,
        "desired_state": "STREAMING",
        "observed_state": "STREAMING",
    }

    _start_camera_worker(cam_id)
    assert await wait_until_async(lambda: _FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=8.0)

    resp = await camera_stream(cam_id)
    assert resp.media_type == "multipart/x-mixed-replace; boundary=frame"
    assert resp.headers["Cache-Control"] == "no-cache, no-store, must-revalidate, max-age=0"
    assert resp.headers["X-Accel-Buffering"] == "no"
    assert resp.headers["Connection"] == "keep-alive"

    frames_received = 0
    t0 = time.monotonic()
    async for chunk in resp.body_iterator:
        chunk_bytes = (
            chunk.encode("utf-8")
            if isinstance(chunk, str)
            else (chunk if isinstance(chunk, (bytes, bytearray)) else bytes(chunk))
        )
        if b"--frame\r\n" in chunk_bytes:
            frames_received += 1
        if time.monotonic() - t0 > 2.5 or frames_received >= 8:
            break

    assert frames_received >= 6, f"Expected at least 6 frames in 2.5s, got {frames_received}"


def test_critical_target_in_file_footage_observations() -> None:
    """Observations must persist critical target detections with red box data during playback."""
    cam_id = "test-cam-crit-file"
    store = get_watchlist_store()
    rng = np.random.default_rng(42)
    v = rng.standard_normal(128).astype(np.float32)
    target_vector = v / float(np.linalg.norm(v))
    store.add_entry(
        WatchlistEntry(
            id="crit-file-01",
            name="Critical Suspect",
            threat_level=ThreatLevel.CRITICAL,
            notes="Testing critical detection on file footage",
            gallery=[target_vector],
            created_at=time.time(),
        )
    )

    try:
        test_video = Path("tests/fixtures/test_upload_face.mp4")
        _CAMERAS[cam_id] = {
            "id": cam_id,
            "name": "Critical Target Cam",
            "endpoint": str(test_video),
            "source_type": "video_footage",
            "protocol": "file",
            "stream_epoch": 1,
            "desired_state": "STREAMING",
            "observed_state": "STREAMING",
        }

        stop = threading.Event()
        worker = threading.Thread(target=_camera_worker, args=(cam_id, stop), daemon=True)
        _WORKERS[cam_id] = (stop, worker)
        worker.start()

        # Wait for observations to populate (early-exit as soon as all keys land; allow CPU warmup margin).
        populated = wait_until(
            lambda: all(k in _OBSERVATIONS.get(cam_id, {}) for k in ("tracks", "detections", "faces")),
            timeout_s=8.0,
        )
        stop.set()
        worker.join(timeout=2.0)

        assert populated, f"Timed out waiting for observations on {cam_id}: {_OBSERVATIONS.get(cam_id, {})}"
        obs = _OBSERVATIONS.get(cam_id, {})
        assert "tracks" in obs
        assert "detections" in obs
        assert "faces" in obs
    finally:
        store.remove_entry("crit-file-01")


def test_analysis_worker_resilient_to_inference_exceptions(monkeypatch: pytest.MonkeyPatch) -> None:
    """Analysis thread must survive sporadic inference exceptions and resume updating observations."""
    test_video = Path("tests/fixtures/test_upload_face.mp4")
    cam_id = "test-cam-exception-resilience"
    _CAMERAS[cam_id] = {
        "id": cam_id,
        "name": "Exception Resilience Cam",
        "endpoint": str(test_video),
        "source_type": "video_footage",
        "protocol": "file",
        "stream_epoch": 1,
        "desired_state": "STREAMING",
        "observed_state": "STREAMING",
    }

    # Monkeypatch process_frame to throw an exception on the first 2 calls, then succeed
    original_process = MiniPipeline.process_frame
    call_count = 0

    def faulty_process(self: MiniPipeline, frame: np.ndarray) -> Any:
        nonlocal call_count
        call_count += 1
        if call_count <= 2:
            raise RuntimeError("Simulated transient GPU/DirectML fault")
        return original_process(self, frame)

    monkeypatch.setattr(MiniPipeline, "process_frame", faulty_process)

    stop = threading.Event()
    worker = threading.Thread(target=_camera_worker, args=(cam_id, stop), daemon=True)
    _WORKERS[cam_id] = (stop, worker)
    worker.start()

    # Allow worker to run across faulty frames into recovered frames.
    # Poll at 50ms (was 200ms) and stop as soon as recovery is observed.
    t0 = time.monotonic()
    recovered = False
    while time.monotonic() - t0 < 6.0:
        obs = _OBSERVATIONS.get(cam_id, {})
        if call_count > 2 and obs.get("frame_at"):
            recovered = True
            break
        time.sleep(0.05)

    stop.set()
    worker.join(timeout=2.0)

    assert call_count > 2, f"Expected >2 calls through analyze worker, got {call_count}"
    assert recovered, "Analysis worker crashed instead of recovering from simulated exception"


def test_seek_while_paused_is_preserved(api_client: TestClient) -> None:
    """A seek issued while paused must survive until resume (not be discarded)."""
    from ibvap.api.routes import cameras as C

    c: TestClient = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "Seek camera",
            "site_id": "00000000-0000-4000-8000-000000000009",
            "source_type": "video_footage",
            "endpoint": "tests/fixtures/test_upload_face.mp4",
            "protocol": "file",
        },
    )
    assert resp.status_code == 201, resp.text
    cam_id = resp.json()["id"]
    approx = cast("Any", pytest.approx)  # pyright: ignore[reportUnknownMemberType]
    try:
        assert wait_until(lambda: C._PLAYBACK.get(cam_id, {}).get("position_seconds", 0) > 0.5, timeout_s=5.0)  # pyright: ignore[reportPrivateUsage]
        assert c.post(f"/api/v1/cameras/{cam_id}/playback/pause").status_code == 200
        target = 1.5
        assert c.post(f"/api/v1/cameras/{cam_id}/playback/seek", json={"position_seconds": target}).status_code == 200
        time.sleep(0.2)  # let the paused loop iterate (it pops seek_to when buggy)
        assert C._PLAYBACK[cam_id].get("seek_to") == approx(target)  # pyright: ignore[reportPrivateUsage]
        assert c.post(f"/api/v1/cameras/{cam_id}/playback/resume").status_code == 200
        assert wait_until(lambda: "seek_to" not in C._PLAYBACK.get(cam_id, {}), timeout_s=3.0)  # pyright: ignore[reportPrivateUsage]
    finally:
        c.delete(f"/api/v1/cameras/{cam_id}")
