"""Shared ONNX Runtime session configuration, EP selection, and GPU FP16 cache."""

from __future__ import annotations

import logging
import os
import sys
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import onnxruntime as ort  # pyright: ignore[reportMissingTypeStubs]

logger = logging.getLogger(__name__)

_TRUTHY_FLAGS = frozenset({"1", "true", "yes", "on"})


def build_session_options(intra_threads: int | None = None) -> Any:
    """Create tuned ONNX Runtime SessionOptions for CPU/GPU execution."""
    ort_mod: Any = ort
    opts: Any = ort_mod.SessionOptions()
    opts.graph_optimization_level = ort_mod.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.enable_mem_pattern = True
    opts.enable_cpu_mem_arena = True
    opts.intra_op_num_threads = intra_threads or min(4, os.cpu_count() or 4)
    return opts


def select_ort_providers(
    available: list[str] | None = None,
    explicit_providers: list[str] | None = None,
) -> tuple[list[str], list[dict[str, Any]] | None, str]:
    """Choose execution providers ordered by empirically verified platform throughput.

    Returns ``(providers, provider_options, runtime_label)``.
    """
    ort_mod: Any = ort
    avail = available if available is not None else [str(p) for p in ort_mod.get_available_providers()]

    if explicit_providers is not None:
        prov = list(explicit_providers)
    elif sys.platform == "win32":
        # DirectML + FP16 outperforms WDDM CUDA EP by ~3-4x on Windows ORT builds.
        if "DmlExecutionProvider" in avail:
            prov = ["DmlExecutionProvider", "CPUExecutionProvider"]
        elif "CUDAExecutionProvider" in avail:
            prov = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        elif "OpenVINOExecutionProvider" in avail:
            prov = ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
        else:
            prov = ["CPUExecutionProvider"]
    else:
        if "CUDAExecutionProvider" in avail:
            prov = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        elif "OpenVINOExecutionProvider" in avail:
            prov = ["OpenVINOExecutionProvider", "CPUExecutionProvider"]
        elif "DmlExecutionProvider" in avail:
            prov = ["DmlExecutionProvider", "CPUExecutionProvider"]
        else:
            prov = ["CPUExecutionProvider"]

    has_dml = "DmlExecutionProvider" in prov
    prov_opts: list[dict[str, Any]] | None = (
        [{"device_id": 0} if p == "DmlExecutionProvider" else {} for p in prov] if has_dml else None
    )

    if "CUDAExecutionProvider" in prov:
        runtime = "cuda"
    elif "DmlExecutionProvider" in prov:
        runtime = "directml"
    elif "OpenVINOExecutionProvider" in prov:
        runtime = "openvino"
    else:
        runtime = "cpu"
    return prov, prov_opts, runtime


def runtime_from_active_providers(active_providers: list[str]) -> str:
    """Normalize ORT active provider list into canonical IBVAP runtime label."""
    if "DmlExecutionProvider" in active_providers:
        return "directml"
    if "CUDAExecutionProvider" in active_providers:
        return "cuda"
    if "OpenVINOExecutionProvider" in active_providers:
        return "openvino"
    return "cpu"


def _default_cache_dir(cache_dir: Path | None = None) -> Path:
    if cache_dir is not None:
        return cache_dir
    return Path(os.getenv("IBVAP_MODEL_CACHE_DIR", "data/model_cache"))


def _strip_initializer_inputs(model: Any) -> bool:
    """Remove initializer names erroneously listed in graph.input (common in legacy exports)."""
    init_names = {init.name for init in model.graph.initializer}
    kept = [inp for inp in model.graph.input if inp.name not in init_names]
    if len(kept) == len(model.graph.input):
        return False
    del model.graph.input[:]
    model.graph.input.extend(kept)
    return True


def _model_has_fp16_weights(model: Any) -> bool:
    """Return True if the ONNX graph already uses float16 tensor initializers."""
    return any(int(getattr(init, "data_type", 0)) == 10 for init in model.graph.initializer)


def prepare_cached_ort_model(
    model_path: str | Path,
    *,
    fp16: bool = False,
    strip_initializer_inputs: bool = False,
    cache_dir: Path | None = None,
) -> Path:
    """Build or reuse a cached ONNX graph under ``data/model_cache`` without mutating ``models/``.

    Leaves source weight files untouched so SHA-256 verification remains exact.
    """
    src = Path(model_path)
    if not src.exists():
        return src
    if os.getenv("IBVAP_DISABLE_FP16", "").strip().lower() in _TRUTHY_FLAGS:
        fp16 = False
    if not fp16 and not strip_initializer_inputs:
        return src

    try:
        st = src.stat()
    except OSError:
        return src
    if st.st_size < 1024:
        return src

    tag = "fp16" if fp16 else "clean"
    target_dir = _default_cache_dir(cache_dir)
    cached = target_dir / f"{src.stem}.{st.st_size}_{st.st_mtime_ns}.{tag}.onnx"
    try:
        if cached.exists() and cached.stat().st_size > 1024:
            return cached
    except OSError:
        pass

    try:
        import onnx  # pyright: ignore[reportMissingTypeStubs]

        onnx_mod: Any = onnx
        model: Any = onnx_mod.load(str(src))
        changed = False
        if strip_initializer_inputs:
            changed = _strip_initializer_inputs(model) or changed
        if fp16 and not _model_has_fp16_weights(model):
            from onnxruntime.transformers import float16  # pyright: ignore[reportMissingTypeStubs]

            float16_mod: Any = float16
            model = float16_mod.convert_float_to_float16(model, keep_io_types=True)
            changed = True

        if not changed:
            return src

        target_dir.mkdir(parents=True, exist_ok=True)
        tmp = cached.with_name(f"{cached.name}.{uuid.uuid4().hex[:8]}.tmp")
        try:
            onnx_mod.save(model, str(tmp))
            tmp.replace(cached)
        finally:
            tmp.unlink(missing_ok=True)
        return cached
    except Exception as exc:
        logger.debug("onnx_cache_prepare_skipped model=%s reason=%s", src, str(exc)[:160])
        return src


def setup_static_iobinding(
    session: Any,
    *,
    runtime: str,
) -> tuple[Any | None, np.ndarray | None, Any | None]:
    """Preallocate static CPU output buffer + OrtValue + IOBinding for single-output GPU sessions."""
    if runtime == "cpu":
        return None, None, None
    try:
        outputs_meta: list[Any] = list(session.get_outputs())
        if len(outputs_meta) != 1:
            return None, None, None
        raw_shape: list[Any] = list(outputs_meta[0].shape)
        if not raw_shape or any(not isinstance(d, int) or d <= 0 for d in raw_shape):
            return None, None, None
        shape = tuple(int(d) for d in raw_shape)
        out_buf = np.empty(shape, dtype=np.float32)
        ort_mod: Any = ort
        out_ort: Any = ort_mod.OrtValue.ortvalue_from_numpy(out_buf, "cpu", 0)
        io_binding: Any = session.io_binding()
        return io_binding, out_buf, out_ort
    except Exception:
        return None, None, None
