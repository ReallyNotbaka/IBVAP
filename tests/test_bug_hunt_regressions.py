"""Targeted regression tests for bugs resolved across backend and core vision."""

from __future__ import annotations

import asyncio
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient

from ibvap.core.detector import Detection
from ibvap.core.homography import HomographyProjector
from ibvap.core.jail import _clean_file_path  # pyright: ignore[reportPrivateUsage]
from ibvap.core.pipeline import MiniPipeline
from ibvap.core.rules import RuleEngine, Tripwire
from ibvap.core.ssrf import SSRFError, validate_endpoint
from ibvap.core.zone_engine import Zone


def test_transactional_write_persist_to_db_false_skips_db_task(monkeypatch: pytest.MonkeyPatch) -> None:
    from ibvap.events import outbox
    from ibvap.services import persistence

    calls: list[str] = []

    async def fake_save(entry: Any) -> None:
        calls.append(entry.id)

    monkeypatch.setattr(persistence, "save_outbox_event_to_db", fake_save)

    async def _run() -> None:
        loop = asyncio.get_running_loop()
        prev = outbox.get_main_event_loop()
        outbox.set_main_event_loop(loop)
        try:
            outbox.transactional_write(
                {"camera_id": "cam-reg", "event_type": "test_event"},
                persist_to_db=False,
            )
            await asyncio.sleep(0)
        finally:
            outbox.set_main_event_loop(prev)

    asyncio.run(_run())
    assert calls == []


def test_analyze_upload_rejects_unfinalized_upload(api_client: TestClient) -> None:
    from ibvap.api.routes import uploads as uploads_route

    res = api_client.post(
        "/api/v1/uploads",
        files={"file": ("clip.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")},
    )
    assert res.status_code == 200
    uid = res.json()["upload_id"]
    stored_path = uploads_route._UPLOADS[uid].get("path")  # pyright: ignore[reportPrivateUsage]
    try:
        analyze = api_client.post(f"/api/v1/uploads/{uid}/analyze")
        assert analyze.status_code == 409
        assert "finalized" in analyze.json()["detail"].lower()
    finally:
        if stored_path:
            Path(str(stored_path)).unlink(missing_ok=True)


def test_sites_validates_auth_before_uuid_and_rejects_bad_uuid(
    api_client: TestClient,
    shared_app: Any,
) -> None:
    unauth = TestClient(shared_app)
    r_unauth = unauth.post(
        "/api/v1/sites",
        json={"name": "Site X", "organization_id": "not-a-uuid"},
    )
    assert r_unauth.status_code == 401

    r_bad = api_client.post(
        "/api/v1/sites",
        json={"name": "Site X", "organization_id": "not-a-uuid"},
    )
    assert r_bad.status_code == 422


def test_homography_rejects_singular_and_mismatched_points() -> None:
    with pytest.raises(ValueError, match="singular"):
        HomographyProjector("cam-h", homography_matrix=np.zeros((3, 3), dtype=np.float64))

    with pytest.raises(ValueError, match="same length"):
        HomographyProjector.from_calibration_points(
            "cam-h",
            [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]],
            [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        )

    with pytest.raises(ValueError, match="finite"):
        HomographyProjector.from_calibration_points(
            "cam-h",
            [[0.0, float("nan")], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
            [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
        )


def test_ssrf_rejects_invalid_port_and_ipv4_mapped_loopback() -> None:
    with pytest.raises(SSRFError) as exc_mapped:
        validate_endpoint("http://[::ffff:127.0.0.1]/video")
    assert exc_mapped.value.code == "blocked_address"

    with pytest.raises(SSRFError) as exc_port:
        validate_endpoint("http://cam.local:99999/video")
    assert exc_port.value.code == "invalid_url"


def test_rules_preserves_non_zero_last_side_on_collinear_step_and_enforces_cooldown() -> None:
    tw = Tripwire(id="tw1", name="Fence", p1=(0.0, 0.5), p2=(1.0, 0.5), direction="both", hysteresis=0.0)
    eng = RuleEngine(tripwires=[tw], cooldown_seconds=5.0)

    assert eng.check_tripwire(1, (0.5, 0.4), 1.0) == []
    # Exact collinear step keeps previous non-zero side instead of zeroing state.
    assert eng.check_tripwire(1, (0.5, 0.5), 2.0) == []
    crossed = eng.check_tripwire(1, (0.5, 0.6), 3.0)
    assert len(crossed) == 1
    assert crossed[0]["type"] == "tripwire_cross"

    # Cooldown must measure true elapsed time across arbitrary timestamps.
    assert eng._should_emit("d1", 9.9) is True  # pyright: ignore[reportPrivateUsage]
    assert eng._should_emit("d1", 10.1) is False  # pyright: ignore[reportPrivateUsage]
    assert eng._should_emit("d1", 14.9) is True  # pyright: ignore[reportPrivateUsage]


def test_disabled_and_line_zones_skip_loitering_mirror() -> None:
    class _PersonStub:
        @property
        def model_id(self) -> str:
            return "stub"

        @property
        def input_size(self) -> int:
            return 640

        def detect(self, frame: np.ndarray, frame_id: int) -> list[Detection]:
            del frame, frame_id
            return [
                Detection(
                    class_id=0,
                    class_name="person",
                    confidence=0.92,
                    bbox_norm=(0.4, 0.3, 0.6, 0.7),
                    model_id="stub",
                    runtime="cpu",
                )
            ]

    pipe = MiniPipeline(camera_id="cam-z", detector=_PersonStub(), enable_face=False)
    frame = np.zeros((64, 64, 3), dtype=np.uint8)

    pipe.zone = Zone(
        id="z-off",
        name="Disabled Poly",
        polygon=[[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]],
        enabled=False,
        fence_type="polygon",
    )
    pipe.process_frame(frame)
    assert pipe.rule_engine.zones == []

    pipe.zone = Zone(
        id="z-line",
        name="Trip Line",
        polygon=[[0.1, 0.5], [0.9, 0.5]],
        enabled=True,
        fence_type="line",
    )
    pipe.process_frame(frame)
    assert pipe.rule_engine.zones == []


def test_clean_file_path_preserves_posix_and_windows_file_uris() -> None:
    assert _clean_file_path("file:///opt/ibvap/footage.mp4") == "/opt/ibvap/footage.mp4"
    assert _clean_file_path("file://localhost/var/clips/test.mp4") == "/var/clips/test.mp4"
    assert _clean_file_path("file:///C:/clips/test.mp4") == "C:/clips/test.mp4"


def test_probe_url_hashes_strided_frame_and_builds_preview(monkeypatch: pytest.MonkeyPatch) -> None:
    from ibvap.core import probe as probe_mod

    class _FakeFrame:
        pts = 1
        dts = 1
        width = 64
        height = 64
        format = SimpleNamespace(name="rgb24")
        key_frame = True

        def to_ndarray(self, format: str = "rgb24") -> np.ndarray:
            del format
            return np.full((64, 64, 3), 42, dtype=np.uint8)

    class _FakeContainer:
        streams = [
            SimpleNamespace(
                type="video",
                codec_context=SimpleNamespace(name="mjpeg", width=64, height=64, pix_fmt="yuvj420p"),
                time_base=Fraction(1, 30),
                average_rate=Fraction(30, 1),
                duration=None,
            )
        ]
        duration = None

        def demux(self, video: int = 0) -> list[Any]:
            del video
            return [SimpleNamespace(decode=lambda: [_FakeFrame()])]

        def close(self) -> None:
            pass

    def _fake_pin(url: str, policy: Any, timeout: float = 3.0) -> tuple[str, list[str]]:
        del policy, timeout
        return url, []

    def _fake_open(*args: Any, **kwargs: Any) -> _FakeContainer:
        del args, kwargs
        return _FakeContainer()

    monkeypatch.setattr(probe_mod, "pin_stream_url", _fake_pin)
    monkeypatch.setattr(probe_mod.av, "open", _fake_open)

    res, frames = probe_mod.probe_url("http://192.168.1.25:8080/video", max_frames=1)
    assert res.is_valid is True
    assert len(frames) == 1
    assert frames[0].sha256 != "nohash"
    assert frames[0].preview_b64 is not None
    assert frames[0].preview_b64.startswith("data:image/jpeg;base64,")


def test_watchlist_has_face_targets_tracks_entries_and_skips_sface_when_empty(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from ibvap.core.face import FaceDetection, FaceQuality
    from ibvap.core.watchlist import TargetType, ThreatLevel, WatchlistEntry, WatchlistStore

    store = WatchlistStore(storage_path=tmp_path / "wl.json")
    assert store.has_face_targets() is False

    plate_entry = WatchlistEntry(
        id="plate-1",
        name="Hot Plate",
        threat_level=ThreatLevel.HIGH,
        target_type=TargetType.PLATE,
        plate_number="KA01AB1234",
    )
    store.add_entry(plate_entry)
    assert store.has_face_targets() is False

    class _PersonDet:
        model_id = "stub"
        input_size = 640

        def detect(self, frame: np.ndarray, frame_id: int = 0) -> list[Detection]:
            del frame, frame_id
            return [
                Detection(
                    class_id=0,
                    class_name="person",
                    confidence=0.95,
                    bbox_norm=(0.2, 0.2, 0.5, 0.8),
                    model_id="stub",
                    runtime="cpu",
                )
            ]

    class _FaceDet:
        def detect(self, frame: np.ndarray) -> list[FaceDetection]:
            del frame
            return [
                FaceDetection(
                    bbox_norm=(0.28, 0.22, 0.42, 0.36),
                    confidence=0.95,
                    quality=FaceQuality(blur=80.0, pose_yaw=0.0, occlusion=0.0, illumination=120.0, passed=True),
                    landmarks=None,
                )
            ]

    class _SpyRecognizer:
        calls = 0

        def align_crop(self, frame: np.ndarray, face_row: Any) -> np.ndarray:
            del frame, face_row
            self.calls += 1
            return np.zeros((112, 112, 3), dtype=np.uint8)

        def extract_feature(self, crop: np.ndarray) -> np.ndarray:
            del crop
            self.calls += 1
            return np.ones((1, 128), dtype=np.float32)

    spy = _SpyRecognizer()
    monkeypatch.setattr("ibvap.core.pipeline.get_watchlist_store", lambda: store)

    pipe = MiniPipeline(
        camera_id="cam-skip-bio",
        detector=_PersonDet(),
        face_detector=_FaceDet(),
        face_recognizer=spy,
        enable_face=True,
        sample_stride=1,
        face_stride=1,
    )
    pipe.process_frame(np.zeros((120, 160, 3), dtype=np.uint8))
    assert spy.calls == 0

    rng = np.random.default_rng(7)
    face_entry = WatchlistEntry(
        id="face-1",
        name="Person A",
        threat_level=ThreatLevel.CRITICAL,
        target_type=TargetType.FACE,
        gallery=[rng.standard_normal(128).astype(np.float32)],
    )
    store.add_entry(face_entry)
    assert store.has_face_targets() is True

    pipe.process_frame(np.zeros((120, 160, 3), dtype=np.uint8))
    assert spy.calls > 0

    assert store.remove_entry("face-1") is True
    assert store.has_face_targets() is False


def test_face_detector_caches_input_size() -> None:
    from ibvap.core.face import FaceDetector

    detector = FaceDetector(model_path="models/nonexistent.onnx")
    calls: list[tuple[int, int]] = []

    class _MockYN:
        def setInputSize(self, size: tuple[int, int]) -> None:
            calls.append(size)

        def detect(self, frame: np.ndarray) -> tuple[int, np.ndarray]:
            del frame
            return 0, np.empty((0, 15), dtype=np.float32)

    detector._detector = _MockYN()  # type: ignore[assignment]
    f_480 = np.zeros((480, 640, 3), dtype=np.uint8)
    f_360 = np.zeros((360, 640, 3), dtype=np.uint8)

    detector.detect(f_480)
    detector.detect(f_480)
    detector.detect(f_360)
    detector.detect(f_360)

    assert calls == [(640, 480), (640, 360)]


def test_notify_stream_subscribers_skips_already_set_events() -> None:
    from ibvap.services import stream_worker as sw

    cam_id = "cam-sub-dedup"
    scheduled: list[Any] = []

    class _FakeLoop:
        def is_closed(self) -> bool:
            return False

        def call_soon_threadsafe(self, cb: Any) -> None:
            scheduled.append(cb)

    ev_set = asyncio.Event()
    ev_set.set()
    ev_unset = asyncio.Event()

    fake_loop: Any = _FakeLoop()
    with sw._STREAM_SUBSCRIBERS_LOCK:  # pyright: ignore[reportPrivateUsage]
        sw._STREAM_SUBSCRIBERS[cam_id] = {  # pyright: ignore[reportPrivateUsage]
            (fake_loop, ev_set),
            (fake_loop, ev_unset),
        }
    try:
        sw._notify_stream_subscribers(cam_id)  # pyright: ignore[reportPrivateUsage]
        assert len(scheduled) == 1
    finally:
        with sw._STREAM_SUBSCRIBERS_LOCK:  # pyright: ignore[reportPrivateUsage]
            sw._STREAM_SUBSCRIBERS.pop(cam_id, None)  # pyright: ignore[reportPrivateUsage]
