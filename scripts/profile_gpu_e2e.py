"""Profiling script for IBVAP GPU optimization investigation.

Measures exact millisecond breakdowns on real video footage (tests/fixtures/test_upload_face.mp4):
- Decoding latency (PyAV)
- Detector preprocessing latency
- Detector ONNX inference latency (DirectML / CUDA / CPU)
- Detector postprocessing & NMS latency
- YuNet face detection latency
- SFace alignment and embedding extraction latency
- JPEG encoding latency
- End-to-end pipeline latency and FPS
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import av
import cv2
import numpy as np

from ibvap.core.detector import ONNXDetectorProvider
from ibvap.core.face import FaceDetector, FaceRecognizer
from ibvap.core.pipeline import MiniPipeline


def profile_real_video(
    video_path: str = "tests/fixtures/test_upload_face.mp4",
    loops: int = 5,
    max_frames: int = 50,
) -> None:
    print(f"=== Profiling Real Video: {video_path} ({loops} passes) ===")
    p = Path(video_path)
    if not p.exists():
        print(f"File not found: {video_path}")
        return

    # 1. PyAV decoding latency
    decode_times: list[float] = []
    frames: list[np.ndarray] = []
    container: Any = av.open(str(p))
    stream = next((s for s in container.streams if s.type == "video"), None)
    for frame in container.decode(stream):
        t0 = time.perf_counter()
        img = np.asarray(frame.to_ndarray(format="bgr24"), dtype=np.uint8)
        t1 = time.perf_counter()
        decode_times.append((t1 - t0) * 1000.0)
        frames.append(img)
        if len(frames) >= max_frames:
            break
    container.close()

    print(
        f"Decoded {len(frames)} frames. PyAV decode to_ndarray: "
        f"mean={np.mean(decode_times):.2f}ms, "
        f"min={np.min(decode_times):.2f}ms, max={np.max(decode_times):.2f}ms"
    )

    # 2. JPEG encoding latency
    jpeg_times: list[float] = []
    for img in frames:
        h, w = img.shape[:2]
        preview = cv2.resize(img, (1280, int(h * 1280 / w)), interpolation=cv2.INTER_LINEAR) if w > 1280 else img
        t0 = time.perf_counter()
        ok, _enc = cv2.imencode(".jpg", preview, [int(cv2.IMWRITE_JPEG_QUALITY), 65])
        t1 = time.perf_counter()
        if ok:
            jpeg_times.append((t1 - t0) * 1000.0)
    print(
        f"JPEG encode (quality 65): mean={np.mean(jpeg_times):.2f}ms, "
        f"min={np.min(jpeg_times):.2f}ms, max={np.max(jpeg_times):.2f}ms"
    )

    # 3. ONNX Detector Breakdown
    detector = ONNXDetectorProvider("models/yolo26m.onnx")
    print(f"ONNX Detector initialized ({detector.model_id}). Active runtime: {detector.runtime}")

    preprocess_times: list[float] = []
    infer_times: list[float] = []
    postprocess_times: list[float] = []
    total_det_times: list[float] = []

    for img in frames[:3]:
        detector.detect(img)

    io_binding: Any = getattr(detector, "_io_binding", None)
    out_buf: np.ndarray | None = getattr(detector, "_output_buf", None)
    out_ort: Any = getattr(detector, "_output_ort", None)

    for _ in range(loops):
        for img in frames:
            t_start = time.perf_counter()
            t0 = time.perf_counter()
            blob, scale, pad_x, pad_y = detector._preprocess(img)  # pyright: ignore[reportPrivateUsage]
            t1 = time.perf_counter()
            preprocess_times.append((t1 - t0) * 1000.0)

            t0 = time.perf_counter()
            if io_binding is not None and out_buf is not None and out_ort is not None:
                io_binding.bind_cpu_input(detector._input_name, blob)  # pyright: ignore[reportPrivateUsage]
                io_binding.bind_ortvalue_output(detector._output_name, out_ort)  # pyright: ignore[reportPrivateUsage]
                detector._session.run_with_iobinding(io_binding)  # pyright: ignore[reportPrivateUsage]
                preds = out_buf[0].copy()
            else:
                outputs = detector._session.run(None, {detector._input_name: blob})  # pyright: ignore[reportPrivateUsage]
                output = np.asarray(outputs[0], dtype=np.float32)
                preds = (
                    np.transpose(output[0])
                    if output.ndim == 3 and output.shape[1] == 84 and output.shape[2] != 84
                    else (output[0] if output.ndim == 3 else output)
                )
            t1 = time.perf_counter()
            infer_times.append((t1 - t0) * 1000.0)

            t0 = time.perf_counter()
            eff_conf = detector._effective_conf()  # pyright: ignore[reportPrivateUsage]
            orig_h, orig_w = img.shape[:2]
            if preds.ndim == 2 and preds.shape[1] == 6:
                conf_mask = preds[:, 4] >= eff_conf
                if np.any(conf_mask):
                    cand = preds[conf_mask]
                    cids = cand[:, 5].astype(np.int32)
                    in_range = (cids >= 0) & (cids < 80)
                    cand = cand[in_range]
                    cids = cids[in_range]
                    sec_mask = detector._SEC_ID_LUT[cids]  # pyright: ignore[reportPrivateUsage]
                    sec_cand = cand[sec_mask]
                    if len(sec_cand) > 0:
                        kidx = np.arange(len(sec_cand), dtype=np.intp)
                        detector._finalize_detections(  # pyright: ignore[reportPrivateUsage]
                            sec_cand[:, 0],
                            sec_cand[:, 1],
                            sec_cand[:, 2],
                            sec_cand[:, 3],
                            sec_cand[:, 4],
                            cids[sec_mask],
                            kidx,
                            orig_w,
                            orig_h,
                            scale,
                            pad_x,
                            pad_y,
                            eff_conf,
                        )
            t1 = time.perf_counter()
            postprocess_times.append((t1 - t0) * 1000.0)
            total_det_times.append((time.perf_counter() - t_start) * 1000.0)

    print("\n--- Detector Timing Breakdown (Per Frame) ---")
    print(
        f"Preprocessing:        mean={np.mean(preprocess_times):.2f}ms "
        f"(p50={np.median(preprocess_times):.2f}ms, p95={np.percentile(preprocess_times, 95):.2f}ms)"
    )
    print(
        f"Inference:            mean={np.mean(infer_times):.2f}ms "
        f"(p50={np.median(infer_times):.2f}ms, p95={np.percentile(infer_times, 95):.2f}ms)"
    )
    print(
        f"Postproc + NMS:       mean={np.mean(postprocess_times):.2f}ms "
        f"(p50={np.median(postprocess_times):.2f}ms, p95={np.percentile(postprocess_times, 95):.2f}ms)"
    )
    print(
        f"Total Detect Call:    mean={np.mean(total_det_times):.2f}ms "
        f"(p50={np.median(total_det_times):.2f}ms, p95={np.percentile(total_det_times, 95):.2f}ms)"
    )
    print(f"Detector Standalone FPS: {1000.0 / np.mean(total_det_times):.1f} FPS")

    # 4. Face Detection (YuNet) and Recognition (SFace) Timing
    yunet = FaceDetector()
    yunet_times: list[float] = []
    if yunet._detector is not None:  # pyright: ignore[reportPrivateUsage]
        for img in frames[:3]:
            yunet.detect(img)
        for _ in range(loops):
            for img in frames:
                t0 = time.perf_counter()
                _ = yunet.detect(img)
                t1 = time.perf_counter()
                yunet_times.append((t1 - t0) * 1000.0)
        print(
            f"\nYuNet Face Detect ({yunet._ort_runtime}): mean={np.mean(yunet_times):.2f}ms "  # pyright: ignore[reportPrivateUsage]
            f"(p50={np.median(yunet_times):.2f}ms, p95={np.percentile(yunet_times, 95):.2f}ms)"
        )

    sface = FaceRecognizer()
    sface_times: list[float] = []
    if sface._recognizer is not None:  # pyright: ignore[reportPrivateUsage]
        real_crop = np.random.randint(50, 200, (112, 112, 3), dtype=np.uint8)
        for _ in range(3):
            sface.extract_feature(real_crop)
        for _ in range(loops * 10):
            t0 = time.perf_counter()
            _ = sface.extract_feature(real_crop)
            t1 = time.perf_counter()
            sface_times.append((t1 - t0) * 1000.0)
        print(
            f"SFace Feature Extract ({sface._ort_runtime}): mean={np.mean(sface_times):.2f}ms "  # pyright: ignore[reportPrivateUsage]
            f"(p50={np.median(sface_times):.2f}ms, p95={np.percentile(sface_times, 95):.2f}ms)"
        )

    # 5. MiniPipeline End-to-End Timing
    pipeline = MiniPipeline(
        camera_id="profile-cam",
        detector=detector,
        face_detector=yunet,
        face_recognizer=sface,
        enable_face=True,
        face_stride=2,
        sample_stride=1,
    )
    for img in frames[:3]:
        pipeline.process_frame(img)

    pipe_times: list[float] = []
    for _ in range(loops):
        for img in frames:
            t0 = time.perf_counter()
            pipeline.process_frame(img)
            t1 = time.perf_counter()
            pipe_times.append((t1 - t0) * 1000.0)

    print("\n--- End-to-End Pipeline Timing (Per Frame) ---")
    print(
        f"Pipeline process_frame: mean={np.mean(pipe_times):.2f}ms "
        f"(p50={np.median(pipe_times):.2f}ms, p95={np.percentile(pipe_times, 95):.2f}ms)"
    )
    print(f"End-to-End Pipeline FPS: {1000.0 / np.mean(pipe_times):.1f} FPS")


if __name__ == "__main__":
    profile_real_video()
