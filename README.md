# IBVAP

Multi-camera video analytics server and dashboard for RTSP/phone streams and recorded footage. Runs YOLO, face matching, license plate OCR, and zone/tripwire alerts locally with FastAPI, ONNX Runtime, OpenCV, PaddleOCR, and React.

## What it does

- pulls live video from RTSP/RTSPS cameras, mobile MJPEG streams (IP Webcam / DroidCam), or uploaded mp4/mkv/avi clips using PyAV
- detects people and vehicles with `yolo26m` on ONNX Runtime (DirectML GPU on Windows or CUDA on Linux with FP16 graph caching, CPU fallback otherwise) and tracks them across frames
- lets you draw polygon restricted zones, tripwires, and loitering rules in the UI, saving a frame snapshot and target crop whenever an alert triggers
- optional face watchlist matching (YuNet + SFace) and license plate OCR (PaddleOCR with multi-frame voting to filter noisy reads)
- 4-point perspective calibration to project detections onto a 2D top-down view
- stores data in SQLite by default (or Postgres via Docker Compose), encrypts camera credentials, validates stream URLs against SSRF, and supports alert webhooks

## Quickstart

Needs Python 3.12+, Node 20+, and [uv](https://docs.astral.sh/uv/).

`run.py` handles bootstrapping `.env`, creating `data/`, building `frontend/dist` automatically if missing, and launching the full app (API + UI together) on `http://127.0.0.1:8000` (API docs at `/docs`). `start.sh` and `start.bat` call the same script.

```bash
git clone https://github.com/ReallyNotbaka/IBVAP.git
cd IBVAP

uv sync --frozen --group dev
cd frontend && npm ci --legacy-peer-deps && cd ..

uv run python run.py
```

## Tested hardware

Built and tested on a Windows 11 laptop with an **AMD Ryzen 7 7435HS** and an **NVIDIA GeForce RTX 4050 Laptop GPU (6 GB)** running `onnxruntime-directml`.

At `640x640`, `yolo26m.onnx` runs at **93.2 FPS** (`10.47 ms` p50) on DirectML FP16 and the full video + face pipeline (`MiniPipeline` on `test_upload_face.mp4`) runs at **76.0 FPS** (`12.58 ms` p50). On CPU only (8 threads), `yolo26m` drops to **3.7 FPS** (`264.83 ms` p50), so switch to `yolo26n` or `yolo26s` in `/api/v1/models` if you don't have a GPU. Full numbers for YuNet, SFace, tracker, and decode are in [docs/benchmarks.md](docs/benchmarks.md), or you can benchmark on your own machine:

```bash
uv run python scripts/benchmark.py
uv run python scripts/profile_gpu_e2e.py
```

## Running manually / Docker

If you want hot reload while working on backend + frontend code at the same time, run them in separate terminals instead of `run.py`:

```bash
# terminal 1 (backend)
uv run uvicorn ibvap.api.app:create_app --factory --host 127.0.0.1 --port 8000 --reload

# terminal 2 (frontend)
cd frontend && npm run dev
```

Or bring up Postgres 17, MediaMTX, and the app together with Compose (see [docs/deployment.md](docs/deployment.md) for CPU/OpenVINO/CUDA profiles):

```bash
docker compose --profile dev up --build
```

## Checks

```bash
uv lock --check
uv run ruff format --check .
uv run ruff check .
uv run pyright
uv run pytest
```

Frontend checks (`frontend/`):

```bash
npm run typecheck
npm run test:unit
npm run build
```

## License

`AGPL-3.0-only` - see [pyproject.toml](pyproject.toml) and [docs/compliance/model-registry.md](docs/compliance/model-registry.md) for model weight licenses.
