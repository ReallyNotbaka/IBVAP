"""Health + capabilities - Phase 1 executable foundation."""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import sys
import time
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel

from ibvap.config import Settings
from ibvap.core.media_gateway import MediaGatewayClient

router = APIRouter(tags=["system"])

_START_TIME = time.time()

# Cache expensive provider enumeration + reuse single Settings read.
_gpu_cache: dict[str, Any] | None = None
_gpu_cache_at: float = 0.0
_GPU_CACHE_TTL = 60.0


class SystemTelemetry(BaseModel):
    gpu_accelerator: str
    directml_available: bool
    cuda_available: bool
    active_providers: list[str]
    memory_total_mb: int
    memory_avail_mb: int
    memory_used_mb: int
    memory_percent: float
    active_model: str
    active_runtime: str
    process_uptime_seconds: float


class HealthResponse(BaseModel):
    status: str
    version: str
    timestamp: str
    checks: dict[str, str]
    system: SystemTelemetry | None = None


class _MEM(ctypes.Structure):
    _fields_ = [
        ("l", ctypes.c_ulong),
        ("load", ctypes.c_ulong),
        ("total", ctypes.c_ulonglong),
        ("avail", ctypes.c_ulonglong),
        ("tot_pf", ctypes.c_ulonglong),
        ("avail_pf", ctypes.c_ulonglong),
        ("tot_virt", ctypes.c_ulonglong),
        ("avail_virt", ctypes.c_ulonglong),
        ("avail_ext", ctypes.c_ulonglong),
    ]


def _get_memory_telemetry() -> dict[str, Any]:
    total_mb = 16384
    avail_mb = 8192
    percent = 50.0

    try:
        import psutil

        vm = psutil.virtual_memory()
        total_mb = int(vm.total // (1024 * 1024))
        avail_mb = int(vm.available // (1024 * 1024))
        percent = float(vm.percent)
        return {
            "memory_total_mb": total_mb,
            "memory_avail_mb": avail_mb,
            "memory_used_mb": max(0, total_mb - avail_mb),
            "memory_percent": percent,
        }
    except Exception:
        pass

    if sys.platform == "win32":
        try:
            m = _MEM()
            m.l = ctypes.sizeof(_MEM)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))  # type: ignore[attr-defined]
            total_mb = int(m.total // (1024 * 1024))
            avail_mb = int(m.avail // (1024 * 1024))
            percent = float(m.load)
        except Exception:
            pass
    elif sys.platform.startswith("linux"):
        try:
            meminfo: dict[str, int] = {}
            with open("/proc/meminfo", encoding="utf-8") as fh:
                for line in fh:
                    parts = line.split(":", 1)
                    if len(parts) == 2:
                        val_parts = parts[1].strip().split()
                        if val_parts and val_parts[0].isdigit():
                            meminfo[parts[0]] = int(val_parts[0])  # KiB
            if "MemTotal" in meminfo and meminfo["MemTotal"] > 0:
                total_kb = meminfo["MemTotal"]
                avail_kb = meminfo.get("MemAvailable", meminfo.get("MemFree", 0))
                total_mb = total_kb // 1024
                avail_mb = avail_kb // 1024
                percent = round(max(0.0, min(100.0, (1.0 - avail_kb / total_kb) * 100.0)), 1)
        except Exception:
            pass
    return {
        "memory_total_mb": total_mb,
        "memory_avail_mb": avail_mb,
        "memory_used_mb": max(0, total_mb - avail_mb),
        "memory_percent": percent,
    }


def _get_gpu_telemetry() -> dict[str, Any]:
    global _gpu_cache, _gpu_cache_at
    now = time.monotonic()
    if _gpu_cache is not None and (now - _gpu_cache_at) < _GPU_CACHE_TTL:
        return _gpu_cache
    providers: list[str] = []
    try:
        import onnxruntime as ort  # pyright: ignore[reportMissingTypeStubs]

        ort_mod: Any = ort
        providers = [str(p) for p in ort_mod.get_available_providers()]
    except Exception:
        providers = []
    dml = "DmlExecutionProvider" in providers
    cuda = "CUDAExecutionProvider" in providers
    acc = "DirectML (Hardware Accelerated)" if dml else ("NVIDIA CUDA" if cuda else "CPU Native")
    result = {
        "gpu_accelerator": acc,
        "directml_available": dml,
        "cuda_available": cuda,
        "active_providers": providers,
    }
    _gpu_cache = result
    _gpu_cache_at = now
    return result


class CapabilitiesResponse(BaseModel):
    version: str
    python: str
    database: str
    media: dict[str, str]
    detectors: dict[str, Any]
    features: dict[str, bool]


def _get_media_gateway_client(request: Request | None = None) -> MediaGatewayClient:
    api_url = "http://localhost:9997"
    if request is not None and hasattr(request.app.state, "settings") and request.app.state.settings is not None:
        api_url = request.app.state.settings.media.mediamtx_api_url
    else:
        with contextlib.suppress(Exception):
            api_url = Settings().media.mediamtx_api_url
    return MediaGatewayClient(api_url=api_url, timeout=1.0)


@router.get("/api/v1/health", response_model=HealthResponse)
async def health(request: Request) -> HealthResponse:
    client = _get_media_gateway_client(request)

    async def _gateway() -> bool:
        try:
            return await client.check_health()
        finally:
            await client.close()

    # Run gateway IO concurrently with blocking telemetry offloaded to threads.
    gateway_online, mem, gpu = await asyncio.gather(
        _gateway(),
        asyncio.to_thread(_get_memory_telemetry),
        asyncio.to_thread(_get_gpu_telemetry),
    )
    media_gateway_status = "mediamtx-1.20.1-online" if gateway_online else "offline"

    handle = None
    with contextlib.suppress(Exception):
        from ibvap.core.model_manager import get_shared_detector_handle

        handle = get_shared_detector_handle()

    active_model = handle.active_model_name if handle else "yolo26n"
    active_runtime = (
        getattr(handle.detector, "runtime", "directml" if gpu["directml_available"] else "cpu") if handle else "cpu"
    )

    sys_telemetry = SystemTelemetry(
        gpu_accelerator=gpu["gpu_accelerator"],
        directml_available=gpu["directml_available"],
        cuda_available=gpu["cuda_available"],
        active_providers=gpu["active_providers"],
        memory_total_mb=mem["memory_total_mb"],
        memory_avail_mb=mem["memory_avail_mb"],
        memory_used_mb=mem["memory_used_mb"],
        memory_percent=mem["memory_percent"],
        active_model=active_model,
        active_runtime=active_runtime,
        process_uptime_seconds=round(time.time() - _START_TIME, 1),
    )

    db_status = "ok"
    try:
        from ibvap.db import get_engine

        engine = get_engine()
        db_status = f"{engine.name}-connected"
    except Exception:
        db_status = "sqlite-fallback"

    storage_stat = "Normal"
    try:
        from ibvap.core.remote import storage_pressure

        pressure = await asyncio.to_thread(storage_pressure)
        storage_stat = pressure.level.capitalize()
    except Exception:
        pass

    anpr_ocr_stat = "lazy-online"
    try:
        from ibvap.core.anpr import get_anpr_ocr_status

        anpr_ocr_stat = get_anpr_ocr_status()
    except Exception:
        pass

    outbox_pending_stat = "0"
    try:
        from ibvap.core.remote import outbox_backlog

        outbox_pending_stat = str(outbox_backlog().get("count") or 0)
    except Exception:
        pass

    return HealthResponse(
        status="ok",
        version="0.1.0",
        timestamp=datetime.now(UTC).isoformat(),
        checks={
            "api": "ok",
            "database": db_status,
            "media": "pyav-18.1.0",
            "media_gateway": media_gateway_status,
            "gpu": (
                "directml-active"
                if gpu["directml_available"]
                else ("cuda-active" if gpu["cuda_available"] else "cpu-only")
            ),
            "memory": f"{mem['memory_percent']}% ({mem['memory_used_mb']}/{mem['memory_total_mb']} MB)",
            "storage_pressure": str(storage_stat),
            "anpr_ocr": anpr_ocr_stat,
            "outbox_pending": outbox_pending_stat,
        },
        system=sys_telemetry,
    )


@router.get("/api/v1/capabilities", response_model=CapabilitiesResponse)
async def capabilities(request: Request) -> CapabilitiesResponse:
    client = _get_media_gateway_client(request)
    try:
        gateway_online = await client.check_health()
    finally:
        await client.close()

    gateway_desc = "mediamtx 1.20.1 (online)" if gateway_online else "mediamtx 1.20.1 (replaceable)"

    return CapabilitiesResponse(
        version="0.1.0",
        python="3.12",
        database="postgresql+asyncpg 17/18 (async, outbox pending)",
        media={
            "gateway": gateway_desc,
            "decoder": "PyAV 18.1.0 (FFmpeg 8.x)",
            "opencv": "4.10.0.84",
        },
        detectors={
            "primary": "YOLO26 BLOCKED until Enterprise grant or RF-DETR ratified (see docs/adr/0004)",
            "fallback": "RF-DETR (Apache-2.0) documented as alternative",
            "face": "YuNet/SFace (pending legal, disabled-by-default identity)",
            "plate": "PaddleOCR 3.7.0 PP-OCRv6 + dedicated plate detector (pending artifact)",
        },
        features={
            "smartphone_ip_webcam": True,
            "rtsp_rtsps": True,
            "mjpeg_adapter": True,
            "whip_whep": True,
            "hls_fallback": True,
            "postgres_outbox": False,  # pending migration + relay
            "s3_evidence": False,
        },
    )


@router.get("/api/v1/system/version")
async def system_version() -> dict[str, str]:
    return {"version": "0.1.0", "python": "3.12", "uv": "0.12.3"}
