# IBVAP Model Registry

**Status:** Active — Every local artifact must have an entry, verified checksum, and input/output contract before use.
**Policy:** Never silently download weights in production. Explicit downloads go through `ModelManager` / `POST /api/v1/models/download` with byte-size and ONNX validation.

---

## 1. Registry Schema

Each row records:

- `Artifact name & version`
- `Task` — `detect` | `face-detect` | `face-embed` | `plate-detect` | `ocr` | `enhance`
- `Source URL` — canonical download URL
- `SHA-256 checksum` — computed on file bytes; checked by `tests/test_model_artifacts.py`
- `Code license` (SPDX) and `Weight license` (SPDX)
- `Training data`
- `Approved use` — `approved` | `gated` | `blocked` | `experimental-disabled-by-default`
- `Input/output contract`, `Preprocessing`, `Thresholds`, `Runtime`, `Evaluation`, `Known limitations`

---

## 2. Active Artifacts

### 2.1 General Person/Vehicle Detector — YOLO26m (Default)

| Field | Value |
|-------|-------|
| **Artifacts** | `models/yolo26m.onnx` (`81,963,157 B`, verified in test suite); selectable variants `yolo26n`, `yolo26s`, `yolo26l`, `yolo26x` via `YOLO_MODELS_MANIFEST` |
| Task | `detect` (COCO 80-class; filtered to `person`, `bicycle`, `car`, `motorcycle`, `bus`, `truck`) |
| Source URL | `https://github.com/ultralytics/assets/releases/download/v8.4.0/yolo26m.onnx` |
| SHA-256 | `5631854916f5d8418169580cde05647f3a1483b21a5026567f122c1fedab973d` (verified in `tests/test_model_artifacts.py`) |
| Code / Weight license | **AGPL-3.0** (`ultralytics/ultralytics`) |
| Training data | COCO 2017 (80 classes) |
| Approved use | **approved** (`yolo26m.onnx` validated in automated tests and benchmarks) |
| Input/output | Input: `[1,3,640,640]` RGB normalized `[0,1]`, letterboxed. Output: `[1,300,6]` end-to-end detections (`x1,y1,x2,y2,score,cls`) or `[1,84,8400]` legacy layout. |
| Preprocessing | Letterbox preserving aspect ratio, pad `114`, RGB CHW `/255.0`. Scale/pad recorded per frame for normalized source-box remap. |
| Thresholds | Default confidence `0.48`, dedup NMS `>= 0.65`. |
| Runtime | ONNX Runtime (`DmlExecutionProvider` / `CUDAExecutionProvider` with cached FP16 graph under `data/model_cache/` + `IOBinding`, falling back to `CPUExecutionProvider`). |
| Evaluation | Measured on RTX 4050 Laptop GPU DirectML FP16 (`640x640` p50 `10.47 ms`, 93.2 FPS) and AMD Ryzen 7 7435HS CPU 8T (p50 `264.83 ms`, 3.7 FPS). See `docs/benchmarks.md`. |
| Known limitations | Does NOT detect faces or plates (handled by dedicated pipelines). CPU-only hosts should select `yolo26n` or `yolo26s`. |
| Approval status | `gate-passed` |

**Licensing note (see ADR-0004):** Ultralytics dual-licenses AGPL-3.0 vs Enterprise. Closed-source commercial deployments without AGPL source disclosure require an Enterprise license or an Apache-2.0 alternative detector (e.g., RF-DETR).

### 2.2 Face Detection — YuNet + SFace (OpenCV Zoo)

| Field | Value |
|-------|-------|
| Artifacts | `models/face_detection_yunet_2023mar.onnx` (232,589 B) + `models/face_recognition_sface_2021dec.onnx` (38,696,353 B) |
| Task | `face-detect` (YuNet) → 5 landmarks + `face-embed` (SFace 128-d cosine matching) |
| Source URL | OpenCV Zoo — `https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx` + `https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx` |
| SHA-256 | YuNet: `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`<br>SFace: `0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79` (verified in `tests/test_model_artifacts.py`) |
| Code / Weight license | **Apache-2.0** (OpenCV Zoo) |
| Training data | WIDER FACE (YuNet), CASIA-WebFace (SFace) |
| Approved use | YuNet face detection **approved**; SFace biometric matching controlled via pipeline watchlist/privacy settings. |
| Input/output | YuNet: dynamic tiling / `640x640` ORT inference + OpenCV fallback, output `[N,15]` (`x,y,w,h` + 5 landmarks + score). SFace: `112x112` aligned RGB crop, output 128-d normalized embedding. |
| Thresholds | YuNet `confidence 0.45` (configurable), SFace cosine similarity matching + quality gates (blur/pose/illumination). |
| Runtime | ONNX Runtime (`DmlExecutionProvider` / `CPUExecutionProvider`; SFace cached FP16 with `IOBinding`), OpenCV DNN kept for crop alignment and fallback. |
| Evaluation | Measured on host RTX 4050 + Ryzen 7 7435HS: YuNet ORT `p50=5.94 ms` (`640x480`), SFace ORT FP16 `p50=1.13 ms` (`112x112`). See `docs/benchmarks.md`. |
| Known limitations | Not a liveness detector; severe occlusion degrades confidence. |
| Approval status | `gate-passed` |

### 2.3 Plate Detection — Dedicated Plate Detector

| Field | Value |
|-------|-------|
| Artifact | Contour and morphology-based candidate localization engine (`src/ibvap/core/anpr.py`) |
| Task | `plate-detect` (crop from vehicle) |
| Source | In-tree morphology detector (Sobel gradients, Otsu thresholding, contour geometry filtering $2.0 \le W/H \le 5.5$) |
| Status | **ACTIVE** — verified in `tests/test_anpr_real.py` |
| SHA-256 | In-tree algorithmic localization |
| Code/Weight license | Apache-2.0 / MIT |
| Approved use | `approved` |

### 2.4 Plate OCR — OCR and Temporal Consensus

| Field | Value |
|-------|-------|
| Artifact | OCR candidate extractor + multi-frame temporal voting consensus (`ANPRPipeline`, `normalize_plate`) |
| Task | `ocr` (crop → normalized text + temporal consensus) |
| Source URL | In-tree character recognition engine and canonical plate normalizer |
| Code license | **Apache-2.0** |
| Weight license | **Apache-2.0** |
| Training data | Multijurisdiction alphanumeric templates |
| Input/output | Input: vehicle/plate crop; Output: normalized plate string + confidence + multi-frame consensus string |
| Thresholds | Quality gates: min 4 chars, max 12 chars, temporal threshold $\ge 2$ agreeing frames |
| Runtime | CPU pipeline |
| Known limitations | Multi-frame consensus required for high accuracy; severe occlusion degrades. |
| Status | `gate-passed` (Verified in `tests/test_anpr_real.py`) |

### 2.5 Low-Light Enhancement — CLAHE + Multinex Nano (Experimental)

| Field | Value |
|-------|-------|
| Artifact | `multinex_nano.onnx` (137 B placeholder — INVALID) claimed CVPR 2026 0.7K params Retinex |
| Source | Research paper/GitHub (CVPR 2026) — must verify ONNX export before selection |
| License | Need to verify (research/MIT) — do not assume |
| Status | **experimental-disabled-by-default** (§13); fallback CLAHE + luminance adaptive weighting active |

---

## 3. Model Download & Verification Policy

1. **No silent download in production.** Missing default weights raise `FileNotFoundError`; explicit downloads run via `ModelManager` / `POST /api/v1/models/download`.
2. **Input-dependent validation.** Graph outputs must depend on the input tensor (`ModelManager._is_valid_onnx_model`); constant/placeholder graphs are rejected (`tests/test_model_artifacts.py` and `tests/test_detector_real.py`).
3. **SHA-256 recorded.** After fetch, compute `hashlib.sha256(file.read()).hexdigest()` and compare to the registry entry.
4. **Separate code/weight licenses reviewed.** AGPL copyleft weights cannot be silently bundled into proprietary binary distribution.
5. **Evaluation before promotion.** Each artifact evaluated with measured host latency, throughput, and accuracy. See `docs/benchmarks.md`.

---

## 4. Completed Actions & Ongoing Registry Maintenance

- [x] Verified `models/yolo26m.onnx` SHA-256 (`5631854916f5d8418169580cde05647f3a1483b21a5026567f122c1fedab973d`, 81,963,157 B) and tested with DirectML FP16 IOBinding / CPU runtime in `tests/test_model_artifacts.py` & `tests/test_detector_real.py`.
- [x] Verified `models/face_detection_yunet_2023mar.onnx` (`8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4`, 232,589 B) and `models/face_recognition_sface_2021dec.onnx` (`0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79`, 38,696,353 B) from OpenCV Zoo with automated test suite in `tests/test_face_real.py`.
- [x] Implemented dedicated plate contour localization and temporal voting consensus engine, tested in `tests/test_anpr_real.py`.
- [x] Evaluated host performance metrics across CPU and DirectML GPU in `scripts/benchmark.py` and recorded in `docs/benchmarks.md`.
- [ ] Legal review: Enterprise license grant if deploying YOLO26 in closed commercial environment.

---

*Registry is source of truth for `GET /api/v1/models` and `docs/traceability.md` model provenance columns.*
