"""Night movement - Phase 4, spec 14."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass

import cv2
import numpy as np


@dataclass(frozen=True)
class NightResult:
    is_night: bool
    illumination_score: float
    motion_area: float
    motion_persistence: int
    camera_motion: float
    confidence: float
    limitation: str


class NightDetector:
    def __init__(
        self, night_threshold: float = 40.0, day_threshold: float = 70.0, temporal_seconds: float = 5.0
    ) -> None:
        self.night_threshold = night_threshold
        self.day_threshold = day_threshold
        self.temporal_seconds = temporal_seconds
        self._bg: np.ndarray | None = None
        self._prev_gray_f: np.ndarray | None = None
        self._hann_cache: tuple[tuple[int, int], np.ndarray] | None = None
        self._last_switch: float | None = None
        self._mode: str = "day"
        self._motion_history: list[float] = []
        # Cached structuring element: avoids a getStructuringElement alloc per frame.
        self._open_kernel: np.ndarray = np.ones((3, 3), np.uint8)

    def reset(self) -> None:
        """Reset temporal background, camera-motion, and persistence buffers."""
        self._bg = None
        self._prev_gray_f = None
        self._motion_history.clear()

    @property
    def current_mode(self) -> str:
        return self._mode

    @staticmethod
    def _to_gray(frame: np.ndarray) -> np.ndarray:
        if frame.ndim == 3 and frame.shape[2] == 3:
            return cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        if frame.ndim == 3 and frame.shape[2] == 4:
            return cv2.cvtColor(frame, cv2.COLOR_BGRA2GRAY)
        return frame

    def _luminance(self, frame: np.ndarray) -> float:
        return self._luminance_from_gray(self._to_gray(frame))

    @staticmethod
    def _luminance_from_gray(gray: np.ndarray) -> float:
        mean_lum = float(np.mean(gray))
        # Percentile / dark-ratio stats run on a strided (zero-copy) view:
        # sorts and the boolean mask then touch ~4x fewer pixels. Exact for
        # uniform frames; a close approximation otherwise.
        small = gray[::2, ::2]
        p10 = float(np.percentile(small, 10))
        p50 = float(np.percentile(small, 50))

        # Gamma / contrast assessment: ratio of pixels in lower quartile
        dark_pixel_ratio = float(np.count_nonzero(small < 45)) / max(1, small.size)

        # Composite illumination score:
        # If the majority of the frame is dark (>60% dark pixels), headlights/torches shouldn't fool it into day
        composite = (
            0.50 * p10 + 0.35 * p50 + 0.15 * mean_lum
            if dark_pixel_ratio > 0.65
            else 0.40 * p50 + 0.35 * mean_lum + 0.25 * p10
        )

        return float(np.clip(composite, 0.0, 255.0))

    def _estimate_camera_motion(self, gray_f: np.ndarray) -> float:
        """Estimate normalized global camera shake/pan (0.0 on stationary scenes).

        Requires global phase-correlation agreement AND multi-quadrant warp
        residual reduction so stationary-camera movers, illumination steps, and
        random sensor grain do not trigger false camera motion.
        """
        h, w = int(gray_f.shape[0]), int(gray_f.shape[1])
        if h < 24 or w < 24:
            self._prev_gray_f = gray_f.copy()
            return 0.0

        if h > 200 or w > 360:
            scale = min(200.0 / h, 360.0 / w)
            work_w = max(32, int(round(w * scale)))
            work_h = max(24, int(round(h * scale)))
            curr = cv2.resize(gray_f, (work_w, work_h), interpolation=cv2.INTER_AREA).astype(np.float32)
        else:
            curr = gray_f
            work_h, work_w = h, w

        prev = self._prev_gray_f
        self._prev_gray_f = curr.copy()
        if prev is None or prev.shape != curr.shape:
            return 0.0

        prev_zm = prev - float(np.mean(prev))
        curr_zm = curr - float(np.mean(curr))
        if float(np.std(prev_zm)) < 1.5 or float(np.std(curr_zm)) < 1.5:
            return 0.0

        if self._hann_cache is None or self._hann_cache[0] != (work_h, work_w):
            hann = cv2.createHanningWindow((work_w, work_h), cv2.CV_32F)
            self._hann_cache = ((work_h, work_w), hann)
        else:
            hann = self._hann_cache[1]

        (dx, dy), response = cv2.phaseCorrelate(prev_zm, curr_zm, hann)
        shift_mag = math.hypot(float(dx), float(dy))
        min_shift = max(1.5, 0.012 * min(work_h, work_w))
        if float(response) < 0.15 or shift_mag < min_shift:
            return 0.0

        bx = min(work_w // 4, int(math.ceil(abs(float(dx)))) + 2)
        by = min(work_h // 4, int(math.ceil(abs(float(dy)))) + 2)
        if work_w - 2 * bx < 16 or work_h - 2 * by < 16:
            return 0.0

        warp_mat = np.array([[1.0, 0.0, float(dx)], [0.0, 1.0, float(dy)]], dtype=np.float32)
        warped_prev = cv2.warpAffine(
            prev_zm, warp_mat, (work_w, work_h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE
        )
        before = np.abs(curr_zm[by : work_h - by, bx : work_w - bx] - prev_zm[by : work_h - by, bx : work_w - bx])
        after = np.abs(curr_zm[by : work_h - by, bx : work_w - bx] - warped_prev[by : work_h - by, bx : work_w - bx])
        mean_before = float(np.mean(before))
        mean_after = float(np.mean(after))
        if mean_before <= 1.2 or mean_after >= 0.72 * mean_before:
            return 0.0

        mid_y, mid_x = before.shape[0] // 2, before.shape[1] // 2
        improved_quads = 0
        for ys, xs in (
            (slice(0, mid_y), slice(0, mid_x)),
            (slice(0, mid_y), slice(mid_x, None)),
            (slice(mid_y, None), slice(0, mid_x)),
            (slice(mid_y, None), slice(mid_x, None)),
        ):
            qb = float(np.mean(before[ys, xs]))
            qa = float(np.mean(after[ys, xs]))
            if qb > 1.2 and qa < 0.72 * qb:
                improved_quads += 1
        if improved_quads < 3:
            return 0.0

        norm_denom = max(12.0, 0.10 * min(work_h, work_w))
        return round(min(1.0, shift_mag / norm_denom), 3)

    def update(self, frame: np.ndarray | None, timestamp: float | None = None) -> NightResult:
        if frame is None or frame.size == 0 or frame.ndim < 2 or frame.shape[0] <= 0 or frame.shape[1] <= 0:
            return NightResult(
                is_night=self._mode == "night",
                illumination_score=0.0,
                motion_area=0.0,
                motion_persistence=0,
                camera_motion=0.0,
                confidence=0.0,
                limitation="empty frame",
            )
        # Single BGR->gray conversion per frame, shared by the luminance and
        # motion paths (previously converted twice).
        gray = self._to_gray(frame)
        lum = self._luminance_from_gray(gray)
        now = time.monotonic() if timestamp is None else timestamp
        if self._last_switch is None:
            self._last_switch = now
        if self._mode == "day" and lum < self.night_threshold and (now - self._last_switch) >= self.temporal_seconds:
            self._mode = "night"
            self._last_switch = now
        elif self._mode == "night" and lum > self.day_threshold and (now - self._last_switch) >= self.temporal_seconds:
            self._mode = "day"
            self._last_switch = now

        gray_f = gray.astype(np.float32)
        camera_motion = self._estimate_camera_motion(gray_f)
        high_shake = camera_motion >= 0.15

        if self._bg is None or self._bg.shape != gray_f.shape:
            self._bg = gray_f.copy()
        else:
            cv2.accumulateWeighted(gray_f, self._bg, 0.25 if high_shake else 0.02)

        if high_shake:
            # Global camera shake invalidates pixel-locked background subtraction:
            # suppress spurious full-frame motion and avoid poisoning persistence.
            motion_area = 0.0
            self._motion_history.append(0.0)
        else:
            diff = cv2.absdiff(gray_f, self._bg)  # type: ignore[arg-type]
            # Night threshold 12 (day stays 25): calibrated from the response
            # curve - dark-clothed movers (contrast ~14-16) vanish above ~20,
            # while static sensor grain and global illumination steps still read
            # zero through the open+area+persistence gates. See test_night_*.
            threshold_val = 12 if self._mode == "night" else 25
            _, thresh = cv2.threshold(diff, threshold_val, 255, cv2.THRESH_BINARY)
            cleaned = cv2.morphologyEx(thresh, cv2.MORPH_OPEN, self._open_kernel)
            motion_pixels = int(np.count_nonzero(cleaned))
            total = frame.shape[0] * frame.shape[1]
            motion_area = motion_pixels / max(1, total)
            self._motion_history.append(motion_area)

        if len(self._motion_history) > 10:
            self._motion_history.pop(0)
        persistence = sum(1 for v in self._motion_history if v > 0.005)
        if high_shake:
            confidence = 0.0
        else:
            confidence = 0.7 if motion_area > 0.01 and persistence >= 3 else 0.3 if motion_area > 0 else 0.0

        if self._mode == "night":
            if lum < 15.0:
                limitation = "severe low visibility (<15 lux)"
            elif lum < 30.0:
                limitation = "low visibility (<30 lux)"
            else:
                limitation = "night operational"
        else:
            limitation = "none"

        if high_shake:
            limitation = "camera shake" if limitation == "none" else f"{limitation}; camera shake"

        return NightResult(
            is_night=self._mode == "night",
            illumination_score=round(lum, 1),
            motion_area=round(motion_area, 4),
            motion_persistence=persistence,
            camera_motion=camera_motion,
            confidence=confidence,
            limitation=limitation,
        )
