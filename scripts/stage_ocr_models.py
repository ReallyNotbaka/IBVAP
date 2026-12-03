#!/usr/bin/env python3
"""Pre-stage PaddleOCR 3.7 ONNX models locally for air-gapped edge deployments.

Run once on a connected machine before copying models/ocr/ to offline edge hosts:
    uv run python scripts/stage_ocr_models.py
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from ibvap.core.anpr import (  # noqa: E402
    DEFAULT_DET_MODEL_NAME,
    DEFAULT_OCR_MODELS_DIR,
    DEFAULT_REC_MODEL_NAME,
    OCRReader,
    resolve_local_ocr_model_dirs,
)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _find_cached_model_dir(cache_root: Path, model_name: str) -> Path | None:
    direct = cache_root / "official_models" / model_name
    if (direct / "inference.onnx").is_file() and (direct / "inference.yml").is_file():
        return direct
    for onnx_path in cache_root.rglob("inference.onnx"):
        if onnx_path.parent.name == model_name and (onnx_path.parent / "inference.yml").is_file():
            return onnx_path.parent
    return None


def _stage_dir(src_dir: Path, dst_dir: Path) -> dict[str, object]:
    if dst_dir.exists():
        shutil.rmtree(dst_dir)
    shutil.copytree(src_dir, dst_dir)
    onnx_file = dst_dir / "inference.onnx"
    yml_file = dst_dir / "inference.yml"
    if not onnx_file.is_file() or onnx_file.stat().st_size == 0:
        raise RuntimeError(f"Staged directory {dst_dir} is missing a valid inference.onnx")
    if not yml_file.is_file() or yml_file.stat().st_size == 0:
        raise RuntimeError(f"Staged directory {dst_dir} is missing a valid inference.yml")
    return {
        "model_dir": dst_dir.name,
        "onnx_bytes": onnx_file.stat().st_size,
        "onnx_sha256": _sha256_file(onnx_file),
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Stage PaddleOCR ONNX models for offline ANPR.")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OCR_MODELS_DIR, help="Destination models/ocr dir.")
    parser.add_argument("--det-model", default=DEFAULT_DET_MODEL_NAME, help="Text detection model name.")
    parser.add_argument("--rec-model", default=DEFAULT_REC_MODEL_NAME, help="Text recognition model name.")
    parser.add_argument("--verify-only", action="store_true", help="Only verify already staged local models offline.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out_dir: Path = args.output_dir.resolve()
    det_name: str = args.det_model
    rec_name: str = args.rec_model

    if not args.verify_only:
        with tempfile.TemporaryDirectory(prefix="ibvap_ocr_stage_") as tmp_cache:
            cache_root = Path(tmp_cache)
            os.environ["PADDLE_PDX_CACHE_HOME"] = str(cache_root)
            from paddleocr import PaddleOCR  # pyright: ignore[reportMissingTypeStubs]

            print(f"[stage_ocr_models] Fetching {det_name} + {rec_name} (ONNXRuntime)...")
            _ = PaddleOCR(
                text_detection_model_name=det_name,
                text_recognition_model_name=rec_name,
                engine="onnxruntime",
                device="cpu",
                use_doc_orientation_classify=False,
                use_doc_unwarping=False,
                use_textline_orientation=False,
            )
            det_src = _find_cached_model_dir(cache_root, det_name)
            rec_src = _find_cached_model_dir(cache_root, rec_name)
            if det_src is None or rec_src is None:
                print(
                    f"[stage_ocr_models] ERROR: Could not locate fetched ONNX dirs in {cache_root} "
                    f"(det={det_src}, rec={rec_src}).",
                    file=sys.stderr,
                )
                return 1

            out_dir.mkdir(parents=True, exist_ok=True)
            manifest = {
                "det": _stage_dir(det_src, out_dir / det_name),
                "rec": _stage_dir(rec_src, out_dir / rec_name),
            }
            (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
            print(f"[stage_ocr_models] Staged models to {out_dir}")

    staged = resolve_local_ocr_model_dirs(out_dir, det_name, rec_name)
    if staged is None:
        print(f"[stage_ocr_models] ERROR: Offline models missing under {out_dir}", file=sys.stderr)
        return 1

    import cv2
    import numpy as np

    plate = np.full((60, 220, 3), 245, dtype=np.uint8)
    cv2.putText(plate, "MH12DE1234", (10, 42), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (15, 15, 15), 2)
    reader = OCRReader(models_dir=out_dir, offline=True, det_model_name=det_name, rec_model_name=rec_name)
    cands = reader.recognize(plate)
    print(f"[stage_ocr_models] Offline verification complete: {[c.text for c in cands]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
