"""Face stuff - YuNet finds faces, SFace turns them into embeddings.

Both from OpenCV Zoo so no extra downloads. Quality gate drops blurry /
bad-light faces before matching. Matching itself goes against the watchlist
store (cosine distance), not done here.
"""

from __future__ import annotations

import math
import os
import pathlib
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import cv2
import numpy as np
import onnxruntime as ort  # pyright: ignore[reportMissingTypeStubs]

from ibvap.config import AppConfig, Settings
from ibvap.core.onnx_utils import (
    build_session_options,
    prepare_cached_ort_model,
    runtime_from_active_providers,
    select_ort_providers,
    setup_static_iobinding,
)
from ibvap.models import Base  # noqa: F401  # pyright: ignore[reportUnusedImport] - ensure DB import side-effect


@dataclass(frozen=True)
class FaceQuality:
    blur: float
    pose_yaw: float
    occlusion: float
    illumination: float
    passed: bool
    geometry_valid: bool = True


@dataclass(frozen=True)
class FaceDetection:
    bbox_norm: tuple[float, float, float, float]
    confidence: float
    quality: FaceQuality
    landmarks: list[tuple[float, float]] | None
    raw_row: np.ndarray | None = None


def _pt_line_distance(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    """Perpendicular distance from point (px, py) to line segment (ax, ay)-(bx, by)."""
    line_len = math.hypot(bx - ax, by - ay)
    if line_len < 1e-6:
        return math.hypot(px - ax, py - ay)
    return abs((by - ay) * px - (bx - ax) * py + bx * ay - by * ax) / line_len


class FaceQualityAssessment:
    """Rigorous face quality and landmark geometry assessment engine."""

    @staticmethod
    def validate_geometry(
        fw: float,
        fh: float,
        landmarks: list[tuple[float, float]] | None,
        min_size: float = 24.0,
    ) -> bool:
        """Validate 5-point facial landmarks for plausible human facial geometry.

        OpenCV Zoo YuNet landmark ordering:
          0: right eye (re)
          1: left eye (le)
          2: nose tip (nt)
          3: right mouth corner (rm)
          4: left mouth corner (lm)
        """
        if fw < min_size or fh < min_size:
            return False

        aspect_ratio = fw / max(1e-5, fh)
        if aspect_ratio < 0.42 or aspect_ratio > 1.60:
            return False

        if not landmarks or len(landmarks) != 5:
            return False

        re_x, re_y = landmarks[0]
        le_x, le_y = landmarks[1]
        nt_x, nt_y = landmarks[2]
        rm_x, rm_y = landmarks[3]
        lm_x, lm_y = landmarks[4]

        # 1. Landmark ordering & non-inversion check
        if re_x >= le_x or rm_x >= lm_x:
            return False

        # 2. Inter-ocular distance & mouth width
        eye_dist = math.hypot(le_x - re_x, le_y - re_y)
        if eye_dist < 6.0:
            return False
        ratio_eyes = eye_dist / fw
        if ratio_eyes < 0.16 or ratio_eyes > 0.82:
            return False

        mouth_dist = math.hypot(lm_x - rm_x, lm_y - rm_y)
        if mouth_dist < 4.0:
            return False
        ratio_mouth = mouth_dist / fw
        if ratio_mouth < 0.10 or ratio_mouth > 0.85:
            return False

        # 3. Eye tilt (roll angle check)
        eye_tilt = abs(le_y - re_y) / eye_dist
        if eye_tilt > 0.70:
            return False

        # 4. Vertical anatomy ordering
        eye_mid_y = (re_y + le_y) / 2.0
        mouth_mid_y = (rm_y + lm_y) / 2.0
        v_dist = mouth_mid_y - eye_mid_y
        if v_dist < 6.0:
            return False

        # Nose tip must be vertically between eye line and mouth line
        if nt_y < eye_mid_y - 0.05 * fh or nt_y > mouth_mid_y + 0.05 * fh:
            return False

        nose_v_ratio = (nt_y - eye_mid_y) / max(1e-5, v_dist)
        if nose_v_ratio < 0.12 or nose_v_ratio > 0.88:
            return False

        # 5. Eye-Nose-Mouth vertical aspect ratio
        enm_aspect = v_dist / max(1e-5, eye_dist)
        if enm_aspect < 0.35 or enm_aspect > 2.40:
            return False

        # 6. Non-degenerate triangular area (Gauss shoelace formula)
        # Area of eye-nose triangle (re, le, nt)
        area_eye_nose = 0.5 * abs(re_x * (le_y - nt_y) + le_x * (nt_y - re_y) + nt_x * (re_y - le_y))
        norm_area_en = area_eye_nose / (fw * fh)
        if norm_area_en < 0.010:
            return False

        # Area of nose-mouth triangle (nt, rm, lm)
        area_nose_mouth = 0.5 * abs(nt_x * (rm_y - lm_y) + rm_x * (lm_y - nt_y) + lm_x * (nt_y - rm_y))
        norm_area_nm = area_nose_mouth / (fw * fh)
        if norm_area_nm < 0.008:
            return False

        # 7. Collinearity check: lateral landmarks on near-frontal faces
        if eye_tilt < 0.15:
            d_r = _pt_line_distance(nt_x, nt_y, re_x, re_y, rm_x, rm_y) / fw
            d_l = _pt_line_distance(nt_x, nt_y, le_x, le_y, lm_x, lm_y) / fw
            if d_r < 0.015 and d_l < 0.015:
                return False

        return True

    @classmethod
    def assess(
        cls,
        crop: np.ndarray,
        fw: float,
        fh: float,
        landmarks: list[tuple[float, float]] | None,
        conf: float,
        conf_threshold: float = 0.45,
        min_size: float = 24.0,
    ) -> FaceQuality:
        """Assess facial quality including landmark geometry, blur, and illumination."""
        if crop.size > 0:
            if crop.ndim == 3 and crop.shape[2] == 4:
                gray_crop = cv2.cvtColor(crop, cv2.COLOR_BGRA2GRAY)
            elif crop.ndim == 3 and crop.shape[2] == 3:
                gray_crop = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
            else:
                gray_crop = crop
            blur = float(cv2.Laplacian(gray_crop, cv2.CV_64F).var())
            illumination = float(np.mean(gray_crop))
        else:
            blur = 0.0
            illumination = 0.0

        if landmarks and len(landmarks) >= 3:
            re_x, le_x, nt_x = landmarks[0][0], landmarks[1][0], landmarks[2][0]
            eye_dist = abs(le_x - re_x)
            eye_mid = (re_x + le_x) / 2.0
            pose_yaw = float((nt_x - eye_mid) / (eye_dist + 1e-6) * 90.0) if eye_dist > 0 else 0.0
        else:
            pose_yaw = 0.0

        geometry_valid = cls.validate_geometry(fw, fh, landmarks, min_size=min_size)
        passed = bool(geometry_valid and blur >= 10.0 and 15.0 <= illumination <= 245.0 and conf >= conf_threshold)

        return FaceQuality(
            blur=blur,
            pose_yaw=pose_yaw,
            occlusion=0.0,
            illumination=illumination,
            passed=passed,
            geometry_valid=geometry_valid,
        )


def validate_facial_geometry(
    fw: float,
    fh: float,
    landmarks: list[tuple[float, float]] | None,
    min_size: float = 24.0,
) -> bool:
    """Validate 5-point facial landmarks for plausible human facial geometry."""
    return FaceQualityAssessment.validate_geometry(fw, fh, landmarks, min_size=min_size)


def check_identity_gate_passed(settings: Settings | AppConfig | Any | None = None) -> bool:
    """Verify whether face identity recognition is legally and administratively authorized."""
    if isinstance(settings, AppConfig):
        if settings.enable_face_identity:
            return True
    elif isinstance(settings, Settings):
        if settings.app.enable_face_identity:
            return True
    elif settings is not None:
        # Duck-typed config carrier: same outcome as the legacy hasattr chain.
        if getattr(settings, "enable_face_identity", False):
            return True
        if getattr(getattr(settings, "app", None), "enable_face_identity", False):
            return True

    for env_key in ("IBVAP_ENABLE_FACE_IDENTITY", "IBVAP_APP__ENABLE_FACE_IDENTITY"):
        val = os.getenv(env_key, "").strip().lower()
        if val in ("1", "true", "yes", "on"):
            return True

    return False


def _build_yunet_anchors(size: int = 640) -> tuple[tuple[int, np.ndarray], ...]:
    anchors: list[tuple[int, np.ndarray]] = []
    for stride in (8, 16, 32):
        cells = size // stride
        yy, xx = np.mgrid[0:cells, 0:cells].astype(np.float32)
        grid = np.stack((xx.ravel(), yy.ravel()), axis=1)
        anchors.append((stride, grid))
    return tuple(anchors)


class FaceDetector:
    """YuNet-backed face detector (OpenCV Zoo) with ONNX Runtime acceleration.

    Performs dynamic input sizing / native-resolution tiling, bounding box
    normalization, 5-point landmark extraction, and quality scoring.
    """

    _YUNET_TILE: int = 640
    _YUNET_ANCHORS: tuple[tuple[int, np.ndarray], ...] = _build_yunet_anchors(640)
    _YUNET_NMS_THRESH: float = 0.3
    _YUNET_TOP_K: int = 5000

    def __init__(
        self,
        model_path: str = "models/face_detection_yunet_2023mar.onnx",
        conf_threshold: float = 0.45,
    ) -> None:
        self.model_path = model_path
        self.conf_threshold = conf_threshold
        self._detector: cv2.FaceDetectorYN | None = None
        self._native_cv_detector: cv2.FaceDetectorYN | None = None
        self._ort_session: Any = None
        self._ort_input_name: str = ""
        self._ort_output_names: list[str] = []
        self._ort_runtime: str = "cpu"
        self._ort_blob: np.ndarray | None = None
        self._lock = threading.Lock()
        self._last_input_size: tuple[int, int] | None = None

        p = pathlib.Path(model_path)
        if p.exists() and hasattr(cv2, "FaceDetectorYN"):
            cv_utils: Any = getattr(cv2, "utils", None)
            cv_log: Any = getattr(cv_utils, "logging", None)
            if cv_log is not None:
                cv_log.setLogLevel(cv_log.LOG_LEVEL_ERROR)
            try:
                backend = cv2.dnn.DNN_BACKEND_OPENCV
                use_opencl = (
                    os.getenv("IBVAP_YUNET_OPENCL", "").strip().lower() in ("1", "true", "yes", "on")
                    and cv2.ocl.haveOpenCL()
                )
                target = cv2.dnn.DNN_TARGET_OPENCL if use_opencl else cv2.dnn.DNN_TARGET_CPU
                self._detector = cv2.FaceDetectorYN.create(
                    str(p),
                    "",
                    (320, 320),
                    score_threshold=conf_threshold,
                    nms_threshold=0.3,
                    top_k=5000,
                    backend_id=backend,
                    target_id=target,
                )
            except Exception:
                try:
                    self._detector = cv2.FaceDetectorYN.create(
                        str(p),
                        "",
                        (320, 320),
                        score_threshold=conf_threshold,
                        nms_threshold=0.3,
                        top_k=5000,
                    )
                except Exception:
                    self._detector = None
            self._native_cv_detector = self._detector

            # Initialize ONNX Runtime session (FP32 DirectML: 2.3ms vs OpenCV CPU 19.5ms;
            # CPU ORT 8T: 5.1ms vs OpenCV CPU 20.5ms — bit-identical native output).
            try:
                ort_mod: Any = ort
                sess_opts = build_session_options()
                chosen, prov_opts, _ = select_ort_providers()
                sess: Any = ort_mod.InferenceSession(
                    str(p),
                    sess_options=sess_opts,
                    providers=chosen,
                    provider_options=prov_opts,
                )
                self._ort_session = sess
                self._ort_input_name = str(sess.get_inputs()[0].name)
                self._ort_output_names = [str(o.name) for o in sess.get_outputs()]
                self._ort_runtime = runtime_from_active_providers([str(pr) for pr in sess.get_providers()])
                self._ort_blob = np.zeros((1, 3, self._YUNET_TILE, self._YUNET_TILE), dtype=np.float32)
            except Exception:
                self._ort_session = None

    @property
    def _safe_lock(self) -> threading.Lock:
        lock: threading.Lock | None = getattr(self, "_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._lock = lock
        return lock

    def _run_ort_tile(
        self,
        tile_bgr: np.ndarray,
        ox: int,
        oy: int,
        conf_threshold: float,
    ) -> tuple[list[np.ndarray], list[np.ndarray], list[np.ndarray]]:
        sess = self._ort_session
        blob = self._ort_blob
        if sess is None or blob is None:
            return [], [], []
        th, tw = tile_bgr.shape[:2]
        if tw <= 0 or th <= 0:
            return [], [], []

        if th < self._YUNET_TILE:
            blob[0, :, th:, :] = 0.0
        if tw < self._YUNET_TILE:
            blob[0, :, :th, tw:] = 0.0
        blob[0, :, :th, :tw] = tile_bgr.transpose(2, 0, 1)
        outs: list[np.ndarray] = sess.run(self._ort_output_names, {self._ort_input_name: blob})

        boxes_l: list[np.ndarray] = []
        scores_l: list[np.ndarray] = []
        kps_l: list[np.ndarray] = []
        for idx, (stride, anchors) in enumerate(self._YUNET_ANCHORS):
            cls = outs[idx][0][:, 0]
            obj = outs[idx + 3][0][:, 0]
            sc = np.sqrt(np.clip(cls, 0.0, 1.0) * np.clip(obj, 0.0, 1.0))
            mask = sc >= conf_threshold
            if not np.any(mask):
                continue
            grid = anchors[mask]
            loc = outs[idx + 6][0][mask]
            cx = (grid[:, 0] + loc[:, 0]) * stride
            cy = (grid[:, 1] + loc[:, 1]) * stride
            in_tile = (cx < tw) & (cy < th)
            if not np.any(in_tile):
                continue

            loc = loc[in_tile]
            cx = cx[in_tile]
            cy = cy[in_tile]
            grid = grid[in_tile]
            bw = np.exp(loc[:, 2]) * stride
            bh = np.exp(loc[:, 3]) * stride
            kp_raw = outs[idx + 9][0][mask][in_tile].reshape(-1, 5, 2)
            kp_xy = (grid[:, None, :] + kp_raw) * stride
            if ox or oy:
                cx = cx + ox
                cy = cy + oy
                kp_xy[..., 0] += ox
                kp_xy[..., 1] += oy

            boxes_l.append(np.stack((cx - 0.5 * bw, cy - 0.5 * bh, bw, bh), axis=1))
            scores_l.append(sc[mask][in_tile])
            kps_l.append(kp_xy)

        return boxes_l, scores_l, kps_l

    @staticmethod
    def _plan_tile_axis(length: int, tile: int = 640, stride: int = 512) -> list[int]:
        if length <= tile:
            return [0]
        coords = list(range(0, max(1, length - tile + stride - 1), stride))
        if coords[-1] + tile < length:
            coords.append(length - tile)
        return sorted({min(c, max(0, length - tile)) for c in coords})

    @classmethod
    def _plan_roi_windows(
        cls,
        fw: int,
        fh: int,
        person_boxes_norm: Sequence[tuple[float, float, float, float]],
    ) -> list[tuple[int, int, int, int]]:
        """Build minimal native-resolution <=640x640 windows covering detected persons."""
        tile = cls._YUNET_TILE
        windows: list[list[int]] = []
        for x1n, y1n, x2n, y2n in person_boxes_norm:
            px1 = max(0, int(math.floor(x1n * fw)) - 16)
            py1 = max(0, int(math.floor(y1n * fh)) - 16)
            px2 = min(fw, int(math.ceil(x2n * fw)) + 16)
            py2 = min(fh, int(math.ceil(y2n * fh)) + 16)
            if px2 - px1 < 24 or py2 - py1 < 24:
                continue
            for y0 in range(py1, py2, 512):
                wy0 = min(y0, max(0, fh - tile)) if (py2 - y0) > tile else y0
                wy1 = min(fh, wy0 + tile)
                if py2 - wy0 <= tile:
                    # End-aligned to cover person box bottom cleanly inside single tile
                    wy1 = min(fh, py2)
                    wy0 = max(0, wy1 - tile) if wy1 - py1 <= tile else y0
                for x0 in range(px1, px2, 512):
                    wx0 = min(x0, max(0, fw - tile)) if (px2 - x0) > tile else x0
                    wx1 = min(fw, wx0 + tile)
                    if px2 - wx0 <= tile:
                        wx1 = min(fw, px2)
                        wx0 = max(0, wx1 - tile) if wx1 - px1 <= tile else x0
                    merged = False
                    for win in windows:
                        ux0 = min(win[0], wx0)
                        uy0 = min(win[1], wy0)
                        ux1 = max(win[2], wx1)
                        uy1 = max(win[3], wy1)
                        if (ux1 - ux0) <= tile and (uy1 - uy0) <= tile:
                            win[0], win[1], win[2], win[3] = ux0, uy0, ux1, uy1
                            merged = True
                            break
                    if not merged:
                        windows.append([wx0, wy0, wx1, wy1])
                    if wx1 >= px2:
                        break
                if wy1 >= py2:
                    break
        return [(w[0], w[1], w[2], w[3]) for w in windows]

    def _detect_ort(
        self,
        frame: np.ndarray,
        person_boxes_norm: Sequence[tuple[float, float, float, float]] | None = None,
    ) -> list[np.ndarray]:
        fh, fw = frame.shape[:2]
        conf_threshold = self.conf_threshold
        boxes_l: list[np.ndarray] = []
        scores_l: list[np.ndarray] = []
        kps_l: list[np.ndarray] = []

        if fw <= self._YUNET_TILE and fh <= self._YUNET_TILE:
            with self._safe_lock:
                boxes_l, scores_l, kps_l = self._run_ort_tile(frame, 0, 0, conf_threshold)
        else:
            full_xs = self._plan_tile_axis(fw, self._YUNET_TILE, 512)
            full_ys = self._plan_tile_axis(fh, self._YUNET_TILE, 512)
            windows: list[tuple[int, int, int, int]] | None = None
            if person_boxes_norm:
                roi_wins = self._plan_roi_windows(fw, fh, person_boxes_norm)
                if 0 < len(roi_wins) < len(full_xs) * len(full_ys):
                    windows = roi_wins
            if windows is None:
                windows = [
                    (x0, y0, min(fw, x0 + self._YUNET_TILE), min(fh, y0 + self._YUNET_TILE))
                    for y0 in full_ys
                    for x0 in full_xs
                ]
            with self._safe_lock:
                for x0, y0, x1, y1 in windows:
                    b, s, k = self._run_ort_tile(frame[y0:y1, x0:x1], x0, y0, conf_threshold)
                    if b:
                        boxes_l.extend(b)
                        scores_l.extend(s)
                        kps_l.extend(k)

        if not boxes_l:
            return []
        boxes = np.concatenate(boxes_l, axis=0)
        scores = np.concatenate(scores_l, axis=0)
        kps = np.concatenate(kps_l, axis=0)
        idxs = cv2.dnn.NMSBoxes(
            boxes.tolist(),
            scores.tolist(),
            conf_threshold,
            self._YUNET_NMS_THRESH,
            top_k=self._YUNET_TOP_K,
        )
        rows: list[np.ndarray] = []
        for idx in np.asarray(idxs, dtype=np.intp).ravel():
            i = int(idx)
            kp_flat = kps[i].ravel()
            rows.append(
                np.array(
                    [
                        boxes[i, 0],
                        boxes[i, 1],
                        boxes[i, 2],
                        boxes[i, 3],
                        kp_flat[0],
                        kp_flat[1],
                        kp_flat[2],
                        kp_flat[3],
                        kp_flat[4],
                        kp_flat[5],
                        kp_flat[6],
                        kp_flat[7],
                        kp_flat[8],
                        kp_flat[9],
                        scores[i],
                    ],
                    dtype=np.float32,
                )
            )
        return rows

    def _build_face_detections(
        self,
        frame: np.ndarray,
        w: int,
        h: int,
        faces: Any,
    ) -> list[FaceDetection]:
        results: list[FaceDetection] = []
        conf_threshold = self.conf_threshold
        for face in faces:
            x, y, fw, fh = float(face[0]), float(face[1]), float(face[2]), float(face[3])
            conf = float(face[14])
            if not all(math.isfinite(val) for val in (x, y, fw, fh, conf)):
                continue

            x1 = min(max(x / w, 0.0), 1.0)
            y1 = min(max(y / h, 0.0), 1.0)
            x2 = min(max((x + fw) / w, 0.0), 1.0)
            y2 = min(max((y + fh) / h, 0.0), 1.0)
            if x2 <= x1 or y2 <= y1:
                continue
            bbox_norm = (float(x1), float(y1), float(x2), float(y2))

            landmarks: list[tuple[float, float]] = [(float(face[4 + 2 * j]), float(face[5 + 2 * j])) for j in range(5)]
            if not all(math.isfinite(lx) and math.isfinite(ly) for lx, ly in landmarks):
                continue

            px1 = max(0, int(round(x)))
            py1 = max(0, int(round(y)))
            px2 = min(w, int(round(x + fw)))
            py2 = min(h, int(round(y + fh)))

            crop = frame[py1:py2, px1:px2] if px2 > px1 and py2 > py1 else np.empty((0, 0, 3), dtype=np.uint8)

            quality = FaceQualityAssessment.assess(
                crop=crop,
                fw=fw,
                fh=fh,
                landmarks=landmarks,
                conf=conf,
                conf_threshold=conf_threshold,
            )

            results.append(
                FaceDetection(
                    bbox_norm=bbox_norm,
                    confidence=conf,
                    quality=quality,
                    landmarks=landmarks,
                    raw_row=np.asarray(face, dtype=np.float32).copy(),
                )
            )

        return results

    def detect(self, frame: np.ndarray) -> list[FaceDetection]:
        """Detect faces in frame and return normalized bounding boxes and quality metrics."""
        return self.detect_with_rois(frame, person_boxes_norm=None)

    def detect_with_rois(
        self,
        frame: np.ndarray,
        person_boxes_norm: Sequence[tuple[float, float, float, float]] | None = None,
    ) -> list[FaceDetection]:
        """Detect faces at native resolution, optionally scoped to person ROI windows on >640px frames."""
        if getattr(self, "_detector", None) is None or frame.size == 0:
            return []

        h, w = frame.shape[:2]
        if h <= 0 or w <= 0:
            return []

        native_cv = getattr(self, "_native_cv_detector", None)
        ort_sess = getattr(self, "_ort_session", None)
        if ort_sess is not None and native_cv is not None and self._detector is native_cv:
            try:
                rows = self._detect_ort(frame, person_boxes_norm=person_boxes_norm)
                return self._build_face_detections(frame, w, h, rows)
            except Exception:
                pass

        try:
            with self._safe_lock:
                assert self._detector is not None
                if getattr(self, "_last_input_size", None) != (w, h):
                    self._detector.setInputSize((w, h))
                    self._last_input_size = (w, h)
                _, faces = self._detector.detect(frame)
        except Exception:
            return []

        if faces is None or len(faces) == 0:  # pyright: ignore[reportUnnecessaryComparison]
            return []

        return self._build_face_detections(frame, w, h, faces)

    @staticmethod
    def check_identity_gate_passed(settings: Settings | AppConfig | Any | None = None) -> bool:
        """Convenience method checking identity recognition authorization."""
        return check_identity_gate_passed(settings)


class FaceRecognizer:
    """SFace-backed feature extractor and biometric matcher (OpenCV Zoo).

    Generates 128-dimensional L2-normalized embeddings and calculates cosine similarity
    against enrolled suspect templates.
    """

    def __init__(self, model_path: str = "models/face_recognition_sface_2021dec.onnx") -> None:
        self.model_path = model_path
        self._recognizer: cv2.FaceRecognizerSF | None = None
        self._native_cv_recognizer: cv2.FaceRecognizerSF | None = None
        self._ort_session: Any = None
        self._ort_input_name: str = ""
        self._ort_output_name: str = ""
        self._ort_runtime: str = "cpu"
        self._ort_io_binding: Any = None
        self._ort_out_buf: np.ndarray | None = None
        self._ort_out_ort: Any = None
        self._ort_rgb_buf: np.ndarray | None = None
        self._ort_blob_buf: np.ndarray | None = None
        self._lock = threading.Lock()

        p = pathlib.Path(model_path)
        if p.exists() and hasattr(cv2, "FaceRecognizerSF"):
            cv_utils: Any = getattr(cv2, "utils", None)
            cv_log: Any = getattr(cv_utils, "logging", None)
            if cv_log is not None:
                cv_log.setLogLevel(cv_log.LOG_LEVEL_ERROR)
            try:
                self._recognizer = cv2.FaceRecognizerSF.create(str(p), "")
            except Exception:
                self._recognizer = None
            self._native_cv_recognizer = self._recognizer

            # ORT SFace (FP16 DirectML ~0.81ms vs OpenCV CPU ~14.1ms; CPU clean ~9.7ms).
            try:
                ort_mod: Any = ort
                sess_opts = build_session_options()
                chosen, prov_opts, target_rt = select_ort_providers()
                use_fp16 = target_rt in ("directml", "cuda")
                prepared_path = prepare_cached_ort_model(
                    p,
                    fp16=use_fp16,
                    strip_initializer_inputs=True,
                )
                try:
                    sess: Any = ort_mod.InferenceSession(
                        str(prepared_path),
                        sess_options=sess_opts,
                        providers=chosen,
                        provider_options=prov_opts,
                    )
                except Exception:
                    fallback_path = prepare_cached_ort_model(p, fp16=False, strip_initializer_inputs=True)
                    sess = ort_mod.InferenceSession(
                        str(fallback_path),
                        sess_options=sess_opts,
                        providers=["CPUExecutionProvider"],
                    )
                self._ort_session = sess
                self._ort_input_name = str(sess.get_inputs()[0].name)
                self._ort_output_name = str(sess.get_outputs()[0].name)
                self._ort_runtime = runtime_from_active_providers([str(pr) for pr in sess.get_providers()])
                self._ort_io_binding, self._ort_out_buf, self._ort_out_ort = setup_static_iobinding(
                    sess,
                    runtime=self._ort_runtime,
                )
                self._ort_rgb_buf = np.empty((112, 112, 3), dtype=np.uint8)
                self._ort_blob_buf = np.empty((1, 3, 112, 112), dtype=np.float32)
            except Exception:
                self._ort_session = None

    @property
    def _safe_lock(self) -> threading.Lock:
        lock: threading.Lock | None = getattr(self, "_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._lock = lock
        return lock

    def align_crop(self, frame: np.ndarray, face_row: np.ndarray | FaceDetection) -> np.ndarray:
        """Warp and align detected face to standard 112x112 portrait using 5 landmarks."""
        if self._recognizer is None or frame.size == 0:
            return np.zeros((112, 112, 3), dtype=np.uint8)

        if isinstance(face_row, FaceDetection):
            if not face_row.quality.passed:
                return np.zeros((112, 112, 3), dtype=np.uint8)
            if face_row.raw_row is not None:
                row_arr = face_row.raw_row
            else:
                return np.zeros((112, 112, 3), dtype=np.uint8)
        else:
            row_arr = np.asarray(face_row, dtype=np.float32)

        try:
            with self._safe_lock:
                aligned = self._recognizer.alignCrop(frame, row_arr)
            return aligned
        except Exception:
            return np.zeros((112, 112, 3), dtype=np.uint8)

    def extract_feature(self, aligned_crop: np.ndarray) -> np.ndarray:
        """Extract 128-dimensional embedding from aligned 112x112 crop."""
        # np.any short-circuits the all-zeros guard without materialising a
        # temporary boolean array (identical semantics to all == 0).
        if self._recognizer is None or aligned_crop.size == 0 or not np.any(aligned_crop):
            return np.zeros((1, 128), dtype=np.float32)

        if aligned_crop.shape[:2] != (112, 112):
            aligned_crop = cv2.resize(aligned_crop, (112, 112))

        ort_sess = getattr(self, "_ort_session", None)
        native_rec = getattr(self, "_native_cv_recognizer", None)
        if ort_sess is not None and native_rec is not None and self._recognizer is native_rec:
            try:
                with self._safe_lock:
                    rgb_buf = self._ort_rgb_buf
                    blob_buf = self._ort_blob_buf
                    assert rgb_buf is not None and blob_buf is not None
                    cv2.cvtColor(aligned_crop, cv2.COLOR_BGR2RGB, dst=rgb_buf)
                    blob_buf[0] = rgb_buf.transpose(2, 0, 1)
                    if (
                        self._ort_io_binding is not None
                        and self._ort_out_buf is not None
                        and self._ort_out_ort is not None
                    ):
                        self._ort_io_binding.bind_cpu_input(self._ort_input_name, blob_buf)
                        self._ort_io_binding.bind_ortvalue_output(self._ort_output_name, self._ort_out_ort)
                        ort_sess.run_with_iobinding(self._ort_io_binding)
                        arr = self._ort_out_buf.copy()
                    else:
                        outs = ort_sess.run(None, {self._ort_input_name: blob_buf})
                        arr = np.asarray(outs[0], dtype=np.float32)
                if not np.all(np.isfinite(arr)):
                    return np.zeros((1, 128), dtype=np.float32)
                return arr
            except Exception:
                pass

        try:
            with self._safe_lock:
                feat = self._recognizer.feature(aligned_crop)
            arr = np.asarray(feat, dtype=np.float32)
            if not np.all(np.isfinite(arr)):
                return np.zeros((1, 128), dtype=np.float32)
            return arr
        except Exception:
            return np.zeros((1, 128), dtype=np.float32)

    def match(self, feat1: np.ndarray, feat2: np.ndarray) -> float:
        """Compute cosine similarity score between two 128-d feature vectors."""
        if self._recognizer is None or feat1.size == 0 or feat2.size == 0:
            return 0.0

        try:
            a = np.asarray(feat1, dtype=np.float32).ravel()
            b = np.asarray(feat2, dtype=np.float32).ravel()
            if a.size != b.size or a.size == 0:
                return 0.0
            denom = float(np.linalg.norm(a) * np.linalg.norm(b))
            if denom <= 0.0:
                return 0.0
            score = float(np.dot(a, b) / denom)
            return score if math.isfinite(score) else 0.0
        except Exception:
            return 0.0

    def identify(
        self,
        feature: np.ndarray,
        watchlist: dict[str, np.ndarray],
        threshold: float = 0.363,
    ) -> tuple[str | None, float]:
        """Match feature against enrolled watchlist and return (best_identity, score)."""
        if not watchlist or self._recognizer is None or feature.size == 0:
            return None, 0.0

        best_id: str | None = None
        best_score: float = -1.0

        for identity, enrolled_feat in watchlist.items():
            sim = self.match(feature, enrolled_feat)
            if sim > best_score:
                best_score = sim
                best_id = identity

        if best_score >= threshold and best_id is not None:
            return best_id, best_score

        return None, max(0.0, best_score)

    # Alias for convenience / interface compatibility
    match_identity = identify
