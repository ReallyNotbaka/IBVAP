"""Person/vehicle detection. ONNX YOLO under the hood.

Tries DirectML first (Windows GPU), falls back to CPU if that's missing.
Only keeps security classes - person, car, bus, truck, bike, motorcycle.
Mock detector exists for tests when there's no model file around.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import cv2
import numpy as np
import onnxruntime as ort  # pyright: ignore[reportMissingTypeStubs]

from ibvap.core.onnx_utils import (
    build_session_options,
    prepare_cached_ort_model,
    runtime_from_active_providers,
    select_ort_providers,
    setup_static_iobinding,
)

SECURITY_CLASSES: dict[int, str] = {
    0: "person",
    1: "bicycle",
    2: "car",
    3: "motorcycle",
    5: "bus",
    7: "truck",
}


@dataclass(frozen=True)
class Detection:
    class_id: int
    class_name: str
    confidence: float
    # normalized source box [0,1] x1,y1,x2,y2
    bbox_norm: tuple[float, float, float, float]
    model_id: str
    runtime: str


class DetectorProvider(Protocol):
    def detect(self, frame: np.ndarray, frame_id: int) -> list[Detection]: ...
    @property
    def model_id(self) -> str: ...
    @property
    def input_size(self) -> int: ...


class ONNXDetectorProvider:
    """Real ONNX-based object detector (YOLO26 / YOLOv8 architecture).

    Supports DirectML acceleration on Windows with fallback to CPU.
    Filters detections to security classes (person, vehicles) with NMS and letterboxing.
    """

    # Cached security-class lookups: avoids per-frame list/np.array allocs.
    _SEC_IDS: tuple[int, ...] = tuple(SECURITY_CLASSES.keys())
    _SEC_IDS_ARR: np.ndarray = np.array(tuple(SECURITY_CLASSES.keys()), dtype=np.int32)
    _SEC_ID_LUT: np.ndarray = np.zeros(80, dtype=bool)
    _SEC_ID_LUT[_SEC_IDS_ARR] = True
    _INV_255: np.float32 = np.float32(1.0 / 255.0)
    _BORDER_F32: np.float32 = np.float32(114.0 / 255.0)
    _get_settings_fn: Any = None

    def __init__(
        self,
        model_path: str = "models/yolo26m.onnx",
        conf_threshold: float = 0.48,
        iou_threshold: float = 0.45,
        input_size: int = 640,
        providers: list[str] | None = None,
    ) -> None:
        self._model_path = model_path
        self._conf_threshold = conf_threshold
        self._iou_threshold = iou_threshold
        self._input_size = input_size
        self._model_id = Path(model_path).stem
        self._local = threading.local()
        self._inference_lock = threading.Lock()

        ort_mod: Any = ort
        sess_options = build_session_options()
        available: list[str] = [str(p) for p in ort_mod.get_available_providers()]
        chosen_providers, prov_options, target_runtime = select_ort_providers(available, providers)
        use_fp16 = target_runtime in ("directml", "cuda")
        session_model_path = (
            str(prepare_cached_ort_model(self._model_path, fp16=True)) if use_fp16 else self._model_path
        )

        self._session: Any
        try:
            self._session = ort_mod.InferenceSession(
                session_model_path,
                sess_options=sess_options,
                providers=chosen_providers,
                provider_options=prov_options,
            )
            active: list[str] = [str(p) for p in self._session.get_providers()]
            self._runtime = runtime_from_active_providers(active)
        except Exception:
            if session_model_path != self._model_path:
                try:
                    self._session = ort_mod.InferenceSession(
                        self._model_path,
                        sess_options=sess_options,
                        providers=chosen_providers,
                        provider_options=prov_options,
                    )
                    active = [str(p) for p in self._session.get_providers()]
                    self._runtime = runtime_from_active_providers(active)
                except Exception:
                    self._session = ort_mod.InferenceSession(
                        self._model_path,
                        sess_options=sess_options,
                        providers=["CPUExecutionProvider"],
                    )
                    self._runtime = "cpu"
            else:
                self._session = ort_mod.InferenceSession(
                    self._model_path,
                    sess_options=sess_options,
                    providers=["CPUExecutionProvider"],
                )
                self._runtime = "cpu"

        inputs_meta: list[Any] = list(self._session.get_inputs())
        outputs_meta: list[Any] = list(self._session.get_outputs())
        self._input_name: str = str(inputs_meta[0].name)
        self._output_name: str = str(outputs_meta[0].name)
        self._io_binding, self._output_buf, self._output_ort = setup_static_iobinding(
            self._session,
            runtime=self._runtime,
        )

    @property
    def model_id(self) -> str:
        return self._model_id

    @property
    def input_size(self) -> int:
        return self._input_size

    @property
    def runtime(self) -> str:
        return self._runtime

    @property
    def _canvas(self) -> np.ndarray | None:
        return getattr(self._local, "canvas", None)

    @_canvas.setter
    def _canvas(self, val: np.ndarray | None) -> None:
        self._local.canvas = val

    def _preprocess(self, frame: np.ndarray) -> tuple[np.ndarray, float, float, float]:
        """Letterbox to (input_size, input_size) preserving aspect ratio.

        Returns (blob, scale, pad_x, pad_y) where blob is float32 [1, 3, input_size, input_size].
        """
        if frame.ndim == 2 or (frame.ndim == 3 and frame.shape[2] == 1):
            bgr = cv2.cvtColor(frame, cv2.COLOR_GRAY2BGR)
        elif frame.ndim == 3 and frame.shape[2] == 4:
            bgr = cv2.cvtColor(frame, cv2.COLOR_BGRA2BGR)
        else:
            bgr = frame

        orig_h, orig_w = bgr.shape[:2]
        scale = min(self._input_size / orig_h, self._input_size / orig_w)
        new_unpad_w = max(1, min(self._input_size, int(round(orig_w * scale))))
        new_unpad_h = max(1, min(self._input_size, int(round(orig_h * scale))))
        dw = (self._input_size - new_unpad_w) / 2.0
        dh = (self._input_size - new_unpad_h) / 2.0

        top = max(0, min(self._input_size - new_unpad_h, int(round(dh - 0.1))))
        left = max(0, min(self._input_size - new_unpad_w, int(round(dw - 0.1))))

        blob_buf = getattr(self._local, "blob_buf", None)
        if blob_buf is None or blob_buf.shape != (1, 3, self._input_size, self._input_size):
            blob_buf = np.full((1, 3, self._input_size, self._input_size), self._BORDER_F32, dtype=np.float32)
            self._local.blob_buf = blob_buf
            self._local.last_pad_sig = None

        pad_sig = (top, left, new_unpad_h, new_unpad_w)
        if getattr(self._local, "last_pad_sig", None) != pad_sig:
            blob_buf.fill(self._BORDER_F32)
            self._local.last_pad_sig = pad_sig

        if (orig_w, orig_h) == (new_unpad_w, new_unpad_h):
            src_roi = bgr
        else:
            res_roi = getattr(self._local, "res_roi", None)
            if res_roi is None or res_roi.shape != (new_unpad_h, new_unpad_w, 3):
                res_roi = np.empty((new_unpad_h, new_unpad_w, 3), dtype=np.uint8)
                self._local.res_roi = res_roi
            cv2.resize(bgr, (new_unpad_w, new_unpad_h), dst=res_roi, interpolation=cv2.INTER_LINEAR)
            src_roi = res_roi

        rgb_roi = getattr(self._local, "rgb_roi", None)
        if rgb_roi is None or rgb_roi.shape != (new_unpad_h, new_unpad_w, 3):
            rgb_roi = np.empty((new_unpad_h, new_unpad_w, 3), dtype=np.uint8)
            self._local.rgb_roi = rgb_roi

        cv2.cvtColor(src_roi, cv2.COLOR_BGR2RGB, dst=rgb_roi)
        np.multiply(
            rgb_roi.transpose(2, 0, 1),
            self._INV_255,
            out=blob_buf[0, :, top : top + new_unpad_h, left : left + new_unpad_w],
        )
        return blob_buf, scale, float(left), float(top)

    def _effective_conf(self) -> float:
        effective_conf = self._conf_threshold
        try:
            get_settings_fn = ONNXDetectorProvider._get_settings_fn
            if get_settings_fn is None:
                from ibvap.core.dispatcher import get_settings as get_settings_fn

                ONNXDetectorProvider._get_settings_fn = get_settings_fn
            effective_conf = float(get_settings_fn().detection_confidence_threshold)
        except Exception:
            pass
        return effective_conf

    def _finalize_detections(
        self,
        kx1: np.ndarray,
        ky1: np.ndarray,
        kx2: np.ndarray,
        ky2: np.ndarray,
        valid_scores: np.ndarray,
        valid_class_ids: np.ndarray,
        keep_idx: np.ndarray,
        orig_w: int,
        orig_h: int,
        scale: float,
        pad_x: float,
        pad_y: float,
        effective_conf: float,
    ) -> list[Detection]:
        inv_scale_w = 1.0 / (scale * orig_w)
        inv_scale_h = 1.0 / (scale * orig_h)
        vx1 = np.clip((kx1 - pad_x) * inv_scale_w, 0.0, 1.0)
        vy1 = np.clip((ky1 - pad_y) * inv_scale_h, 0.0, 1.0)
        vx2 = np.clip((kx2 - pad_x) * inv_scale_w, 0.0, 1.0)
        vy2 = np.clip((ky2 - pad_y) * inv_scale_h, 0.0, 1.0)

        x_lo = np.minimum(vx1, vx2)
        x_hi = np.maximum(vx1, vx2)
        y_lo = np.minimum(vy1, vy2)
        y_hi = np.maximum(vy1, vy2)
        bw_all = x_hi - x_lo
        bh_all = y_hi - y_lo
        survivors = np.nonzero((bw_all > 0.005) & (bh_all > 0.005))[0]

        detections: list[Detection] = []
        for k in survivors:
            kk = int(k)
            x1_norm = float(x_lo[kk])
            y1_norm = float(y_lo[kk])
            x2_norm = float(x_hi[kk])
            y2_norm = float(y_hi[kk])
            bw_norm = x2_norm - x1_norm
            bh_norm = y2_norm - y1_norm

            i = int(keep_idx[kk])
            cid = int(valid_class_ids[i])
            cname = SECURITY_CLASSES.get(cid, "unknown")
            conf = float(valid_scores[i])

            if cname == "person":
                px_h = bh_norm * orig_h
                px_w = bw_norm * orig_w
                if px_h < 20.0 or px_w < 10.0:
                    continue
                # Aspect ratio in physical pixels (normalized coords distort tall people on 16:9 frames)
                hw_ratio = px_h / max(1e-5, px_w)
                if hw_ratio < 0.22 or hw_ratio > 5.5:
                    continue
                if bw_norm > 0.94 and bh_norm > 0.90:
                    continue
                if conf < effective_conf:
                    continue

            detections.append(
                Detection(
                    class_id=cid,
                    class_name=cname,
                    confidence=conf,
                    bbox_norm=(x1_norm, y1_norm, x2_norm, y2_norm),
                    model_id=self._model_id,
                    runtime=self._runtime,
                )
            )
        return detections

    def detect(self, frame: np.ndarray | None, frame_id: int = 0) -> list[Detection]:
        """Run object detection on an image/frame.

        Supports both YOLO26 end-to-end ``[1, 300, 6]`` outputs and legacy
        ``[1, 84, 8400]`` outputs. Returns list of Detection with normalized boxes.
        """
        if frame is None or frame.size == 0 or frame.ndim < 2 or frame.shape[0] <= 0 or frame.shape[1] <= 0:
            return []

        orig_h, orig_w = frame.shape[:2]
        blob, scale, pad_x, pad_y = self._preprocess(frame)
        effective_conf = self._effective_conf()

        io_binding = getattr(self, "_io_binding", None)
        out_buf: np.ndarray | None = getattr(self, "_output_buf", None)
        out_ort = getattr(self, "_output_ort", None)

        with self._inference_lock:
            if io_binding is not None and out_buf is not None and out_ort is not None:
                io_binding.bind_cpu_input(self._input_name, blob)
                io_binding.bind_ortvalue_output(self._output_name, out_ort)
                self._session.run_with_iobinding(io_binding)
                if out_buf.ndim == 3 and out_buf.shape[-1] == 6:
                    # Copy/filter the tiny 7KB end2end tensor cleanly inside the lock
                    preds = out_buf[0].copy()
                elif out_buf.ndim == 3 and out_buf.shape[1] == 84:
                    preds = np.transpose(out_buf[0]).copy()
                else:
                    preds = out_buf[0].copy() if out_buf.ndim == 3 else out_buf.copy()
            else:
                outputs: list[Any] = self._session.run(None, {self._input_name: blob})
                output: np.ndarray = np.asarray(outputs[0], dtype=np.float32)
                if output.ndim == 3:
                    preds = np.transpose(output[0]) if output.shape[1] == 84 and output.shape[2] != 84 else output[0]
                else:
                    preds = output

        if preds.ndim != 2:
            return []

        # Path 1: YOLO26 End-to-End NMS-free format [N, 6] -> [x1, y1, x2, y2, score, class_id]
        if preds.shape[1] == 6:
            conf_mask = preds[:, 4] >= effective_conf
            if not np.any(conf_mask):
                return []
            cand = preds[conf_mask]
            raw_cids = cand[:, 5].astype(np.int32)
            in_range = (raw_cids >= 0) & (raw_cids < 80)
            if not np.any(in_range):
                return []
            if not np.all(in_range):
                cand = cand[in_range]
                raw_cids = raw_cids[in_range]
            sec_mask = self._SEC_ID_LUT[raw_cids]
            if not np.any(sec_mask):
                return []

            sec_cand = cand[sec_mask]
            valid_scores = sec_cand[:, 4]
            valid_class_ids = raw_cids[sec_mask]
            x1_lb = sec_cand[:, 0]
            y1_lb = sec_cand[:, 1]
            x2_lb = sec_cand[:, 2]
            y2_lb = sec_cand[:, 3]

            n_cand = len(valid_scores)
            if n_cand > 1:
                class_offsets = (valid_class_ids * 10000.0).astype(np.float32)
                w_lb = np.maximum(0.0, x2_lb - x1_lb)
                h_lb = np.maximum(0.0, y2_lb - y1_lb)
                boxes_for_nms = np.column_stack((x1_lb + class_offsets, y1_lb, w_lb, h_lb))
                indices = cv2.dnn.NMSBoxes(
                    boxes_for_nms,  # pyright: ignore[reportArgumentType]
                    valid_scores,  # pyright: ignore[reportArgumentType]
                    effective_conf,
                    max(self._iou_threshold, 0.65),
                )
                if len(indices) == 0:
                    return []
                keep_idx = np.asarray(indices, dtype=np.intp).ravel()
            else:
                keep_idx = np.arange(n_cand, dtype=np.intp)

            return self._finalize_detections(
                x1_lb[keep_idx],
                y1_lb[keep_idx],
                x2_lb[keep_idx],
                y2_lb[keep_idx],
                valid_scores,
                valid_class_ids,
                keep_idx,
                orig_w,
                orig_h,
                scale,
                pad_x,
                pad_y,
                effective_conf,
            )

        # Path 2: Legacy dense YOLOv8/YOLO11 format [8400, 84]
        if preds.shape[1] <= 4 + max(self._SEC_IDS):
            return []

        boxes = preds[:, :4]
        class_scores = preds[:, 4:]
        sec_scores = class_scores[:, self._SEC_IDS]
        best_sec_local_idx = np.argmax(sec_scores, axis=1)
        best_sec_scores = np.max(sec_scores, axis=1)

        mask = best_sec_scores >= effective_conf
        if not np.any(mask):
            return []

        valid_boxes = boxes[mask]
        valid_scores = best_sec_scores[mask]
        valid_class_ids = self._SEC_IDS_ARR[best_sec_local_idx[mask]]

        cx = valid_boxes[:, 0]
        cy = valid_boxes[:, 1]
        w = valid_boxes[:, 2]
        h = valid_boxes[:, 3]
        x1_lb = cx - w / 2.0
        y1_lb = cy - h / 2.0

        class_offsets = (valid_class_ids * 10000.0).astype(np.float32)
        boxes_for_nms = np.column_stack((x1_lb + class_offsets, y1_lb, w, h))
        indices = cv2.dnn.NMSBoxes(boxes_for_nms, valid_scores, effective_conf, self._iou_threshold)  # pyright: ignore[reportArgumentType]
        if len(indices) == 0:
            return []

        keep_idx = np.asarray(indices, dtype=np.intp).ravel()
        kx1 = x1_lb[keep_idx]
        ky1 = y1_lb[keep_idx]
        return self._finalize_detections(
            kx1,
            ky1,
            kx1 + w[keep_idx],
            ky1 + h[keep_idx],
            valid_scores,
            valid_class_ids,
            keep_idx,
            orig_w,
            orig_h,
            scale,
            pad_x,
            pad_y,
            effective_conf,
        )


class MockPersonDetector:
    """Deterministic mock - returns a moving person box for synthetic video.

    For real video, it returns empty. Used to prove pipeline without YOLO weights.
    Gate note: YOLO26 blocked (ADR-0004); this mock proves geometry/tracking/outbox.
    """

    def __init__(self, model_id: str = "mock-person-v1", input_size: int = 640) -> None:
        self._model_id = model_id
        self._input_size = input_size

    @property
    def model_id(self) -> str:
        return self._model_id

    @property
    def input_size(self) -> int:
        return self._input_size

    def detect(self, frame: np.ndarray, frame_id: int) -> list[Detection]:
        # For synthetic test: if frame is synthetic (we check via frame_id parity or via mean)
        # Return a box that moves diagonally, entering a central zone at frame 10
        # This is deterministic and test-friendly.
        if frame_id < 0:
            return []
        # Simple heuristic: if frame mean > 0, produce detection
        # Synthetic frames have varying mean due to moving avatar; real black frames won't.
        # For tests, we force detection for frame_id 5..15 to simulate intrusion
        if 5 <= frame_id <= 20:
            # normalized box moving from (0.2,0.2,0.3,0.4) to (0.5,0.5,0.6,0.7)
            t = (frame_id - 5) / 15.0
            x1 = 0.2 + 0.3 * t
            y1 = 0.2 + 0.3 * t
            x2 = x1 + 0.1
            y2 = y1 + 0.2
            return [
                Detection(
                    class_id=0,
                    class_name="person",
                    confidence=0.92,
                    bbox_norm=(x1, y1, x2, y2),
                    model_id=self._model_id,
                    runtime="mock",
                )
            ]
        # Also detect person if frame has non-zero content (for real synthetic video)
        # Fallback: if frame not empty, return centered person.
        # Mean is estimated on a strided (zero-copy) view: ~16x fewer pixels,
        # exact for uniform frames. Preserves the >5 threshold semantics.
        if float(np.mean(frame[::4, ::4])) > 5:
            return [
                Detection(
                    class_id=0,
                    class_name="person",
                    confidence=0.85,
                    bbox_norm=(0.4, 0.4, 0.6, 0.8),
                    model_id=self._model_id,
                    runtime="mock",
                )
            ]
        return []


class YOLO26DetectorStub:
    """Stub for YOLO26 - raises until gate passes. Documents expected interface."""

    def __init__(self) -> None:
        raise RuntimeError(
            "YOLO26 is BLOCKED pending Enterprise grant (ADR-0004). "
            "Use MockPersonDetector for Phase 3 slice or RF-DETR alternative."
        )

    def detect(self, frame: np.ndarray, frame_id: int) -> list[Detection]:  # type: ignore[no-untyped-def]
        raise NotImplementedError
