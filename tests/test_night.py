from __future__ import annotations

import numpy as np

from ibvap.core.night import NightDetector


def test_day_night_hysteresis() -> None:
    nd = NightDetector(night_threshold=40.0, day_threshold=70.0, temporal_seconds=0.0)
    bright = np.full((100, 100, 3), 200, dtype=np.uint8)
    dark = np.full((100, 100, 3), 10, dtype=np.uint8)
    assert nd.update(bright, timestamp=0.0).is_night is False
    # dark should switch to night
    assert nd.update(dark, timestamp=1.0).is_night is True
    # bright again should switch back
    assert nd.update(bright, timestamp=2.0).is_night is False


def test_motion_detection() -> None:
    nd = NightDetector(temporal_seconds=0.0)
    frame1 = np.zeros((100, 100, 3), dtype=np.uint8)
    nd.update(frame1, timestamp=0.0)
    frame2 = np.zeros((100, 100, 3), dtype=np.uint8)
    frame2[40:60, 40:60] = 255
    res = nd.update(frame2, timestamp=0.1)
    assert res.motion_area > 0
    assert res.confidence >= 0


def _night_mover_frames(w: int, h: int, contrast: int, n: int = 12, seed_lum: int = 12) -> list[np.ndarray]:
    base = np.full((180, 320, 3), seed_lum, dtype=np.uint8)
    frames: list[np.ndarray] = []
    for i in range(n):
        f = base.copy()
        x = 40 + 2 * i
        f[80 : 80 + h, x : x + w] = np.clip(base[80 : 80 + h, x : x + w].astype(int) + contrast, 0, 255)
        frames.append(f.astype(np.uint8))
    return frames


def test_night_dim_mover_detected() -> None:
    """Dark-clothed person (30x60, contrast 16) must alert at night, not vanish."""
    nd = NightDetector(temporal_seconds=0.0)
    base = np.full((180, 320, 3), 12, dtype=np.uint8)
    for _ in range(5):
        nd.update(base, timestamp=0.0)
    res = None
    for i, f in enumerate(_night_mover_frames(30, 60, 16)):
        res = nd.update(f, timestamp=0.5 * (i + 1))
    assert res is not None and res.confidence >= 0.7


def test_night_sensor_noise_stays_quiet() -> None:
    """Static sensor grain must never motion-alert (false-fire guard)."""
    rng = np.random.default_rng(0)
    nd = NightDetector(temporal_seconds=0.0)
    base = np.full((180, 320, 3), 12, dtype=np.uint8)
    for _ in range(5):
        nd.update(base, timestamp=0.0)
    res = None
    for i in range(12):
        noisy = np.clip(base.astype(int) + rng.normal(0, 3, base.shape), 0, 255).astype(np.uint8)
        res = nd.update(noisy, timestamp=0.5 * (i + 1))
    assert res is not None and res.confidence == 0.0


def test_night_illumination_step_stays_quiet() -> None:
    """Global exposure/IR step (no object) must not motion-alert."""
    nd = NightDetector(temporal_seconds=0.0)
    base = np.full((180, 320, 3), 12, dtype=np.uint8)
    for _ in range(5):
        nd.update(base, timestamp=0.0)
    step = np.full((180, 320, 3), 22, dtype=np.uint8)
    res = None
    for i in range(6):
        res = nd.update(step, timestamp=0.5 * (i + 1))
    assert res is not None and res.confidence == 0.0


def _textured_night_scene() -> np.ndarray:
    """Low-light textured perimeter scene (buildings, foliage, posts) at ~18 lux."""
    yy, xx = np.mgrid[0:180, 0:320].astype(np.float32)
    pattern = 18.0 + 14.0 * np.sin(xx / 7.0) * np.cos(yy / 6.0) + 6.0 * np.sin((xx + yy) / 4.0)
    gray = np.clip(pattern, 4, 52).astype(np.uint8)
    return np.repeat(gray[:, :, None], 3, axis=2)


def test_night_camera_shake_sets_camera_motion_and_suppresses_false_alert() -> None:
    """Wind/PTZ shake across the whole scene must report camera_motion and not intruder-alert."""
    import cv2

    nd = NightDetector(temporal_seconds=0.0)
    scene = _textured_night_scene()
    for i in range(5):
        nd.update(scene, timestamp=0.5 * i)

    res = None
    shifts = [(5.0, 2.0), (-5.0, -2.0), (6.0, -1.0), (-6.0, 1.0), (5.0, 3.0), (-5.0, -3.0)]
    for i, (dx, dy) in enumerate(shifts):
        mat = np.array([[1.0, 0.0, dx], [0.0, 1.0, dy]], dtype=np.float32)
        shaken = cv2.warpAffine(scene, mat, (320, 180), borderMode=cv2.BORDER_REFLECT)
        res = nd.update(shaken, timestamp=2.5 + 0.5 * (i + 1))
    assert res is not None
    assert res.is_night is True
    assert res.camera_motion >= 0.15
    assert res.confidence < 0.7
    assert "camera shake" in res.limitation


def test_night_textured_stationary_scene_detects_real_mover() -> None:
    """Stationary textured night scene with a real dark mover still triggers high confidence."""
    nd = NightDetector(temporal_seconds=0.0)
    scene = _textured_night_scene()
    for i in range(5):
        nd.update(scene, timestamp=0.5 * i)

    res = None
    for i in range(10):
        frame = scene.copy()
        x = 40 + 4 * i
        frame[80:140, x : x + 30] = np.clip(frame[80:140, x : x + 30].astype(int) + 18, 0, 255).astype(np.uint8)
        res = nd.update(frame, timestamp=2.5 + 0.5 * (i + 1))
    assert res is not None
    assert res.is_night is True
    assert res.camera_motion == 0.0
    assert res.confidence >= 0.7


def test_night_movement_helper_emits_and_debounces_alert() -> None:
    """Sustained night movement emits a debounced night_movement event with evidence."""
    from ibvap.core.night import NightResult
    from ibvap.events.outbox import clear_all, list_events
    from ibvap.services.stream_worker import maybe_emit_night_movement_event

    clear_all()
    try:
        frame = _textured_night_scene()
        quiet_day = NightResult(
            is_night=False,
            illumination_score=140.0,
            motion_area=0.05,
            motion_persistence=5,
            camera_motion=0.0,
            confidence=0.7,
            limitation="none",
        )
        ev0, ts0 = maybe_emit_night_movement_event("cam-night-1", 1, quiet_day, frame, now_ts=100.0, last_alert_ts=0.0)
        assert ev0 is None and ts0 == 0.0

        shake_night = NightResult(
            is_night=True,
            illumination_score=18.0,
            motion_area=0.0,
            motion_persistence=0,
            camera_motion=0.35,
            confidence=0.0,
            limitation="low visibility (<30 lux); camera shake",
        )
        ev_shake, _ = maybe_emit_night_movement_event(
            "cam-night-1", 1, shake_night, frame, now_ts=101.0, last_alert_ts=0.0
        )
        assert ev_shake is None

        mover_night = NightResult(
            is_night=True,
            illumination_score=18.0,
            motion_area=0.032,
            motion_persistence=4,
            camera_motion=0.0,
            confidence=0.7,
            limitation="low visibility (<30 lux)",
        )
        ev1, ts1 = maybe_emit_night_movement_event(
            "cam-night-1", 1, mover_night, frame, now_ts=105.0, last_alert_ts=0.0, cooldown_seconds=15.0
        )
        assert ev1 is not None
        assert ev1["event_type"] == "night_movement"
        assert ev1["camera_id"] == "cam-night-1"
        assert ev1["explanation"]["rule"] == "night_movement"
        assert ts1 == 105.0

        # Cooldown suppresses duplicate within 15s
        ev2, ts2 = maybe_emit_night_movement_event(
            "cam-night-1", 1, mover_night, frame, now_ts=110.0, last_alert_ts=ts1, cooldown_seconds=15.0
        )
        assert ev2 is None and ts2 == ts1

        # Emits again once cooldown expires
        ev3, ts3 = maybe_emit_night_movement_event(
            "cam-night-1", 1, mover_night, frame, now_ts=121.0, last_alert_ts=ts2, cooldown_seconds=15.0
        )
        assert ev3 is not None and ts3 == 121.0
        assert len([e for e in list_events() if e["event_type"] == "night_movement"]) == 2
    finally:
        clear_all()
