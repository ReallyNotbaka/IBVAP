"""Stream worker orchestration and lifecycle management for IBVAP cameras.

Manages background capture threads, MJPEG streaming subscribers, frame versioning,
decoupled AI pipeline execution, native file playback pacing, and camera health metrics.
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import ipaddress
import sys
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from concurrent.futures import wait as wait_futures
from pathlib import Path
from typing import Any, cast
from urllib.parse import urlparse, urlunparse

import av
import cv2
import numpy as np
import structlog

from ibvap.config import Settings
from ibvap.core.anpr import ANPRPipeline, get_sightings_store
from ibvap.core.camera_state import CameraState, CameraStateMachine
from ibvap.core.credentials import build_authenticated_url, decrypt_secret
from ibvap.core.dispatcher import get_settings
from ibvap.core.jail import (
    clean_file_path,
    file_jail_roots,
)
from ibvap.core.model_manager import get_shared_detector_handle
from ibvap.core.night import NightDetector, NightResult
from ibvap.core.ocr_worker import (
    ANPR_DISPLAY_CONFIDENCE,
    match_vehicle_track,
    select_plate_detections,
)
from ibvap.core.pipeline import MiniPipeline, attach_frame_evidence
from ibvap.core.probe import normalize_mjpeg_url
from ibvap.core.ssrf import (
    SSRFError,
    SSRFPolicy,
    pin_stream_url,
)
from ibvap.core.stream_diagnostics import (
    LocalTlsTunnel,
    is_auth_failure_error,
    is_tls_or_schannel_failure,
    iter_http_mjpeg_jpegs,
)
from ibvap.core.watchlist import get_watchlist_store
from ibvap.core.zone_engine import DEFAULT_ZONE, Zone

_AV: Any = av
_AV_ERROR: Any = getattr(_AV, "error", None)
_AV_EOF_ERROR: type[BaseException] = getattr(_AV_ERROR, "EOFError", EOFError)
_AV_INVALID_DATA_ERROR: type[BaseException] = getattr(_AV_ERROR, "InvalidDataError", ValueError)
_AV_CORRUPT_DATA_ERROR: type[BaseException] = getattr(_AV_ERROR, "CorruptDataError", ValueError)
_AV_FFMPEG_ERROR: type[BaseException] = getattr(_AV_ERROR, "FFmpegError", OSError)

if sys.platform == "win32":
    with contextlib.suppress(Exception):
        import ctypes

        ctypes.windll.winmm.timeBeginPeriod(1)

logger = structlog.get_logger(__name__)

# Hoisted MJPEG framing constants (avoid per-frame allocations of literals).
_MJPEG_BOUNDARY = b"--frame\r\n"
_MJPEG_CT = b"Content-Type: image/jpeg\r\nContent-Length: "
_MJPEG_SEP = b"\r\n\r\n"
_MJPEG_END = b"\r\n"

# In-memory store for Phase 2 demo (PG persistence via migrations; runtime wired in Phase 3)
_CAMERAS: dict[str, dict[str, Any]] = {}
_STATE_MACHINES: dict[str, CameraStateMachine] = {}
_HEALTH: dict[str, list[dict[str, Any]]] = {}
_WORKERS: dict[str, tuple[threading.Event, threading.Thread]] = {}
_WORKERS_LOCK = threading.Lock()
_STOPPING_WORKERS: dict[str, list[threading.Thread]] = {}
_WORKER_CONTROL_LOCKS: dict[str, threading.RLock] = {}
_FRAMES: dict[str, bytes] = {}
_FRAME_VERSIONS: dict[str, int] = {}
_FRAME_CONDITIONS: dict[str, threading.Condition] = {}
_STREAM_CLIENT_COUNT: dict[str, int] = {}
_STREAM_SUBSCRIBERS: dict[str, set[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = {}
_STREAM_SUBSCRIBERS_LOCK = threading.Lock()

_OBSERVATIONS: dict[str, dict[str, Any]] = {}
_LAST_FRAME_TS: dict[str, float] = {}
_ACTIVE_PIPELINES: dict[str, MiniPipeline] = {}
_PLAYBACK: dict[str, dict[str, Any]] = {}
_PLAYBACK_LOCK = threading.Lock()


class CameraStreamContext:
    """Unified per-camera operational context encapsulating pipeline, frames, and health."""

    def __init__(
        self,
        camera_id: str,
        camera_data: dict[str, Any],
        state_machine: CameraStateMachine,
        pipeline: MiniPipeline | None = None,
        latest_frame: bytes | None = None,
        frame_version: int = 0,
        condition: threading.Condition | None = None,
        observations: dict[str, Any] | None = None,
        health: list[dict[str, Any]] | None = None,
    ) -> None:
        self.camera_id = camera_id
        self.camera_data = camera_data
        self.state_machine = state_machine
        self.pipeline = pipeline
        self.latest_frame = latest_frame
        self.frame_version = frame_version
        self.condition = condition or threading.Condition()
        self.observations = observations or {}
        self.health = health or []


def get_stream_context(camera_id: str) -> CameraStreamContext | None:
    """Retrieve encapsulated operational context for a given camera."""
    cam = _CAMERAS.get(camera_id)
    if not cam:
        return None
    sm = _STATE_MACHINES.get(camera_id) or CameraStateMachine(camera_id=camera_id)
    return CameraStreamContext(
        camera_id=camera_id,
        camera_data=cam,
        state_machine=sm,
        pipeline=_ACTIVE_PIPELINES.get(camera_id),
        latest_frame=_FRAMES.get(camera_id),
        frame_version=_FRAME_VERSIONS.get(camera_id, 0),
        condition=_FRAME_CONDITIONS.setdefault(camera_id, threading.Condition()),
        observations=_OBSERVATIONS.get(camera_id, {}),
        health=_HEALTH.get(camera_id, []),
    )


def maybe_emit_night_movement_event(
    camera_id: str,
    stream_epoch: int,
    night: NightResult,
    frame: np.ndarray | None,
    now_ts: float,
    last_alert_ts: float,
    cooldown_seconds: float = 15.0,
    model_id: str = "night_detector",
) -> tuple[dict[str, Any] | None, float]:
    """Emit a debounced night_movement alert + evidence on sustained stationary night motion."""
    if not night.is_night or night.confidence < 0.7 or night.camera_motion >= 0.15:
        return None, last_alert_ts
    if last_alert_ts > 0.0 and (now_ts - last_alert_ts) < cooldown_seconds:
        return None, last_alert_ts

    from ibvap.events.outbox import transactional_write

    pct_area = round(night.motion_area * 100.0, 2)
    event: dict[str, Any] = {
        "camera_id": camera_id,
        "stream_epoch": stream_epoch,
        "event_type": "night_movement",
        "track_id": None,
        "confidence": float(night.confidence),
        "model_id": model_id,
        "explanation": {
            "rule": "night_movement",
            "observed": (
                f"sustained low-light movement ({pct_area}% frame area, "
                f"persistence {night.motion_persistence}, {night.illumination_score} lux)"
            ),
            "threshold": "night confidence >= 0.70 (persistence >= 3, camera_motion < 0.15)",
            "illumination_score": night.illumination_score,
            "motion_area": night.motion_area,
            "motion_persistence": night.motion_persistence,
            "camera_motion": night.camera_motion,
            "limitation": night.limitation,
        },
    }
    attach_frame_evidence(event, frame)
    bucket = int(now_ts // max(1.0, cooldown_seconds))
    dedup = f"{camera_id}:night_movement:{stream_epoch}:{bucket}"
    transactional_write(event, dedup_key=dedup)
    return event, now_ts


def _policy_from_request(allowlist: list[str] | None) -> SSRFPolicy:
    # Trust boundary: an explicitly passed allowlist REPLACES the global
    # settings (server-trusted per-site isolation; see
    # test_policy_allowlist_override_isolates_sites). API routes must NEVER pass
    # caller-supplied CIDRs here — they pass None so only
    # Settings().media.site_cidr_allowlist can permit private ranges (see
    # test_private_endpoint_blocked_despite_request_allowlist). None means
    # global; an explicitly passed list that parses to empty stays empty
    # (deny private, fail-closed).
    configured = allowlist if allowlist is not None else Settings().media.site_cidr_allowlist
    nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for cidr in configured or []:
        try:
            nets.append(ipaddress.ip_network(cidr, strict=False))
        except ValueError:
            continue
    return SSRFPolicy(
        allowed_schemes=frozenset({"rtsp", "rtsps", "http", "https"}),
        allowed_hosts=None,
        allowed_ports=frozenset(get_settings().allowed_stream_ports),
        site_cidr_allowlist=tuple(nets),
    )


def _resync_epoch_if_bumped(
    cam_epoch: int,
    pipeline: MiniPipeline,
    *,
    track_plates: dict[Any, Any],
    ocr_last_submitted: dict[Any, Any],
    pending_ocr: list[Any],
    plate_cache: dict[str, Any],
) -> bool:
    """Resync pipeline + worker OCR state to a bumped stream epoch.

    Returns True when a bump was handled. On bump: ``pipeline.reset_epoch``
    clears alert/track latches, worker-side plate/throttle caches are purged,
    and in-flight old-epoch OCR futures are cancelled (callers must tolerate
    ``CancelledError`` at ``Future.result()``) so a dead vehicle's votes can
    never decide a new vehicle's plate.
    """
    if cam_epoch == pipeline.stream_epoch:
        return False
    pipeline.reset_epoch(cam_epoch)
    track_plates.clear()
    ocr_last_submitted.clear()
    for future in pending_ocr:
        with contextlib.suppress(Exception):
            future.cancel()
    pending_ocr.clear()
    plate_cache["detections"] = []
    plate_cache["plates"] = []
    plate_cache["at_mono"] = 0.0
    return True


def _jpeg_width(data: bytes | bytearray) -> int:
    """Read pixel width from JPEG SOF0/SOF2 header in microseconds (0 if unknown)."""
    mv = memoryview(data)
    n = len(mv)
    if n < 12 or mv[0] != 0xFF or mv[1] != 0xD8:
        return 0
    i = 2
    while i + 8 < n:
        if mv[i] != 0xFF:
            i += 1
            continue
        while i < n and mv[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = mv[i]
        i += 1
        if marker in (0xD9, 0xDA):
            break
        if marker == 0x00 or (0xD0 <= marker <= 0xD7) or marker == 0x01:
            continue
        if marker in (0xC0, 0xC1, 0xC2):
            if i + 7 < n:
                return (mv[i + 5] << 8) | mv[i + 6]
            break
        if i + 1 >= n:
            break
        seg_len = (mv[i] << 8) | mv[i + 1]
        if seg_len < 2:
            break
        i += seg_len
    return 0


def _drain_ocr_futures(
    pending_ocr: list[Any],
    timeout: float = 5.0,
    now: float | None = None,
) -> tuple[list[Any], int]:
    """Non-blocking drain of pending OCR futures (hot path must not stall).

    Per iteration: done futures resolve in submission order (CancelledError /
    other -> dropped); not-done futures older than ``timeout`` (by per-future
    submit stamp) are cancelled, counted, and dropped; young-pending futures
    are RETAINED for a later iteration. Never blocks: no ``wait()``. Retaining
    young-pending means the list is not always emptied — the len<3 submit cap
    still bounds it, and wedged entries cannot clog it past ``timeout``.
    ``now`` is injectable for tests. Returns (results, timeouts).
    """
    results: list[Any] = []
    timeouts = 0
    if not pending_ocr:
        return results, timeouts
    now_mono = time.monotonic() if now is None else now
    keep: list[Any] = []
    for future in list(pending_ocr):
        if future.done():
            try:
                results.append(future.result())
            except Exception:
                continue
        else:
            submitted = getattr(future, "_ocr_submitted_mono", None)
            if submitted is None:
                # Defensive: stamp on first sight so the future ages normally.
                # Production always stamps at submit; only hand-built test
                # futures arrive unstamped (previously these never reaped).
                with contextlib.suppress(Exception):
                    future._ocr_submitted_mono = now_mono  # type: ignore[attr-defined]
                submitted = now_mono
            age = now_mono - submitted
            item_timeout = float(getattr(future, "_ocr_timeout_s", timeout))
            if age >= item_timeout:
                with contextlib.suppress(Exception):
                    future.cancel()
                timeouts += 1
            else:
                keep.append(future)
    pending_ocr[:] = keep
    return results, timeouts


def _notify_stream_subscribers(camera_id: str) -> None:
    with _STREAM_SUBSCRIBERS_LOCK:
        subs = list(_STREAM_SUBSCRIBERS.get(camera_id, set()))
    if not subs:
        return
    dead: list[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = []
    for loop, event in subs:
        if loop.is_closed():
            dead.append((loop, event))
            continue
        try:
            if not event.is_set():
                loop.call_soon_threadsafe(event.set)
        except RuntimeError:
            dead.append((loop, event))
    if dead:
        with _STREAM_SUBSCRIBERS_LOCK:
            active_set = _STREAM_SUBSCRIBERS.get(camera_id)
            if active_set is not None:
                for item in dead:
                    active_set.discard(item)
                _STREAM_CLIENT_COUNT[camera_id] = len(active_set)
                if not active_set:
                    _STREAM_SUBSCRIBERS.pop(camera_id, None)


def _decrypt_camera_auth(cam: dict[str, Any]) -> tuple[str | None, str | None] | None:
    enc: dict[str, Any] = cam.get("_enc") or {}
    if not enc.get("username") and not enc.get("password"):
        return None
    try:
        user = decrypt_secret(enc["username"]) if enc.get("username") else None
        raw_pw = enc.get("password")
        assert raw_pw is None or isinstance(raw_pw, str)
        pw = decrypt_secret(raw_pw) if raw_pw else None
    except Exception as e:
        logger.warning("camera_credential_unavailable", camera_id=cam.get("id"), error=str(e)[:120])
        return None
    return (user, pw)


def _connect_endpoint(cam: dict[str, Any]) -> str:
    endpoint = str(cam.get("_raw_endpoint") or cam["endpoint"])
    creds = _decrypt_camera_auth(cam)
    if creds is None:
        return endpoint
    return build_authenticated_url(endpoint, creds[0], creds[1])


def _camera_worker(camera_id: str, stop: threading.Event) -> None:
    cam = _CAMERAS.get(camera_id)
    if cam is None:
        return
    endpoint = str(cam["endpoint"])
    is_file_source = False
    try:
        if cam.get("source_type") == "video_footage" or cam.get("protocol") == "file":
            is_file_source = True
        else:
            p = Path(endpoint.replace("file://", "", 1)) if endpoint.startswith("file://") else Path(endpoint)
            if p.exists() and p.suffix.lower() in {".mp4", ".avi", ".mkv", ".mov", ".webm"}:
                is_file_source = True
    except Exception:
        is_file_source = False

    detector_handle = get_shared_detector_handle()
    pipeline = MiniPipeline(
        camera_id=camera_id,
        stream_epoch=cam["stream_epoch"],
        detector_handle=detector_handle,
        enable_face=True,
        face_stride=2,
        sample_stride=1,
        max_face_size=640,
        skip_face_without_person=True,
    )
    saved_fence: Any = cam.get("fence")
    saved_fence_dict = cast("dict[str, Any]", saved_fence) if isinstance(saved_fence, dict) else None
    raw_polygon: Any = saved_fence_dict.get("polygon") if saved_fence_dict is not None else None
    if saved_fence_dict is not None and isinstance(raw_polygon, list) and raw_polygon:
        polygon_list = cast("list[list[float]]", raw_polygon)
        f_type = str(saved_fence_dict.get("fence_type", "line" if len(polygon_list) == 2 else "polygon"))
        pipeline.zone = Zone(
            id=f"zone-{camera_id[:8]}",
            name=str(saved_fence_dict.get("name", "User line fence" if f_type == "line" else "User fence")),
            polygon=polygon_list,
            enabled=bool(saved_fence_dict.get("enabled", True)),
            fence_type=f_type,
        )
    else:
        pipeline.zone = Zone(
            id=DEFAULT_ZONE.id,
            name=DEFAULT_ZONE.name,
            polygon=DEFAULT_ZONE.polygon,
            enabled=False,
            fence_type=DEFAULT_ZONE.fence_type,
        )
    _ACTIVE_PIPELINES[camera_id] = pipeline

    anpr = ANPRPipeline()
    night_detector = NightDetector(temporal_seconds=3.0)
    condition = _FRAME_CONDITIONS.setdefault(camera_id, threading.Condition())
    frame_number = 0

    analysis_frame: bytes | np.ndarray | None = None
    analysis_lock = threading.Lock()
    analysis_ready = threading.Event()
    analysis_reset = threading.Event()
    analysis_fps_counter = 0
    last_analysis_fps = 0.0
    last_analysis_fps_calc = time.perf_counter()
    last_inference_ms = 0.0
    anpr_frame_number = 0
    # Worker-side OCR caches, epoch-scoped (see _resync_epoch_if_bumped).
    plate_cache: dict[str, Any] = {"detections": [], "plates": [], "at_mono": 0.0}
    ocr_last_submitted: dict[int | tuple[int, float, float], float] = {}
    # Health-only counters, written by analyze() and read by capture-thread
    # health samples without a lock: plain-int ops are GIL-atomic, so reads
    # are at most stale-by-one — acceptable for telemetry, never for logic.
    ocr_timeouts = 0
    # Single-slot analysis handoff drops: frames overwritten before analyze()
    # consumed them. Exposed as queue_drops in health samples (TileHealth).
    analysis_overwrites = 0
    ocr_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix=f"anpr-{camera_id[:8]}")
    preview_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix=f"jpeg-{camera_id[:8]}")
    preview_future: Future[None] | None = None
    pending_ocr: list[Future[tuple[list[dict[str, Any]], dict[str, Any] | None]]] = []
    track_plates: dict[int, str] = {}
    last_health_push = 0.0

    def _shutdown_worker_threads() -> None:
        analysis_ready.set()
        if analysis_thread.is_alive():
            analysis_thread.join(timeout=2.5)
        if preview_future is not None and not preview_future.done():
            with contextlib.suppress(Exception):
                wait_futures([preview_future], timeout=1.5)
        if pending_ocr:
            with contextlib.suppress(Exception):
                wait_futures(list(pending_ocr), timeout=1.5)
        ocr_executor.shutdown(wait=False, cancel_futures=True)
        preview_executor.shutdown(wait=False, cancel_futures=True)
        _release_pipeline(camera_id, pipeline)

    def _encode_and_publish(img: np.ndarray, quality: int) -> None:
        if stop.is_set() or camera_id not in _CAMERAS:
            return
        ih, iw = img.shape[:2]
        preview = cv2.resize(img, (1280, int(ih * 1280 / iw)), interpolation=cv2.INTER_LINEAR) if iw > 1280 else img
        ok, encoded = cv2.imencode(".jpg", preview, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
        if ok and not stop.is_set() and camera_id in _CAMERAS:
            frame_bytes = encoded.tobytes()
            with condition:
                _FRAMES[camera_id] = frame_bytes
                _FRAME_VERSIONS[camera_id] = _FRAME_VERSIONS.get(camera_id, 0) + 1
                condition.notify_all()
            _notify_stream_subscribers(camera_id)

    def _schedule_preview(img: np.ndarray, quality: int) -> None:
        nonlocal preview_future
        if camera_id not in _FRAMES:
            _encode_and_publish(img, quality)
            return
        if _STREAM_CLIENT_COUNT.get(camera_id, 0) > 0:
            if preview_future is None or preview_future.done():
                preview_future = preview_executor.submit(_encode_and_publish, img, quality)
            return
        with condition:
            _FRAME_VERSIONS[camera_id] = _FRAME_VERSIONS.get(camera_id, 0) + 1
            condition.notify_all()
        _notify_stream_subscribers(camera_id)

    def _record_health_sample(sample: dict[str, Any], now_mono: float) -> None:
        nonlocal last_health_push
        if (now_mono - last_health_push) < 0.20 and camera_id in _HEALTH:
            return
        last_health_push = now_mono
        if not stop.is_set() and camera_id in _CAMERAS:
            samples = _HEALTH.setdefault(camera_id, [])
            samples.append(sample)
            del samples[:-10]

    def recognize_vehicle(
        crop: np.ndarray,
        vehicle_plate_detections: list[dict[str, Any]],
        vehicle_id: int,
        x1: float,
        y1: float,
        x2: float,
        y2: float,
        vehicle_class: str,
        plate_boxes: list[tuple[float, float, float, float]] | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
        try:
            plate = anpr.process_vehicle_crop(
                crop,
                vehicle_id=vehicle_id,
                stream_epoch=cam["stream_epoch"],
                plate_boxes=plate_boxes,
            )
        except Exception:
            return [], None
        if not plate:
            return [], None
        confidence = max(0.0, min(1.0, plate.candidates[0].confidence if plate.candidates else 0.0))
        display_text = plate.consensus or (plate.plate_text if confidence >= ANPR_DISPLAY_CONFIDENCE else None)
        if not display_text or confidence < ANPR_DISPLAY_CONFIDENCE:
            return [], None
        if not vehicle_plate_detections and plate.candidates:
            bx1, by1, bx2, by2 = plate.candidates[0].bbox_norm
            vehicle_plate_detections.append(
                {
                    "bbox_norm": (
                        x1 + bx1 * (x2 - x1),
                        y1 + by1 * (y2 - y1),
                        x1 + bx2 * (x2 - x1),
                        y1 + by2 * (y2 - y1),
                    ),
                    "confidence": confidence,
                    "vehicle_class": vehicle_class,
                    "track_id": vehicle_id,
                    "text": display_text,
                }
            )
        for item in vehicle_plate_detections:
            item["text"] = display_text
            item["confidence"] = confidence
        return vehicle_plate_detections, {"text": display_text, "confidence": confidence, "track_id": vehicle_id}

    last_night_result = None
    last_night_time = 0.0
    last_night_alert_ts = 0.0
    night_thumb_buf = np.empty((180, 320, 3), dtype=np.uint8)

    def analyze() -> None:
        nonlocal analysis_frame, analysis_fps_counter, last_analysis_fps, last_analysis_fps_calc
        nonlocal last_inference_ms, last_night_result, last_night_time, last_night_alert_ts, anpr_frame_number
        nonlocal ocr_timeouts
        while not stop.is_set():
            if not analysis_ready.wait(timeout=0.5):
                continue
            analysis_ready.clear()
            with analysis_lock:
                raw_or_img = analysis_frame
                analysis_frame = None
            if raw_or_img is None:
                continue
            raw_jpeg_bytes: bytes | bytearray | None = None
            decode_flag = cv2.IMREAD_COLOR
            if isinstance(raw_or_img, (bytes, bytearray)):
                raw_jpeg_bytes = raw_or_img
                decode_flag = cv2.IMREAD_REDUCED_COLOR_2 if _jpeg_width(raw_jpeg_bytes) >= 1200 else cv2.IMREAD_COLOR
                buf_np = np.frombuffer(raw_jpeg_bytes, dtype=np.uint8)
                decoded_frame = cast("np.ndarray | None", cv2.imdecode(buf_np, decode_flag))
                if (decoded_frame is None or decoded_frame.size == 0) and decode_flag != cv2.IMREAD_COLOR:
                    decoded_frame = cast("np.ndarray | None", cv2.imdecode(buf_np, cv2.IMREAD_COLOR))
                if decoded_frame is None or decoded_frame.size == 0:
                    continue
                current: np.ndarray = decoded_frame
            else:
                current = raw_or_img

            try:
                if analysis_reset.is_set():
                    analysis_reset.clear()
                    pipeline.reset_epoch(pipeline.stream_epoch)
                    night_detector.reset()
                    last_night_result = None
                    last_night_time = 0.0
                    last_night_alert_ts = 0.0
                    track_plates.clear()
                    ocr_last_submitted.clear()
                    for future in pending_ocr:
                        with contextlib.suppress(Exception):
                            future.cancel()
                    pending_ocr.clear()
                    plate_cache["detections"] = []
                    plate_cache["plates"] = []
                    plate_cache["at_mono"] = 0.0

                # Task 3 fix R1: epoch poll FIRST — a bumped first new-epoch
                # frame must not run OCR-drain/process_frame/submit with stale
                # latches, else old-epoch votes apply then get discarded.
                if _resync_epoch_if_bumped(
                    cam.get("stream_epoch", 0),
                    pipeline,
                    track_plates=track_plates,
                    ocr_last_submitted=ocr_last_submitted,
                    pending_ocr=pending_ocr,
                    plate_cache=plate_cache,
                ):
                    night_detector.reset()
                    last_night_result = None
                    last_night_time = 0.0
                    last_night_alert_ts = 0.0

                # Non-blocking drain: allow cold PaddleOCR import/init (~5-6s) to finish without spurious timeout.
                ocr_timeout = 5.0 if anpr.ocr.is_ready else 15.0
                completed_results, wedged = _drain_ocr_futures(pending_ocr, timeout=ocr_timeout)
                ocr_timeouts += wedged
                if completed_results:
                    plate_cache["detections"] = [item for detections, _ in completed_results for item in detections]
                    unique_plates: dict[str, dict[str, Any]] = {}
                    wl_store = get_watchlist_store()
                    sightings_store = get_sightings_store()
                    for _, plate in completed_results:
                        if plate is not None:
                            tid = plate.get("track_id")
                            plate_str = plate.get("text")
                            conf = float(plate.get("confidence", 0.90))
                            if tid and plate_str:
                                track_plates[tid] = plate_str
                                v_track = pipeline.tracker.tracks.get(tid)
                                v_class = getattr(v_track, "class_name", "car") if v_track else "car"
                                bbox = getattr(v_track, "bbox_norm", None) if v_track else None
                                sightings_store.record_sighting(
                                    camera_id=camera_id,
                                    plate_text=plate_str,
                                    confidence=conf,
                                    vehicle_class=v_class,
                                    bbox_norm=bbox,
                                )

                                match = wl_store.match_plate(plate_str)
                                if match is not None:
                                    existing_ident = v_track.identity if v_track is not None else None
                                    already_locked = (
                                        v_track is not None
                                        and getattr(v_track, "identity_locked", False)
                                        and isinstance(existing_ident, dict)
                                        and existing_ident.get("entry_id") == match.entry_id
                                    )
                                    if v_track is not None:
                                        v_track.identity = {
                                            "name": match.name,
                                            "score": match.score,
                                            "threat_level": match.threat_level.value,
                                            "tier": match.tier,
                                            "entry_id": match.entry_id,
                                            "target_type": "plate",
                                            "plate_number": plate_str,
                                        }
                                        v_track.identity_locked = True
                                    if not already_locked:
                                        wl_store.record_sighting(match.entry_id, time.time())
                            if plate_str:
                                unique_plates[plate_str] = plate
                    plate_cache["plates"] = list(unique_plates.values())
                    plate_cache["at_mono"] = time.monotonic()

                t_infer_start = time.perf_counter()
                pipeline.process_frame(current)
                t_infer_end = time.perf_counter()
                last_inference_ms = (t_infer_end - t_infer_start) * 1000.0

                h_c, w_c = current.shape[:2]
                anpr_frame_number += 1
                run_ocr = (anpr_frame_number % 6 == 1) and not pending_ocr
                plate_detections: list[dict[str, Any]] = []
                if run_ocr and pipeline.last_detections:
                    vehicle_detections = [
                        detection
                        for detection in pipeline.last_detections
                        if detection["class_name"] in {"car", "truck", "bus", "motorcycle"}
                    ]
                    if vehicle_detections:
                        matched_ids = {
                            id(detection): match_vehicle_track(detection["bbox_norm"], pipeline.last_tracks)
                            for detection in vehicle_detections
                        }
                        ocr_detection_ids = {
                            id(detection)
                            for detection in sorted(
                                vehicle_detections,
                                key=lambda item: (
                                    0 if matched_ids[id(item)] in track_plates else 1,
                                    (item["bbox_norm"][2] - item["bbox_norm"][0])
                                    * (item["bbox_norm"][3] - item["bbox_norm"][1]),
                                ),
                                reverse=True,
                            )[:2]
                        }
                        track_hits = {track.track_id: track.hits for track in pipeline.last_tracks}
                        now_mono_ocr = time.monotonic()
                        ocr_source = current
                        decoded_full_ocr = False
                        for detection in vehicle_detections:
                            if id(detection) not in ocr_detection_ids or pending_ocr:
                                continue
                            vehicle_id = matched_ids[id(detection)]
                            x1, y1, x2, y2 = detection["bbox_norm"]
                            if vehicle_id != 0:
                                throttle_key: int | tuple[int, float, float] = vehicle_id
                            else:
                                throttle_key = (0, round((x1 + x2) / 2, 2), round((y1 + y2) / 2, 2))
                            cooldown_s = 2.5 if (vehicle_id != 0 and vehicle_id in track_plates) else 1.2
                            ocr_due = now_mono_ocr - ocr_last_submitted.get(throttle_key, 0.0) >= cooldown_s
                            track_ready = track_hits.get(vehicle_id, 0) >= 2
                            if not (track_ready and ocr_due):
                                continue
                            if not decoded_full_ocr and raw_jpeg_bytes is not None and decode_flag != cv2.IMREAD_COLOR:
                                decoded_full_ocr = True
                                full_img = cast(
                                    "np.ndarray | None",
                                    cv2.imdecode(np.frombuffer(raw_jpeg_bytes, dtype=np.uint8), cv2.IMREAD_COLOR),
                                )
                                if full_img is not None and full_img.size > 0:
                                    ocr_source = full_img
                            oh_c, ow_c = ocr_source.shape[:2]
                            crop = ocr_source[int(y1 * oh_c) : int(y2 * oh_c), int(x1 * ow_c) : int(x2 * ow_c)]
                            if crop.size == 0 or crop.shape[0] < 36 or crop.shape[1] < 75:
                                continue
                            vehicle_plate_detections: list[dict[str, Any]] = []
                            crop_plate_boxes = anpr.detector.detect(crop)
                            # Task 3: no blind full-vehicle fallback. OCRing bumper/
                            # grille texture hallucinates plates; empty boxes means
                            # skip OCR for this vehicle this round.
                            for bx1, by1, bx2, by2 in crop_plate_boxes:
                                vehicle_plate_detections.append(
                                    {
                                        "bbox_norm": (
                                            x1 + bx1 * (x2 - x1),
                                            y1 + by1 * (y2 - y1),
                                            x1 + bx2 * (x2 - x1),
                                            y1 + by2 * (y2 - y1),
                                        ),
                                        "confidence": 0.0,
                                        "vehicle_class": detection["class_name"],
                                        "track_id": vehicle_id,
                                        "text": track_plates.get(vehicle_id),
                                    }
                                )
                            if crop_plate_boxes:
                                ocr_future_timeout = 15.0 if not anpr.ocr.is_ready else 5.0
                                ocr_last_submitted[throttle_key] = now_mono_ocr
                                ocr_future = ocr_executor.submit(
                                    recognize_vehicle,
                                    crop.copy(),
                                    copy.deepcopy(vehicle_plate_detections),
                                    vehicle_id,
                                    x1,
                                    y1,
                                    x2,
                                    y2,
                                    detection["class_name"],
                                    list(crop_plate_boxes),
                                )
                                # Per-future submit stamp and cold-init budget for _drain_ocr_futures
                                ocr_future._ocr_submitted_mono = now_mono_ocr  # type: ignore[attr-defined]
                                ocr_future._ocr_timeout_s = ocr_future_timeout  # type: ignore[attr-defined]
                                pending_ocr.append(ocr_future)
                            if vehicle_plate_detections:
                                plate_detections.extend([d for d in vehicle_plate_detections if d.get("text")])

                vehicle_boxes = [
                    d["bbox_norm"]
                    for d in pipeline.last_detections
                    if d.get("class_name") in {"car", "truck", "bus", "motorcycle"}
                ]
                cache_reused = select_plate_detections(
                    plate_detections, plate_cache["detections"], plate_cache["at_mono"], time.monotonic(), vehicle_boxes
                )
                plate_detections = [d for d in cache_reused if d.get("text")]
                for d in plate_detections:
                    tid = d.get("track_id")
                    if tid and tid in track_plates and not d.get("text"):
                        d["text"] = track_plates[tid]

                # Prune dead vehicle tracks and bounded OCR throttle state
                active_tids = {t.track_id for t in pipeline.tracker.tracks.values()}
                anpr.evict_dead_tracks(active_track_ids=active_tids, stream_epoch=cam.get("stream_epoch", 0))
                for tid in list(track_plates):
                    if tid not in active_tids:
                        track_plates.pop(tid, None)

                # Persist plates for active vehicle tracks across frames
                active_plates = [
                    p for p in plate_cache["plates"] if p.get("track_id") in active_tids or not p.get("track_id")
                ]
                plates_for_obs = [
                    {"text": text, "confidence": 0.90, "track_id": tid} for tid, text in track_plates.items()
                ] or (active_plates if active_plates else plate_cache["plates"])

                now_m = time.monotonic()
                stale_ocr = [
                    k
                    for k, ts in ocr_last_submitted.items()
                    if (isinstance(k, int) and k not in active_tids and (now_m - ts) > 5.0)
                    or (not isinstance(k, int) and (now_m - ts) > 5.0)
                ]
                for k in stale_ocr:
                    ocr_last_submitted.pop(k, None)

                # Safeguard max capacity on ocr_last_submitted (LRU)
                if len(ocr_last_submitted) > 512:
                    oldest_ocr = sorted(ocr_last_submitted.items(), key=lambda item: item[1])[
                        : len(ocr_last_submitted) - 512
                    ]
                    for k, _ in oldest_ocr:
                        ocr_last_submitted.pop(k, None)

                now_ts = time.time()
                if last_night_result is None or (now_ts - last_night_time) >= 0.5:
                    cv2.resize(current, (320, 180), dst=night_thumb_buf, interpolation=cv2.INTER_NEAREST)
                    last_night_result = night_detector.update(night_thumb_buf, timestamp=now_ts)
                    last_night_time = now_ts
                    _, last_night_alert_ts = maybe_emit_night_movement_event(
                        camera_id,
                        int(cam.get("stream_epoch", 0)),
                        last_night_result,
                        current,
                        now_ts=now_ts,
                        last_alert_ts=last_night_alert_ts,
                        model_id=getattr(pipeline, "model_id", "night_detector"),
                    )
                night = last_night_result

                if (
                    not stop.is_set()
                    and camera_id in _CAMERAS
                    and cam.get("desired_state") != "DISABLED"
                    and cam.get("observed_state") != "DISABLED"
                ):
                    _OBSERVATIONS[camera_id] = {
                        "runtime": getattr(pipeline, "runtime", getattr(pipeline.detector, "runtime", "cpu")),
                        "active_model": getattr(pipeline, "model_id", "yolo26m"),
                        "aspect_ratio": round(w_c / max(1, h_c), 4),
                        "frame_width": w_c,
                        "frame_height": h_c,
                        "detections": pipeline.last_detections,
                        "tracks": [
                            {
                                "track_id": track.track_id,
                                "class_name": track.class_name,
                                "confidence": track.confidence,
                                "bbox_norm": track.bbox_norm,
                                "identity": getattr(track, "identity", None),
                                "identity_locked": getattr(track, "identity_locked", False),
                                "plate": track_plates.get(track.track_id),
                                "intrusion": (
                                    bool(getattr(pipeline.zone, "enabled", True))
                                    and pipeline.zone.id != DEFAULT_ZONE.id
                                    and track.class_name in {"person", "car", "truck", "bus", "motorcycle"}
                                    and (track.track_id in pipeline.active_line_intruders or track.is_intrusion)
                                ),
                            }
                            for track in pipeline.last_tracks
                        ],
                        "faces": [
                            {
                                "bbox_norm": f["bbox_norm"],
                                "confidence": f["confidence"],
                                "quality_passed": f.get("quality_passed", True),
                                "track_id": f.get("track_id", None),
                            }
                            for f in pipeline.last_faces
                        ],
                        "plates": plates_for_obs,
                        "plate_detections": plate_detections,
                        "night": {
                            "is_night": night.is_night,
                            "illumination_score": night.illumination_score,
                            "motion_area": night.motion_area,
                            "motion_persistence": night.motion_persistence,
                            "camera_motion": night.camera_motion,
                            "confidence": night.confidence,
                            "limitation": night.limitation,
                        },
                        "frame_at": time.time(),
                    }

                analysis_fps_counter += 1
                now = time.perf_counter()
                if now - last_analysis_fps_calc >= 1.0:
                    last_analysis_fps = analysis_fps_counter / (now - last_analysis_fps_calc)
                    analysis_fps_counter = 0
                    last_analysis_fps_calc = now
            except Exception:
                pass

    with contextlib.suppress(Exception):
        pipeline.warmup()
    with contextlib.suppress(Exception):
        anpr.warmup()

    analysis_thread = threading.Thread(target=analyze, daemon=True, name=f"analysis-{camera_id[:8]}")
    analysis_thread.start()

    if is_file_source:
        file_path_str = clean_file_path(endpoint)
        p = Path(file_path_str)
        if not p.is_absolute():
            for r in file_jail_roots():
                sub = (r / p).resolve()
                if sub.exists():
                    file_path_str = str(sub)
                    break
        container = None
        loop_count = 0
        decode_errors = 0

        while not stop.is_set():
            sm = _STATE_MACHINES.get(camera_id)
            if (sm and sm.is_disabled()) or cam.get("desired_state") == "DISABLED":
                break
            with _PLAYBACK_LOCK:
                playback = _PLAYBACK.setdefault(
                    camera_id,
                    {"state": "playing", "position_seconds": 0.0, "duration_seconds": None, "fps": None},
                )
                if playback["state"] == "stopped":
                    break
            try:
                if container is not None:
                    with contextlib.suppress(Exception):
                        container.close()
                container = av.open(file_path_str)
                stream = next((s for s in container.streams if s.type == "video"), None)
                if stream is None:
                    raise RuntimeError("No video stream found in file")

                sm = _STATE_MACHINES.get(camera_id)
                if stop.is_set() or (sm and sm.is_disabled()) or cam.get("desired_state") == "DISABLED":
                    break
                cam["observed_state"] = "STREAMING"
                detected_fps = None
                for r in (stream.average_rate, stream.guessed_rate, stream.base_rate):
                    if r and r.denominator:
                        val = float(r)
                        if val > 0:
                            detected_fps = val
                            break
                fps = detected_fps if detected_fps is not None else 30.0
                fps = max(5.0, min(fps, 60.0))
                frame_interval = 1.0 / fps
                duration_seconds = None
                if container.duration is not None:
                    duration_seconds = max(0.0, float(container.duration) / av.time_base)
                with _PLAYBACK_LOCK:
                    playback["duration_seconds"] = duration_seconds
                    playback["fps"] = fps

                while not stop.is_set():
                    next_frame_time = time.perf_counter()
                    frames_in_pass = 0

                    try:
                        frame_iter = container.decode(stream)
                        while not stop.is_set():
                            with _PLAYBACK_LOCK:
                                playback_state = playback["state"]
                                seek_to = (
                                    playback.pop("seek_to", None)
                                    if playback_state == "playing"
                                    else playback.get("seek_to")
                                )
                            if playback_state == "stopped":
                                break
                            if playback_state == "paused":
                                cam["observed_state"] = "PAUSED"
                                time.sleep(0.05)
                                continue
                            if seek_to is not None:
                                with contextlib.suppress(Exception):
                                    container.seek(int(float(seek_to) * av.time_base), stream=stream, backward=True)
                                analysis_reset.set()
                                frame_iter = container.decode(stream)
                                next_frame_time = time.perf_counter()
                                continue
                            sm = _STATE_MACHINES.get(camera_id)
                            if stop.is_set() or (sm and sm.is_disabled()) or cam.get("desired_state") == "DISABLED":
                                break
                            cam["observed_state"] = "STREAMING"

                            try:
                                frame = next(frame_iter)
                            except (StopIteration, _AV_EOF_ERROR):
                                break
                            # decode() of the video-only stream yields VideoFrames;
                            # the guard narrows the stub union (Video|Audio|Subtitle).
                            if not isinstance(frame, av.VideoFrame):
                                continue

                            image = frame.to_ndarray(format="bgr24")
                            _schedule_preview(image, 65)

                            with analysis_lock:
                                if analysis_frame is not None:
                                    analysis_overwrites += 1
                                analysis_frame = image
                            analysis_ready.set()

                            frame_number += 1
                            frames_in_pass += 1
                            with _PLAYBACK_LOCK:
                                playback["position_seconds"] = max(0.0, float(frame.time or 0.0))

                            now = time.perf_counter()
                            _record_health_sample(
                                {
                                    "_ts": time.time(),
                                    "last_frame_age_ms": 0,
                                    "source_fps": round(fps, 1),
                                    "analysis_fps": round(last_analysis_fps or fps, 1),
                                    "inference_ms": round(last_inference_ms, 1),
                                    "queue_drops": analysis_overwrites,
                                    "ocr_timeouts": ocr_timeouts,
                                    "decode_errors": decode_errors,
                                    "reconnect_count": loop_count,
                                    "stream_epoch": cam["stream_epoch"],
                                    "faces_analyzed": pipeline.faces_analyzed,
                                    "frames_skipped": pipeline.frames_skipped,
                                },
                                now,
                            )

                            next_frame_time += frame_interval
                            sleep_time = next_frame_time - now
                            if sleep_time > 0:
                                time.sleep(sleep_time)
                            elif sleep_time < -0.2:
                                next_frame_time = now

                    except (_AV_EOF_ERROR, _AV_INVALID_DATA_ERROR):
                        pass
                    except Exception:
                        decode_errors += 1

                    if stop.is_set():
                        break
                    with _PLAYBACK_LOCK:
                        if playback["state"] == "stopped":
                            break

                    loop_count += 1
                    seek_success = False
                    try:
                        container.seek(0)
                        seek_success = True
                        analysis_reset.set()
                    except Exception:
                        seek_success = False

                    if not seek_success or frames_in_pass == 0:
                        if frames_in_pass == 0:
                            time.sleep(0.5)
                        break

            except Exception as exc:
                sm = _STATE_MACHINES.get(camera_id)
                if (
                    stop.is_set()
                    or (sm and sm.is_disabled())
                    or cam.get("desired_state") == "DISABLED"
                    or camera_id not in _CAMERAS
                ):
                    break
                decode_errors += 1
                cam["observed_state"] = "RECONNECTING"
                _OBSERVATIONS[camera_id] = {
                    "error": str(exc),
                    "aspect_ratio": None,
                    "frame_width": None,
                    "frame_height": None,
                    "detections": [],
                    "tracks": [],
                    "faces": [],
                    "frame_at": time.time(),
                }
                time.sleep(0.5)
            finally:
                if container is not None:
                    with contextlib.suppress(Exception):
                        container.close()

        _shutdown_worker_threads()
        return

    # Live path (phones, RTSP cams)
    endpoint = normalize_mjpeg_url(str(cam.get("_raw_endpoint") or cam["endpoint"]))
    parsed_endpoint = urlparse(endpoint)
    path_lower = parsed_endpoint.path.lower().rstrip("/")
    is_http_scheme = parsed_endpoint.scheme in ("http", "https", "mjpeg")
    is_mjpeg_stream = is_http_scheme and (
        path_lower in {"/video", "/videofeed", "/mjpegfeed"}
        or parsed_endpoint.port in (4747, 8080)
        or parsed_endpoint.scheme == "mjpeg"
        or cam.get("source_type") == "smartphone_ip_webcam"
        or cam.get("protocol") == "mjpeg"
        or path_lower.endswith((".mjpg", ".mjpeg", "/mjpeg"))
    )

    stream_opts: dict[str, str] = {
        "timeout": "400000",
        "stimeout": "400000",
        "rw_timeout": "400000",
        "fflags": "nobuffer",
        "flags": "low_delay",
        "max_delay": "500000",
        "probesize": "131072",
        "analyzeduration": "500000",
    }
    if parsed_endpoint.scheme in ("rtsp", "rtsps"):
        stream_opts["rtsp_transport"] = "tcp"

    # Server-owned policy only: the stored per-camera allowlist is
    # request-originated and must never authorize private ranges.
    stream_policy = _policy_from_request(None)
    if parsed_endpoint.scheme in ("http", "https") and not stream_policy.allow_redirects:
        stream_opts["follow_redirects"] = "0"

    open_kwargs: dict[str, Any] = {"options": stream_opts}
    if is_mjpeg_stream:
        open_kwargs["format"] = "mpjpeg"

    reconnect_delay = 0.3
    decode_errors = 0
    reconnect_count = 0
    fps_window_start = time.perf_counter()
    fps_window_count = 0
    measured_source_fps = 30.0

    def _mark_stream_active() -> bool:
        nonlocal reconnect_delay
        cur_sm = _STATE_MACHINES.get(camera_id)
        if stop.is_set() or (cur_sm and cur_sm.is_disabled()) or cam.get("desired_state") == "DISABLED":
            return False
        if cur_sm is not None and cur_sm.state == CameraState.RECONNECTING:
            with contextlib.suppress(ValueError):
                cur_sm.transition(CameraState.CONNECTING, reason="stream_reconnected", safe_message="Connecting")
                cur_sm.transition(CameraState.STREAMING, reason="stream_reconnected", safe_message="Streaming")
                cam["stream_epoch"] = cur_sm.stream_epoch
        cam["observed_state"] = "STREAMING"
        reconnect_delay = 0.3
        return True

    def _publish_jpeg_frame(clean_jpeg: bytes) -> None:
        if (
            not stop.is_set()
            and camera_id in _CAMERAS
            and cam.get("desired_state") != "DISABLED"
            and cam.get("observed_state") != "DISABLED"
        ):
            with condition:
                _FRAMES[camera_id] = clean_jpeg
                _FRAME_VERSIONS[camera_id] = _FRAME_VERSIONS.get(camera_id, 0) + 1
                condition.notify_all()
            if _STREAM_CLIENT_COUNT.get(camera_id, 0) > 0:
                _notify_stream_subscribers(camera_id)

    def _tick_health(now_perf: float) -> None:
        nonlocal measured_source_fps, fps_window_count, fps_window_start
        fps_window_count += 1
        if now_perf - fps_window_start >= 1.0:
            measured_source_fps = round(fps_window_count / (now_perf - fps_window_start), 1)
            fps_window_count = 0
            fps_window_start = now_perf
        now_wall = time.time()
        if not stop.is_set() and camera_id in _CAMERAS:
            _LAST_FRAME_TS[camera_id] = now_wall
        _record_health_sample(
            {
                "_ts": now_wall,
                "last_frame_age_ms": 0,
                "source_fps": measured_source_fps,
                "analysis_fps": round(last_analysis_fps or measured_source_fps, 1),
                "inference_ms": round(last_inference_ms, 1),
                "queue_drops": analysis_overwrites,
                "ocr_timeouts": ocr_timeouts,
                "decode_errors": decode_errors,
                "reconnect_count": reconnect_count,
                "stream_epoch": cam["stream_epoch"],
            },
            now_perf,
        )

    while not stop.is_set():
        sm = _STATE_MACHINES.get(camera_id)
        if (sm and sm.is_disabled()) or cam.get("desired_state") == "DISABLED":
            break
        container: Any = None
        tunnel: LocalTlsTunnel | None = None
        try:
            pinned_endpoint, _ = pin_stream_url(endpoint, stream_policy, timeout=2.0)
            conn_endpoint = _connect_endpoint({**cam, "endpoint": pinned_endpoint, "_raw_endpoint": pinned_endpoint})
            use_http_mjpeg_fallback = False
            try:
                container = _AV.open(conn_endpoint, **open_kwargs)
            except Exception as open_exc:
                is_transport_err = isinstance(open_exc, (OSError, _AV_FFMPEG_ERROR))
                if (
                    is_transport_err
                    and is_http_scheme
                    and (is_mjpeg_stream or is_tls_or_schannel_failure(open_exc) or is_auth_failure_error(open_exc))
                ):
                    use_http_mjpeg_fallback = True
                elif is_transport_err and parsed_endpoint.scheme == "rtsps" and is_tls_or_schannel_failure(open_exc):
                    pinned_parsed = urlparse(pinned_endpoint)
                    orig_host = parsed_endpoint.hostname or ""
                    tunnel = LocalTlsTunnel(
                        pinned_parsed.hostname or "",
                        pinned_parsed.port or 322,
                        orig_host,
                        scheme="rtsps",
                        timeout=3.0,
                    )
                    local_port = tunnel.start()
                    tunnel_base = urlunparse(
                        (
                            "rtsp",
                            f"127.0.0.1:{local_port}",
                            parsed_endpoint.path,
                            parsed_endpoint.params,
                            parsed_endpoint.query,
                            parsed_endpoint.fragment,
                        )
                    )
                    creds = _decrypt_camera_auth(cam)
                    tunnel_ep = build_authenticated_url(tunnel_base, creds[0], creds[1]) if creds else tunnel_base
                    container = _AV.open(tunnel_ep, **open_kwargs)
                else:
                    raise

            if use_http_mjpeg_fallback:
                orig_host = parsed_endpoint.hostname or ""
                host_hdr = f"[{orig_host}]" if ":" in orig_host and not orig_host.startswith("[") else orig_host
                if parsed_endpoint.port is not None:
                    host_hdr = f"{host_hdr}:{parsed_endpoint.port}"
                creds = _decrypt_camera_auth(cam)
                activated = False
                for clean_jpeg in iter_http_mjpeg_jpegs(
                    pinned_endpoint,
                    host_header=host_hdr,
                    timeout=3.0,
                    allow_redirects=stream_policy.allow_redirects,
                    auth=creds,
                ):
                    if stop.is_set():
                        break
                    if not activated:
                        if not _mark_stream_active():
                            break
                        activated = True
                    _publish_jpeg_frame(clean_jpeg)
                    with analysis_lock:
                        if frame_number > 0 and analysis_frame is not None:
                            analysis_overwrites += 1
                            analysis_busy = True
                        else:
                            # Offload cv2.imdecode to analyze() so network capture never stalls live MJPEG streaming.
                            analysis_frame = clean_jpeg
                            analysis_busy = False
                    if analysis_busy:
                        frame_number += 1
                        _tick_health(time.perf_counter())
                        continue
                    analysis_ready.set()
                    frame_number += 1
                    _tick_health(time.perf_counter())
                if not activated:
                    raise RuntimeError("No MJPEG frames received")
                continue

            streams_iter: Any = container.streams
            stream: Any = next((s for s in streams_iter if s.type == "video"), None)
            if stream is None:
                raise RuntimeError("No video stream")
            if not _mark_stream_active():
                break

            demux_iter: Any = container.demux(stream)
            for packet in demux_iter:
                if stop.is_set():
                    break

                is_valid_jpeg = False

                if is_mjpeg_stream:
                    packet_bytes = bytes(packet)
                    soi_idx = packet_bytes.find(b"\xff\xd8")
                    eoi_idx = packet_bytes.rfind(b"\xff\xd9")
                    if soi_idx != -1 and eoi_idx > soi_idx:
                        clean_jpeg = packet_bytes[soi_idx : eoi_idx + 2]
                        if len(clean_jpeg) > 100:
                            is_valid_jpeg = True
                            _publish_jpeg_frame(clean_jpeg)

                    # Fast-path for MJPEG: each packet is an independent JPEG keyframe.
                    # If the analysis thread is still busy with the previous frame, skip
                    # redundant CPU decode + YUV->BGR24 conversion so the socket stays drained
                    # and the browser MJPEG feed runs at full native 30-60 FPS with zero lag.
                    if is_valid_jpeg and frame_number > 0:
                        with analysis_lock:
                            analysis_busy = analysis_frame is not None
                        if analysis_busy:
                            analysis_overwrites += 1
                            frame_number += 1
                            _tick_health(time.perf_counter())
                            continue

                try:
                    frames: list[Any] = list(packet.decode())
                except (_AV_INVALID_DATA_ERROR, _AV_CORRUPT_DATA_ERROR):
                    decode_errors += 1
                    continue
                except Exception:
                    decode_errors += 1
                    continue

                for frame in frames:
                    if stop.is_set():
                        break
                    image: np.ndarray = np.asarray(frame.to_ndarray(format="bgr24"))

                    if not is_valid_jpeg:
                        _schedule_preview(image, 70)

                    with analysis_lock:
                        if analysis_frame is not None:
                            analysis_overwrites += 1
                        analysis_frame = image
                    analysis_ready.set()
                    frame_number += 1
                    _tick_health(time.perf_counter())
        except SSRFError as e:
            logger.error("stream_worker_ssrf_blocked", camera_id=camera_id, error=str(e))
            sm = _STATE_MACHINES.get(camera_id)
            if sm:
                try:
                    sm.transition(CameraState.FAILED, reason="ssrf_blocked", safe_message=str(e))
                except Exception as trans_err:
                    logger.error("sm_transition_failed", error=str(trans_err))
            cam["observed_state"] = "FAILED"
            break
        except Exception:
            sm = _STATE_MACHINES.get(camera_id)
            if (
                stop.is_set()
                or (sm and sm.is_disabled())
                or cam.get("desired_state") == "DISABLED"
                or camera_id not in _CAMERAS
            ):
                break
            reconnect_count += 1
            ocr_last_submitted.clear()
            if sm is not None and sm.can_transition(CameraState.RECONNECTING):
                with contextlib.suppress(ValueError):
                    sm.transition(
                        CameraState.RECONNECTING,
                        reason="stream_dropped",
                        safe_message="Stream dropped; reconnecting",
                    )
                    cam["stream_epoch"] = sm.stream_epoch
            elif sm is None:
                cam["stream_epoch"] = int(cam.get("stream_epoch", 0)) + 1
            cam["observed_state"] = "RECONNECTING"
            if stop.wait(reconnect_delay):
                break
            reconnect_delay = min(reconnect_delay * 1.5, 3.0)
        finally:
            if container is not None:
                with contextlib.suppress(Exception):
                    container.close()
            if tunnel is not None:
                with contextlib.suppress(Exception):
                    tunnel.close()
    _shutdown_worker_threads()


def _release_pipeline(camera_id: str, pipeline: object) -> None:
    if _ACTIVE_PIPELINES.get(camera_id) is pipeline:
        _ACTIVE_PIPELINES.pop(camera_id, None)


def _stop_worker(camera_id: str, timeout: float = 3.5) -> bool:
    with _get_worker_control_lock(camera_id):
        with _WORKERS_LOCK:
            old = _WORKERS.pop(camera_id, None)
        if old is None:
            if camera_id not in _CAMERAS:
                with _WORKERS_LOCK:
                    _STOPPING_WORKERS.pop(camera_id, None)
                    _WORKER_CONTROL_LOCKS.pop(camera_id, None)
            return True
        old[0].set()
        old[1].join(timeout=timeout)
        alive = old[1].is_alive()
        with _WORKERS_LOCK:
            if alive:
                _STOPPING_WORKERS.setdefault(camera_id, []).append(old[1])
            elif camera_id not in _CAMERAS:
                _STOPPING_WORKERS.pop(camera_id, None)
                _WORKER_CONTROL_LOCKS.pop(camera_id, None)
        return not alive


def _start_camera_worker(camera_id: str) -> None:
    with _get_worker_control_lock(camera_id):
        with _WORKERS_LOCK:
            old = _WORKERS.get(camera_id)
            if old is not None and old[1].is_alive():
                return
            stopping = list(_STOPPING_WORKERS.get(camera_id, []))

        # Coordinate with previous stopping threads OUTSIDE the global _WORKERS_LOCK
        # to avoid blocking worker starts/stops for all other cameras
        if stopping:
            for t in stopping:
                if t.is_alive():
                    t.join(timeout=3.5)

        with _WORKERS_LOCK:
            old = _WORKERS.get(camera_id)
            if old is not None and old[1].is_alive():
                return
            alive_stopping = [t for t in _STOPPING_WORKERS.get(camera_id, []) if t.is_alive()]
            if alive_stopping:
                _STOPPING_WORKERS[camera_id] = alive_stopping
                logger.warning("refusing_double_spawn_stopping_thread_still_alive", camera_id=camera_id)
                return
            _STOPPING_WORKERS.pop(camera_id, None)

            stop = threading.Event()
            worker = threading.Thread(
                target=_camera_worker, args=(camera_id, stop), daemon=True, name=f"camera-{camera_id[:8]}"
            )
            _WORKERS[camera_id] = (stop, worker)
            worker.start()


def _get_worker_control_lock(camera_id: str) -> threading.RLock:
    with _WORKERS_LOCK:
        lock = _WORKER_CONTROL_LOCKS.get(camera_id)
        if lock is None:
            lock = threading.RLock()
            _WORKER_CONTROL_LOCKS[camera_id] = lock
        return lock


def _restart_camera_worker(camera_id: str) -> None:
    with _get_worker_control_lock(camera_id):
        _stop_worker(camera_id)
        sm = _STATE_MACHINES.get(camera_id)
        cam = _CAMERAS.get(camera_id)
        if (
            cam is not None
            and not (sm and sm.is_disabled())
            and cam.get("desired_state") != "DISABLED"
            and not str(cam.get("endpoint", "")).startswith("synthetic://")
        ):
            _start_camera_worker(camera_id)


def _is_file_camera(camera_id: str) -> bool:
    cam = _CAMERAS.get(camera_id)
    return bool(cam and (cam.get("source_type") == "video_footage" or cam.get("protocol") == "file"))


MJPEG_BOUNDARY = _MJPEG_BOUNDARY
MJPEG_CT = _MJPEG_CT
MJPEG_SEP = _MJPEG_SEP
MJPEG_END = _MJPEG_END
CAMERAS = _CAMERAS
STATE_MACHINES = _STATE_MACHINES
HEALTH = _HEALTH
WORKERS = _WORKERS
FRAMES = _FRAMES
FRAME_VERSIONS = _FRAME_VERSIONS
FRAME_CONDITIONS = _FRAME_CONDITIONS
STREAM_CLIENT_COUNT = _STREAM_CLIENT_COUNT
STREAM_SUBSCRIBERS = _STREAM_SUBSCRIBERS
STREAM_SUBSCRIBERS_LOCK = _STREAM_SUBSCRIBERS_LOCK
OBSERVATIONS = _OBSERVATIONS
LAST_FRAME_TS = _LAST_FRAME_TS
ACTIVE_PIPELINES = _ACTIVE_PIPELINES
PLAYBACK = _PLAYBACK
PLAYBACK_LOCK = _PLAYBACK_LOCK
camera_worker = _camera_worker
connect_endpoint = _connect_endpoint
get_worker_control_lock = _get_worker_control_lock
policy_from_request = _policy_from_request
notify_stream_subscribers = _notify_stream_subscribers
release_pipeline = _release_pipeline
start_camera_worker = _start_camera_worker
stop_worker = _stop_worker
restart_camera_worker = _restart_camera_worker
is_file_camera = _is_file_camera
