"""Number plate reading. Finds the plate rect inside a vehicle crop,
runs OCR, votes across frames for a stable consensus string.
Skips tiny/low-res crops - OCR just hallucinates on those.
"""

from __future__ import annotations

import contextlib
import logging
import os
import re
import sys
import threading
import time
import uuid
from collections import Counter
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import cv2
import numpy as np

logger = logging.getLogger(__name__)

# Serializes PaddleOCR construction across worker threads: concurrent native
# engine loads hard-crash some installs (observed 0xc0000139 under pytest).
_PADDLE_INIT_LOCK = threading.Lock()
_SHARED_PADDLE_CACHE: dict[tuple[int, str, str, str, str, str], tuple[threading.Lock, Any]] = {}
DEFAULT_OCR_MODELS_DIR = Path("models/ocr")
DEFAULT_DET_MODEL_NAME = "PP-OCRv6_medium_det"
DEFAULT_REC_MODEL_NAME = "PP-OCRv6_medium_rec"
_TRUTHY_ENV = frozenset({"1", "true", "yes", "on"})


def _is_valid_onnx_model_dir(model_dir: Path) -> bool:
    onnx_file = model_dir / "inference.onnx"
    yml_file = model_dir / "inference.yml"
    try:
        return (
            model_dir.is_dir()
            and onnx_file.is_file()
            and onnx_file.stat().st_size > 0
            and yml_file.is_file()
            and yml_file.stat().st_size > 0
        )
    except OSError:
        return False


def resolve_local_ocr_model_dirs(
    models_dir: str | Path | None = None,
    det_model_name: str | None = None,
    rec_model_name: str | None = None,
) -> tuple[Path, Path] | None:
    """Return (det_dir, rec_dir) when both local ONNX OCR model directories are staged."""
    root = Path(models_dir or os.getenv("IBVAP_ANPR_MODELS_DIR") or DEFAULT_OCR_MODELS_DIR)
    det_name = (det_model_name or os.getenv("IBVAP_ANPR_DET_MODEL") or DEFAULT_DET_MODEL_NAME).strip()
    rec_name = (rec_model_name or os.getenv("IBVAP_ANPR_REC_MODEL") or DEFAULT_REC_MODEL_NAME).strip()
    det_dir = root / det_name
    rec_dir = root / rec_name
    if _is_valid_onnx_model_dir(det_dir) and _is_valid_onnx_model_dir(rec_dir):
        return det_dir, rec_dir
    return None


def is_anpr_offline_mode() -> bool:
    return os.getenv("IBVAP_ANPR_OFFLINE", "").strip().lower() in _TRUTHY_ENV


def get_anpr_ocr_status(
    models_dir: str | Path | None = None,
    det_model_name: str | None = None,
    rec_model_name: str | None = None,
) -> str:
    """Return 'staged-offline', 'missing-offline', or 'lazy-online' for health checks."""
    if resolve_local_ocr_model_dirs(models_dir, det_model_name, rec_model_name) is not None:
        return "staged-offline"
    if is_anpr_offline_mode():
        return "missing-offline"
    return "lazy-online"


@dataclass(frozen=True)
class PlateCandidate:
    text: str
    confidence: float
    quality: float
    bbox_norm: tuple[float, float, float, float]


@dataclass(frozen=True)
class PlateResult:
    plate_text: str
    candidates: list[PlateCandidate]
    consensus: str | None
    quality: float


_JURISDICTION_RE = re.compile(r"^[A-Z0-9]{4,10}$")
_NON_ALNUM_RE = re.compile(r"[^A-Z0-9]")


def normalize_plate(text: str) -> str:
    """Normalize plate text by removing non-alphanumerics and converting to uppercase."""
    t = _NON_ALNUM_RE.sub("", text.upper())
    if not _JURISDICTION_RE.match(t):
        return t  # Return raw alphanumeric representation
    return t


class PlateDetector:
    """Multi-scale morphological & heuristic license plate detector for vehicle crops."""

    def __init__(
        self,
        min_ar: float = 0.8,
        max_ar: float = 6.5,
        min_area_ratio: float = 0.002,
        max_area_ratio: float = 0.45,
    ) -> None:
        self.min_ar = min_ar
        self.max_ar = max_ar
        self.min_area_ratio = min_area_ratio
        self.max_area_ratio = max_area_ratio
        self._kernel_cache: dict[tuple[int, int], np.ndarray] = {}
        self._clahe: cv2.CLAHE = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))

    def _get_close_kernel(self, kw: int, kh: int) -> np.ndarray:
        key = (kw, kh)
        k = self._kernel_cache.get(key)
        if k is None:
            k = cv2.getStructuringElement(cv2.MORPH_RECT, key)
            self._kernel_cache[key] = k
        return k

    @staticmethod
    def _box_iou(
        a: tuple[float, float, float, float],
        b: tuple[float, float, float, float],
    ) -> float:
        ox = min(a[2], b[2]) - max(a[0], b[0])
        oy = min(a[3], b[3]) - max(a[1], b[1])
        if ox <= 0.0 or oy <= 0.0:
            return 0.0
        inter = ox * oy
        union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
        return inter / union if union > 0.0 else 0.0

    def detect(self, vehicle_crop: np.ndarray) -> list[tuple[float, float, float, float]]:
        """Localize and score plate candidates using multi-scale gradient energy.

        Returns list of normalized bounding boxes (x1, y1, x2, y2) ranked by plate likelihood.
        """
        if vehicle_crop.size == 0 or len(vehicle_crop.shape) < 2:
            return []

        if crop_shape_h := vehicle_crop.shape[0]:
            pass
        del crop_shape_h
        h, w = vehicle_crop.shape[:2]
        if h < 20 or w < 35:
            return []

        work_crop = (
            cv2.resize(vehicle_crop, (360, max(20, int(round(h * (360.0 / w))))), interpolation=cv2.INTER_AREA)
            if w > 360
            else vehicle_crop
        )
        h, w = work_crop.shape[:2]

        if len(work_crop.shape) == 3 and work_crop.shape[2] == 3:
            gray = cv2.cvtColor(work_crop, cv2.COLOR_BGR2GRAY)
        elif len(work_crop.shape) == 3 and work_crop.shape[2] == 4:
            gray = cv2.cvtColor(work_crop, cv2.COLOR_BGRA2GRAY)
        elif len(work_crop.shape) == 3 and work_crop.shape[2] == 1:
            gray = work_crop[:, :, 0]
        else:
            gray = work_crop

        # Enhance local contrast for a second pass on shadowed/high-glare medium+ crops
        blurred_raw = cv2.GaussianBlur(gray, (5, 5), 0)
        sobel_raw = cv2.convertScaleAbs(cv2.Sobel(blurred_raw, cv2.CV_16S, 1, 0, ksize=3))
        _, thresh_raw = cv2.threshold(sobel_raw, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)

        kw_primary = max(11, min(27, int(round(w * 0.032)) | 1))
        passes: list[tuple[np.ndarray, int]] = [(thresh_raw, kw_primary)]
        if w >= 240:
            kw_fine = max(9, min(19, int(round(w * 0.022)) | 1))
            if kw_fine != kw_primary:
                passes.append((thresh_raw, kw_fine))
        if w >= 120 and h >= 80:
            proc_gray = self._clahe.apply(gray)
            blurred_clahe = cv2.GaussianBlur(proc_gray, (5, 5), 0)
            sobel_clahe = cv2.convertScaleAbs(cv2.Sobel(blurred_clahe, cv2.CV_16S, 1, 0, ksize=3))
            _, thresh_clahe = cv2.threshold(sobel_clahe, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            passes.append((thresh_clahe, max(9, min(19, int(round(w * 0.022)) | 1))))

        total_area = float(w * h)
        scored_boxes: list[tuple[float, tuple[float, float, float, float]]] = []

        for thresh, kw in passes:
            closed = cv2.morphologyEx(thresh, cv2.MORPH_CLOSE, self._get_close_kernel(kw, 3))
            contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

            for cnt in contours:
                x, y, bw, bh = cv2.boundingRect(cnt)
                if bh < 10 or bw < 32:
                    continue

                aspect = bw / float(bh)
                if not (self.min_ar <= aspect <= self.max_ar):
                    continue

                area = float(bw * bh)
                area_ratio = area / total_area
                if not (self.min_area_ratio <= area_ratio <= self.max_area_ratio):
                    continue

                # Score plate likelihood: aspect ratio, character edge transitions, vertical prior
                roi_thresh = thresh[y : y + bh, x : x + bw]
                edge_density = float(np.count_nonzero(roi_thresh)) / area
                if edge_density < 0.05:
                    continue

                roi_gray = gray[y : y + bh, x : x + bw]
                contrast = float(np.std(roi_gray))
                if contrast < 12.0:
                    continue

                # Character-stroke horizontal transitions across the center horizontal strip
                mid_y1 = max(0, int(bh * 0.30))
                mid_y2 = min(bh, max(mid_y1 + 1, int(bh * 0.70)))
                mid_strip = roi_gray[mid_y1:mid_y2, :]
                row_profile = np.mean(mid_strip, axis=0)
                mid_thresh = 0.5 * (float(np.min(row_profile)) + float(np.max(row_profile)))
                transitions = int(np.count_nonzero(np.diff(row_profile > mid_thresh)))

                score = 0.0
                if 2.0 <= aspect <= 5.5:
                    score += 1.6
                elif 1.2 <= aspect < 2.0:
                    score += 0.8

                # Real plates typically have 6..40 character edge transitions
                if 6 <= transitions <= 40:
                    score += 1.4
                elif transitions >= 4:
                    score += 0.5
                else:
                    score -= 0.8

                score += min(1.0, contrast / 45.0)
                score += min(0.8, edge_density * 2.5)

                # Vertical location prior: front/rear plates typically sit in lower-middle [0.22..0.92]
                y_center_n = (y + bh * 0.5) / h
                if 0.22 <= y_center_n <= 0.92:
                    score += 0.8
                elif y_center_n < 0.16:
                    score -= 1.2

                # Reasonable size prior inside vehicle bbox (avoid half-car merged blobs unless bumper ROI)
                if 0.004 <= area_ratio <= 0.18:
                    score += 0.6
                elif area_ratio > 0.28:
                    score -= 0.6

                x1_norm = max(0.0, min(1.0, float(x) / w))
                y1_norm = max(0.0, min(1.0, float(y) / h))
                x2_norm = max(0.0, min(1.0, float(x + bw) / w))
                y2_norm = max(0.0, min(1.0, float(y + bh) / h))
                scored_boxes.append((score, (x1_norm, y1_norm, x2_norm, y2_norm)))

        scored_boxes.sort(key=lambda item: item[0], reverse=True)
        deduped: list[tuple[float, float, float, float]] = []
        for _, box in scored_boxes:
            if any(self._box_iou(box, kept) > 0.55 for kept in deduped):
                continue
            deduped.append(box)
            if len(deduped) >= 8:
                break
        return deduped


PlateDetectorStub = PlateDetector


class OCRReader:
    """PaddleOCR-backed text recognition for plate crops."""

    def __init__(
        self,
        ocr_engine: Callable[[np.ndarray], list[PlateCandidate]] | None = None,
        device: str | None = None,
        models_dir: str | Path | None = None,
        offline: bool | None = None,
        det_model_name: str | None = None,
        rec_model_name: str | None = None,
    ) -> None:
        self.ocr_engine = ocr_engine
        self.device = device or os.getenv("IBVAP_ANPR_DEVICE", "cpu")
        self.models_dir = Path(models_dir) if models_dir is not None else None
        self.offline = offline
        self.det_model_name = (det_model_name or os.getenv("IBVAP_ANPR_DET_MODEL") or DEFAULT_DET_MODEL_NAME).strip()
        self.rec_model_name = (rec_model_name or os.getenv("IBVAP_ANPR_REC_MODEL") or DEFAULT_REC_MODEL_NAME).strip()
        self._paddle_ocr: Any = None
        # Task 3: instance-level lock serializing native Paddle predict calls.
        # Deliberately NOT a global singleton: ANPRPipeline instances are
        # per-camera workers and tests inject per-instance ``ocr_engine``
        # fakes — a shared singleton would couple device config and break
        # injection. Lazy construction stays under _PADDLE_INIT_LOCK.
        self._predict_lock = threading.Lock()
        # Transient Paddle failures gate re-init for 30s, then retry. A
        # permanent latch would silently kill ANPR after one bad frame.
        self._paddle_last_error_at: float | None = None
        self._paddle_retry_after_s = 30.0

    @property
    def is_ready(self) -> bool:
        return self._paddle_ocr is not None or self.ocr_engine is not None

    def check_quality(self, crop: np.ndarray) -> float:
        """Compute Laplacian blur variance as a sharpness/quality score."""
        if crop.size == 0 or len(crop.shape) < 2:
            return 0.0
        if len(crop.shape) == 3 and crop.shape[2] == 3:
            gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
        elif len(crop.shape) == 3 and crop.shape[2] == 4:
            gray = cv2.cvtColor(crop, cv2.COLOR_BGRA2GRAY)
        elif len(crop.shape) == 3 and crop.shape[2] == 1:
            gray = crop[:, :, 0]
        else:
            gray = crop
        return float(cv2.Laplacian(gray, cv2.CV_64F).var())

    def recognize(self, plate_crop: np.ndarray) -> list[PlateCandidate]:
        """Recognize characters on a plate crop with quality gating."""
        if plate_crop.size == 0 or len(plate_crop.shape) < 2:
            return []

        quality = self.check_quality(plate_crop)
        if quality < 10.0:
            return []

        if self.ocr_engine is not None:
            return self.ocr_engine(plate_crop)

        if (
            self._paddle_last_error_at is not None
            and (time.monotonic() - self._paddle_last_error_at) < self._paddle_retry_after_s
        ):
            return []

        try:
            with _PADDLE_INIT_LOCK:
                if self._paddle_ocr is None:
                    offline_mode = is_anpr_offline_mode() if self.offline is None else self.offline
                    local_dirs = resolve_local_ocr_model_dirs(
                        self.models_dir,
                        self.det_model_name,
                        self.rec_model_name,
                    )
                    if offline_mode and local_dirs is None:
                        root = self.models_dir or Path(os.getenv("IBVAP_ANPR_MODELS_DIR") or DEFAULT_OCR_MODELS_DIR)
                        logger.warning(
                            "anpr_offline_models_missing",
                            extra={
                                "models_dir": str(root),
                                "det_model": self.det_model_name,
                                "rec_model": self.rec_model_name,
                                "hint": "Run 'uv run python scripts/stage_ocr_models.py' before air-gap deployment.",
                            },
                        )
                        with self._predict_lock:
                            self._paddle_last_error_at = time.monotonic()
                        return []

                    # Skip PaddleX's blocking 8-9s remote model-source ping unless explicitly enabled.
                    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
                    if (
                        local_dirs is not None
                        or offline_mode
                        or (os.environ.get("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK") == "True")
                    ):
                        os.environ["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True"
                        for mod_name in ("paddlex.utils.flags", "paddlex.inference.utils.official_models"):
                            mod = sys.modules.get(mod_name)
                            if mod is not None:
                                with contextlib.suppress(Exception):
                                    mod.__dict__["DISABLE_MODEL_SOURCE_CHECK"] = True

                    from paddleocr import PaddleOCR  # pyright: ignore[reportMissingTypeStubs]

                    is_real_paddle = getattr(PaddleOCR, "__module__", "").startswith("paddleocr")
                    cache_key = (
                        id(PaddleOCR),
                        self.device,
                        self.det_model_name,
                        self.rec_model_name,
                        str(local_dirs[0]) if local_dirs is not None else "",
                        str(local_dirs[1]) if local_dirs is not None else "",
                    )
                    engine_cfg = {"intra_op_num_threads": 2, "inter_op_num_threads": 1}
                    if is_real_paddle and cache_key in _SHARED_PADDLE_CACHE:
                        shared_lock, shared_ocr = _SHARED_PADDLE_CACHE[cache_key]
                        self._predict_lock = shared_lock
                        self._paddle_ocr = shared_ocr
                    elif local_dirs is not None:
                        det_dir, rec_dir = local_dirs
                        paddle_kwargs: dict[str, Any] = {
                            "text_detection_model_name": self.det_model_name,
                            "text_detection_model_dir": str(det_dir),
                            "text_recognition_model_name": self.rec_model_name,
                            "text_recognition_model_dir": str(rec_dir),
                            "engine": "onnxruntime",
                            "device": self.device,
                            "use_doc_orientation_classify": False,
                            "use_doc_unwarping": False,
                            "use_textline_orientation": False,
                        }
                        if is_real_paddle:
                            paddle_kwargs["engine_config"] = engine_cfg
                        self._paddle_ocr = PaddleOCR(**paddle_kwargs)
                        if is_real_paddle:
                            _SHARED_PADDLE_CACHE[cache_key] = (self._predict_lock, self._paddle_ocr)
                    else:
                        paddle_kwargs = {
                            "lang": "en",
                            "engine": "onnxruntime",
                            "device": self.device,
                            "use_doc_orientation_classify": False,
                            "use_doc_unwarping": False,
                            "use_textline_orientation": False,
                        }
                        if is_real_paddle:
                            paddle_kwargs["engine_config"] = engine_cfg
                        self._paddle_ocr = PaddleOCR(**paddle_kwargs)
                        if is_real_paddle:
                            _SHARED_PADDLE_CACHE[cache_key] = (self._predict_lock, self._paddle_ocr)

            with self._predict_lock:
                # Upscale tiny plate crops and add border margin so edge glyphs are not clipped.
                ch, cw = plate_crop.shape[:2]
                if plate_crop.ndim == 2:
                    ocr_img = cv2.cvtColor(plate_crop, cv2.COLOR_GRAY2BGR)
                elif plate_crop.ndim == 3 and plate_crop.shape[2] == 4:
                    ocr_img = cv2.cvtColor(plate_crop, cv2.COLOR_BGRA2BGR)
                elif plate_crop.ndim == 3 and plate_crop.shape[2] == 1:
                    ocr_img = cv2.cvtColor(plate_crop[:, :, 0], cv2.COLOR_GRAY2BGR)
                else:
                    ocr_img = plate_crop
                if ch < 64 and ch > 0 and cw > 0:
                    scale = min(3.0, 64.0 / ch)
                    ocr_img = cv2.resize(
                        ocr_img,
                        (max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))),
                        interpolation=cv2.INTER_CUBIC,
                    )
                elif max(ch, cw) > 480:
                    scale = 480.0 / float(max(ch, cw))
                    ocr_img = cv2.resize(
                        ocr_img,
                        (max(1, int(round(cw * scale))), max(1, int(round(ch * scale)))),
                        interpolation=cv2.INTER_AREA,
                    )
                pad = max(8, int(round(ocr_img.shape[0] * 0.14)))
                border_val = [int(v) for v in np.median(ocr_img[0, :, :], axis=0)]
                ocr_img = cv2.copyMakeBorder(
                    ocr_img,
                    pad,
                    pad,
                    pad,
                    pad,
                    cv2.BORDER_CONSTANT,
                    value=border_val,
                )

                results = self._paddle_ocr.predict(input=ocr_img)
                candidates: list[PlateCandidate] = []
                oh, ow = ocr_img.shape[:2]
                for result in results:
                    if isinstance(result, Mapping):
                        data = cast("Mapping[str, Any]", result)
                    else:
                        json_value = getattr(result, "json", None)
                        parsed: Any = json_value() if callable(json_value) else json_value
                        if not isinstance(parsed, Mapping):
                            continue
                        data = cast("Mapping[str, Any]", parsed)
                    texts = data.get("rec_texts", [])
                    scores = data.get("rec_scores", [])
                    boxes = data.get("rec_boxes", [])
                    raw_items: list[tuple[str, float, tuple[float, float, float, float]]] = []
                    for index, text in enumerate(texts):
                        norm = normalize_plate(str(text))
                        if not norm:
                            continue
                        confidence = float(scores[index]) if index < len(scores) else 0.0
                        if confidence <= 0.15:
                            continue
                        box = boxes[index] if index < len(boxes) else None
                        bbox_norm = self._normalize_box(box, ow, oh)
                        raw_items.append((norm, confidence, bbox_norm))
                        candidates.append(PlateCandidate(norm, confidence, quality, bbox_norm))

                    # Merge stacked 2-line plates (e.g., 2-row motorcycle / US / EU plates)
                    if len(raw_items) >= 2:
                        sorted_items = sorted(raw_items, key=lambda it: (it[2][1] + it[2][3]) * 0.5)
                        for idx_a in range(len(sorted_items) - 1):
                            t1, c1, b1 = sorted_items[idx_a]
                            t2, c2, b2 = sorted_items[idx_a + 1]
                            x_overlap = min(b1[2], b2[2]) - max(b1[0], b2[0])
                            min_w = max(1e-4, min(b1[2] - b1[0], b2[2] - b2[0]))
                            h_avg = max(1e-4, 0.5 * ((b1[3] - b1[1]) + (b2[3] - b2[1])))
                            y_gap = b2[1] - b1[3]
                            merged = t1 + t2
                            if (
                                len(t1) >= 2
                                and len(t2) >= 2
                                and 5 <= len(merged) <= 10
                                and (x_overlap / min_w) >= 0.35
                                and -0.3 * h_avg <= y_gap <= 1.2 * h_avg
                                and min(c1, c2) >= 0.60
                                and any(ch_c.isdigit() for ch_c in merged)
                            ):
                                union_box = (
                                    min(b1[0], b2[0]),
                                    min(b1[1], b2[1]),
                                    max(b1[2], b2[2]),
                                    max(b1[3], b2[3]),
                                )
                                candidates.append(PlateCandidate(merged, min(c1, c2), quality, union_box))
                return candidates
        except Exception as e:
            logger.warning("paddle_ocr_failed", extra={"error": str(e)[:200]})
            with self._predict_lock:
                failed_ocr = self._paddle_ocr
                self._paddle_ocr = None
                self._paddle_last_error_at = time.monotonic()
            for key, (_, cached_ocr) in list(_SHARED_PADDLE_CACHE.items()):
                if cached_ocr is failed_ocr:
                    _SHARED_PADDLE_CACHE.pop(key, None)
            return []

    @staticmethod
    def _normalize_box(box: Any, width: int, height: int) -> tuple[float, float, float, float]:
        if box is None or width <= 0 or height <= 0:
            return (0.0, 0.0, 1.0, 1.0)
        coords = np.asarray(box).reshape(-1, 2)
        if len(coords) < 2:
            return (0.0, 0.0, 1.0, 1.0)
        x1, y1 = coords.min(axis=0)
        x2, y2 = coords.max(axis=0)
        return (
            max(0.0, min(1.0, float(x1) / width)),
            max(0.0, min(1.0, float(y1) / height)),
            max(0.0, min(1.0, float(x2) / width)),
            max(0.0, min(1.0, float(y2) / height)),
        )


OCRStub = OCRReader


class ANPRPipeline:
    """Full ANPR Pipeline: plate detection + character OCR + temporal consensus."""

    def __init__(
        self,
        detector: PlateDetector | None = None,
        ocr: OCRReader | None = None,
        max_history_tracks: int = 512,
    ) -> None:
        self.detector = detector or PlateDetector()
        self.ocr = ocr or OCRReader()
        self.max_history_tracks = max_history_tracks
        self._lock = threading.Lock()
        # Votes keyed by (stream_epoch, vehicle_id): tracker IDs restart at 1
        # on every epoch, so unscoped history would let a dead vehicle's votes
        # decide a new vehicle's plate.
        self._history: dict[tuple[int, int], list[str]] = {}
        # Tracks last active monotonic timestamp for LRU and staleness eviction
        self._last_active: dict[tuple[int, int], float] = {}

    def warmup(self) -> None:
        """Wake plate detection before the feed starts passing frames.

        Runs the morphological detector once (milliseconds, pure OpenCV).
        The OCR engine is deliberately NOT warmed here: PaddleOCR
        construction is seconds-heavy, per-worker, and can hard-crash the
        process on broken CUDA installs (observed 0xc0000139 under pytest
        when warmed from worker threads). It stays lazy behind the retry
        gate; concurrent first-use construction is serialized below.
        """
        with contextlib.suppress(Exception):
            self.detector.detect(np.zeros((120, 160, 3), dtype=np.uint8))

    @staticmethod
    def _remap_box(
        inner: tuple[float, float, float, float],
        ox1: int,
        oy1: int,
        ox2: int,
        oy2: int,
        w: int,
        h: int,
    ) -> tuple[float, float, float, float]:
        """Map a plate-relative normalized box into vehicle-crop normalized coords."""
        ow = ox2 - ox1
        oh = oy2 - oy1
        return (
            max(0.0, min(1.0, (ox1 + inner[0] * ow) / w)),
            max(0.0, min(1.0, (oy1 + inner[1] * oh) / h)),
            max(0.0, min(1.0, (ox1 + inner[2] * ow) / w)),
            max(0.0, min(1.0, (oy1 + inner[3] * oh) / h)),
        )

    def consensus_for(self, vehicle_id: int, text: str, stream_epoch: int = 0) -> str:
        """Maintain sliding window of last 10 reads and return majority vote consensus."""
        with self._lock:
            for k in list(self._history):
                if k[0] != stream_epoch:
                    self._history.pop(k, None)
                    self._last_active.pop(k, None)
            val = normalize_plate(text) or text
            key = (stream_epoch, vehicle_id)
            hist = self._history.setdefault(key, [])
            hist.append(val)
            if len(hist) > 10:
                hist.pop(0)
            self._last_active[key] = time.monotonic()

            # Enforce bounded history capacity (O(1) oldest eviction)
            if len(self._history) > self.max_history_tracks:
                oldest_key = next(iter(self._history))
                if oldest_key != key:
                    self._history.pop(oldest_key, None)
                    self._last_active.pop(oldest_key, None)

            if len(hist) == 1:
                return val
            return Counter(hist).most_common(1)[0][0] if hist else val

    def evict_dead_tracks(
        self,
        active_track_ids: set[int] | list[int] | None = None,
        stream_epoch: int = 0,
        grace_period_s: float = 2.0,
    ) -> int:
        """Evict vote history for tracks that are no longer active in the tracker.

        A small grace period (e.g. 2s) allows in-flight asynchronous OCR futures
        to complete and vote before the track history is removed.
        Returns number of evicted tracks.
        """
        now = time.monotonic()
        active_set = set(active_track_ids) if active_track_ids is not None else None
        evicted = 0
        with self._lock:
            for key in list(self._history.keys()):
                ep, tid = key
                if ep != stream_epoch:
                    self._history.pop(key, None)
                    self._last_active.pop(key, None)
                    evicted += 1
                elif active_set is not None and tid not in active_set:
                    last_ts = self._last_active.get(key, 0.0)
                    if (now - last_ts) >= grace_period_s:
                        self._history.pop(key, None)
                        self._last_active.pop(key, None)
                        evicted += 1
        return evicted

    def votes_for(self, vehicle_id: int, text: str, stream_epoch: int = 0) -> int:
        """Agreeing votes for text in the current epoch window."""
        with self._lock:
            return self._history.get((stream_epoch, vehicle_id), []).count(text)

    @staticmethod
    def _score_plate_candidate(text: str, confidence: float, quality: float) -> float:
        """Rank OCR strings so real alphanumeric plates outscore vehicle brand decals/noise."""
        has_alpha = any(c.isalpha() for c in text)
        has_digit = any(c.isdigit() for c in text)
        length = len(text)
        score = float(confidence)
        if has_alpha and has_digit:
            score += 0.35
        elif has_digit:
            score -= 0.10
        else:
            # Pure letters (e.g., IVECO, VOLVO, WESTOL, COOPER) are almost always decals
            score -= 0.45

        if has_digit and 5 <= length <= 9:
            score += 0.12
        elif length > 10:
            score -= 0.15

        if quality >= 30.0:
            score += 0.02
        return score

    def process_vehicle_crop(
        self,
        vehicle_crop: np.ndarray,
        vehicle_id: int,
        stream_epoch: int = 0,
        plate_boxes: list[tuple[float, float, float, float]] | None = None,
    ) -> PlateResult | None:
        """Localize plate, extract candidates, score quality, and calculate consensus."""
        if vehicle_crop.size == 0 or len(vehicle_crop.shape) < 2:
            return None

        h, w = vehicle_crop.shape[:2]
        boxes = plate_boxes if plate_boxes is not None else self.detector.detect(vehicle_crop)
        candidates: list[PlateCandidate] = []
        best_early_score = 0.0

        if boxes:
            # Top 2 ranked contour candidates capture genuine plates without
            # burning multi-core CPU OCR on 6 noise crops per vehicle.
            for box in boxes[:2]:
                x1_n, y1_n, x2_n, y2_n = box
                bw_n = max(1e-4, x2_n - x1_n)
                bh_n = max(1e-4, y2_n - y1_n)
                # Slight margin expansion preserves first/last plate characters from tight contour edges
                x1_pad = max(0.0, x1_n - 0.10 * bw_n)
                y1_pad = max(0.0, y1_n - 0.14 * bh_n)
                x2_pad = min(1.0, x2_n + 0.10 * bw_n)
                y2_pad = min(1.0, y2_n + 0.14 * bh_n)
                bx1 = max(0, int(round(x1_pad * w)))
                by1 = max(0, int(round(y1_pad * h)))
                bx2 = min(w, int(round(x2_pad * w)))
                by2 = min(h, int(round(y2_pad * h)))

                if bx2 <= bx1 or by2 <= by1:
                    continue

                plate_crop = vehicle_crop[by1:by2, bx1:bx2]
                cands = self.ocr.recognize(plate_crop)
                for cand in cands:
                    cand_box = self._remap_box(cand.bbox_norm, bx1, by1, bx2, by2, w, h)
                    candidates.append(
                        PlateCandidate(
                            text=cand.text,
                            confidence=cand.confidence,
                            quality=cand.quality,
                            bbox_norm=cand_box,
                        )
                    )
                    norm_c = normalize_plate(cand.text)
                    if len(norm_c) >= 5 and any(ch.isdigit() for ch in norm_c) and any(ch.isalpha() for ch in norm_c):
                        best_early_score = max(best_early_score, cand.confidence)
                if best_early_score >= 0.90:
                    break
        # No detector boxes -> no result. The old blind center-crop fallback
        # OCR'd bumper/grille texture into hallucinated plates.

        valid_cands: list[tuple[float, PlateCandidate, str]] = []
        for c in candidates:
            norm_text = normalize_plate(c.text)
            if len(norm_text) < 4:
                continue
            rank_score = self._score_plate_candidate(norm_text, c.confidence, c.quality)
            if rank_score < 0.70:
                continue
            valid_cands.append((rank_score, c, norm_text))

        if not valid_cands:
            return None

        _, best_cand, best_text = max(valid_cands, key=lambda item: (item[0], item[1].confidence, item[1].quality))
        consensus_text = self.consensus_for(vehicle_id, best_text, stream_epoch=stream_epoch)
        # No single-sample lock: report only with >= 2 agreeing votes.
        consensus = consensus_text if self.votes_for(vehicle_id, consensus_text, stream_epoch) >= 2 else None

        return PlateResult(
            plate_text=best_text,
            candidates=candidates,
            consensus=consensus,
            quality=best_cand.quality,
        )


@dataclass
class PlateSighting:
    id: str
    camera_id: str
    plate_text: str
    confidence: float
    vehicle_class: str
    timestamp: float
    sight_count: int = 1
    bbox_norm: tuple[float, float, float, float] | None = None


class SightingsStore:
    """Thread-safe in-memory LRU store for historical license plate captures."""

    def __init__(self, max_sightings: int = 5000) -> None:
        self.max_sightings = max_sightings
        self._sightings: list[PlateSighting] = []
        self._lock = threading.Lock()
        self._recent_index: dict[tuple[str, str], PlateSighting] = {}

    def record_sighting(
        self,
        camera_id: str,
        plate_text: str,
        confidence: float,
        vehicle_class: str,
        timestamp: float | None = None,
        bbox_norm: tuple[float, float, float, float] | None = None,
    ) -> PlateSighting:
        ts = time.time() if timestamp is None else timestamp
        norm_plate = normalize_plate(plate_text)
        key = (camera_id, norm_plate)
        with self._lock:
            existing = self._recent_index.get(key)
            if existing and (ts - existing.timestamp) < 30.0:
                existing.sight_count += 1
                existing.timestamp = ts
                existing.confidence = max(existing.confidence, confidence)
                return existing

            sighting = PlateSighting(
                id=str(uuid.uuid4()),
                camera_id=camera_id,
                plate_text=norm_plate,
                confidence=confidence,
                vehicle_class=vehicle_class,
                timestamp=ts,
                bbox_norm=bbox_norm,
            )
            self._sightings.append(sighting)
            self._recent_index[key] = sighting
            if len(self._sightings) > self.max_sightings:
                old = self._sightings.pop(0)
                old_key = (old.camera_id, old.plate_text)
                if self._recent_index.get(old_key) is old:
                    self._recent_index.pop(old_key, None)
            return sighting

    def query_sightings(
        self,
        plate_prefix: str | None = None,
        camera_id: str | None = None,
        limit: int = 50,
    ) -> list[PlateSighting]:
        with self._lock:
            results = list(self._sightings)
        if camera_id:
            results = [s for s in results if s.camera_id == camera_id]
        if plate_prefix:
            prefix_norm = normalize_plate(plate_prefix)
            results = [s for s in results if prefix_norm in s.plate_text]
        results.sort(key=lambda s: s.timestamp, reverse=True)
        return results[:limit]


_global_sightings_store: SightingsStore | None = None
_SIGHTINGS_LOCK = threading.Lock()


def get_sightings_store() -> SightingsStore:
    global _global_sightings_store
    if _global_sightings_store is None:
        with _SIGHTINGS_LOCK:
            if _global_sightings_store is None:
                _global_sightings_store = SightingsStore()
    return _global_sightings_store
