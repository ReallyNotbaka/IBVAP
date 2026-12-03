# IBVAP

Self-hosted video analytics server and web dashboard for RTSP/HTTP cameras and local video files.

Built with FastAPI, ONNX Runtime, OpenCV, PaddleOCR, and a React + TypeScript UI.

## What it does

- **Live & file streams:** Connects to RTSP/RTSPS cameras, HTTP MJPEG streams (like IP Webcam / DroidCam), or uploaded `.mp4`/`.mkv`/`.avi` footage via PyAV/FFmpeg.
- **Detection & tracking:** Detects people and vehicles with `YOLO26n` (`ONNX Runtime`) and tracks objects across frames with trajectory history.
- **Zones & alerts:** Supports polygon intrusion zones, tripwire lines, loitering timers, and low-light/motion filtering, saving JPEG snapshots and crops for each event.
- **Faces & plates:** Optional YuNet + SFace face matching against a local watchlist, plus license plate extraction via PaddleOCR with multi-frame voting.
- **Camera map:** 4-point perspective calibration (`homography`) to plot tracked targets onto a 2D top-down view.
- **Storage & webhooks:** Uses SQLite (WAL mode) by default with PostgreSQL + Alembic support, encrypted camera credentials, SSRF host validation, and optional webhook alerts.

## Quick start

Needs **Python 3.12+**, **Node.js 20+**, and **[uv](https://docs.astral.sh/uv/)**.

```bash
git clone https://github.com/ReallyNotbaka/IBVAP.git
cd IBVAP

uv sync --frozen --group dev

cd frontend
npm ci --legacy-peer-deps
npm run build
cd ..

uv run python run.py
```

`run.py` creates `.env` from `.env.example` on first start, sets up `data/`, and opens the app at `http://127.0.0.1:8000` (API docs at `/docs`). `start.sh` and `start.bat` run the same entrypoint.

### Dev servers

If you are editing backend and frontend together:

```bash
# Backend
uv run uvicorn ibvap.api.app:create_app --factory --host 127.0.0.1 --port 8000 --reload

# Frontend (separate terminal)
cd frontend && npm run dev
```

### Docker Compose

Starts PostgreSQL 17, MediaMTX, and the app:

```bash
docker compose --profile dev up --build
```

See [docs/deployment.md](docs/deployment.md) for Compose profiles and migration notes.

## Hardware & models

By default, IBVAP runs **`yolo26n.onnx`** on ONNX Runtime, using DirectML on Windows when a GPU is available and falling back to CPU otherwise.

- **Tested hardware:** Developed and benchmarked on a Windows 11 laptop (**AMD Ryzen 7 7435HS**, **NVIDIA GeForce RTX 4050 Laptop GPU 6 GB** via `onnxruntime-directml`).
- **Throughput on that machine:** `YOLO26n` runs at **179.2 FPS** (`640x640`, `5.58 ms` p50) on DirectML GPU and **36.0 FPS** (`27.77 ms` p50) on CPU.

See [docs/benchmarks.md](docs/benchmarks.md) for full component timings, or run benchmarks on your own machine:

```bash
uv run python scripts/benchmark.py
uv run python scripts/profile_gpu_e2e.py
```

## Development checks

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

`AGPL-3.0-only` — see [pyproject.toml](pyproject.toml) and [docs/compliance/model-registry.md](docs/compliance/model-registry.md) for model weight licenses.
