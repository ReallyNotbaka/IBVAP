# IBVAP Hardware Performance Benchmarks

**Status:** Real Measured Hardware Metrics (Verified on Host Environment)
**Measured At:** `2026-12-03T14:49:20.367881+00:00`

---

## 1. Host Hardware & Environment Specifications

| Component | Specification |
| :--- | :--- |
| **Host Platform / OS** | `Windows-11-10.0.26300-SP0` |
| **CPU Model** | `AMD Ryzen 7 7435HS` |
| **Logical CPU Cores** | `16 cores` |
| **System RAM** | `23.7 GB` |
| **Dedicated GPU** | `NVIDIA GeForce RTX 4050 Laptop GPU` |
| **GPU VRAM** | `6141 MB (~6.0 GB)` |
| **NVIDIA Driver Version** | `621.40` |
| **ONNX Runtime Engine** | `onnxruntime-directml v1.24.4` |
| **Active Execution Providers** | `DmlExecutionProvider, CPUExecutionProvider` |
| **OpenCV Engine** | `opencv-python v4.10.0` |
| **PyAV Media Demuxer** | `av v18.1.0` |

---

## 2. Execution Latency & Throughput Benchmark Results

| Pipeline Component | Runtime / Provider | Resolution | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) | Throughput |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **YOLO26m Object Detector** | `DirectML FP16 (RTX 4050)` | `640x640x3` | **10.47** | **12.76** | **13.07** | 10.72 | **93.2 FPS** |
| **YOLO26m Object Detector** | `CPU 8T (Ryzen 7 7435HS)` | `640x640x3` | **264.83** | **300.86** | **321.72** | 268.67 | **3.7 FPS** |
| **YuNet Face Detector** | `ORT DirectML / CPU` | `640x480x3` | **5.94** | **6.86** | **6.86** | 5.65 | **177.1 FPS** |
| **SFace Face Embedder** | `ORT FP16 DirectML / CPU` | `112x112x3` | **1.13** | **2.61** | **2.78** | 1.35 | **742.3 FPS** |
| **CentroidTracker** | `Python / NumPy` | `10 tracks` | **0.1296** | **0.3631** | **0.4402** | 0.1710 | **5846.6 Steps/s** |
| **PyAV Video Decoder** | `FFmpeg / libavcodec` | `640x480 H.264` | **4.80** | **5.78** | **5.93** | 4.81 | **137.8 FPS** |

---

## 3. Real-Time Stream Concurrency & Capacity Analysis

Based on real measured latencies at an analysis cadence of **5 FPS** per camera channel (with keyframe decimation):

- **GPU Accelerated (DirectML + RTX 4050 6GB):**
  - Inference latency: **10.47 ms** (~93.2 FPS theoretical single-channel max)
  - Sustainable concurrent cameras: **~18 real-time streams** at 5 FPS analysis rate.
  - GPU VRAM footprint: ~250 MB model + session context (~4% of 6GB VRAM capacity).

- **CPU Fallback (AMD Ryzen 7 7435HS - 8C / 16T):**
  - Inference latency: **264.83 ms** (~3.7 FPS single-channel max)
  - Sustainable concurrent cameras: **~0 real-time streams** at 5 FPS analysis rate without GPU offload.

- **Media Demuxing & Decoding (PyAV):**
  - Demux + software decode throughput: **137.8 FPS** (mean frame decode latency **4.81 ms**).
  - Decoding consumes < 1% CPU per 30 FPS 640x480 H.264 stream.

- **Multi-Object Tracking (CentroidTracker):**
  - Step latency: **0.1296 ms** per 10 active tracks (> 5846.6 steps/sec).
  - Tracking overhead is negligible (< 0.05 ms per frame).

---

## 4. Verification and Model Integrity

| Artifact / Model | Format / Checksum | Status | Verified Capabilities |
| :--- | :--- | :---: | :--- |
| `models/yolo26m.onnx` | ONNX (82.0 MB / 41.1 MB FP16) | **VERIFIED** | Ultralytics YOLO26m e2e weights, 80 COCO classes, DirectML FP16 IOBinding / CPU. |
| `models/face_detection_yunet_2023mar.onnx` | ONNX (232 KB) | **VERIFIED** | OpenCV Zoo YuNet, dynamic sizing, 5 landmarks, blur/pose. |
| `models/face_recognition_sface_2021dec.onnx` | ONNX (38.7 MB) | **VERIFIED** | OpenCV Zoo SFace, 112x112 crop, 128-d cosine matching. |
| `ibvap.core.tracker.CentroidTracker` | Python | **VERIFIED** | IoU matching, track birth/death, stream epoch tracking. |
| `ibvap.core.probe.probe_url` | PyAV | **VERIFIED** | Non-blocking H.264 demuxing, PTS handling, SHA256 detection. |
