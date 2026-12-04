"""QA tests for air-gapped / offline PaddleOCR ANPR loading."""

from __future__ import annotations

import os
import socket
import sys
import types
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from ibvap.api.app import create_app
from ibvap.core.anpr import (
    DEFAULT_DET_MODEL_NAME,
    DEFAULT_REC_MODEL_NAME,
    OCRReader,
    get_anpr_ocr_status,
    resolve_local_ocr_model_dirs,
)


def _sharp_plate_crop() -> np.ndarray:
    img = np.full((50, 160, 3), 245, dtype=np.uint8)
    cv2.putText(img, "WB02AB1234", (6, 35), cv2.FONT_HERSHEY_SIMPLEX, 0.75, (15, 15, 15), 2)
    return img


def _stage_fake_models(root: Path, *, empty_rec: bool = False, include_yml: bool = True) -> tuple[Path, Path]:
    det_dir = root / DEFAULT_DET_MODEL_NAME
    rec_dir = root / DEFAULT_REC_MODEL_NAME
    det_dir.mkdir(parents=True, exist_ok=True)
    rec_dir.mkdir(parents=True, exist_ok=True)
    (det_dir / "inference.onnx").write_bytes(b"fake-onnx-det-weights")
    (rec_dir / "inference.onnx").write_bytes(b"" if empty_rec else b"fake-onnx-rec-weights")
    if include_yml:
        (det_dir / "inference.yml").write_text(f"Global:\n  model_name: {DEFAULT_DET_MODEL_NAME}\n", encoding="utf-8")
        (rec_dir / "inference.yml").write_text(f"Global:\n  model_name: {DEFAULT_REC_MODEL_NAME}\n", encoding="utf-8")
    return det_dir, rec_dir


def test_resolve_local_ocr_model_dirs_validates_non_empty_onnx(tmp_path: Path) -> None:
    assert resolve_local_ocr_model_dirs(tmp_path) is None

    _stage_fake_models(tmp_path, empty_rec=True)
    assert resolve_local_ocr_model_dirs(tmp_path) is None

    det_dir, rec_dir = _stage_fake_models(tmp_path, empty_rec=False)
    resolved = resolve_local_ocr_model_dirs(tmp_path)
    assert resolved == (det_dir, rec_dir)


def test_resolve_local_ocr_model_dirs_requires_inference_yml(tmp_path: Path) -> None:
    """PaddleX requires inference.yml alongside inference.onnx; missing config must not resolve."""
    det_dir, rec_dir = _stage_fake_models(tmp_path, include_yml=False)
    assert resolve_local_ocr_model_dirs(tmp_path) is None
    assert (det_dir / "inference.onnx").is_file() and (rec_dir / "inference.onnx").is_file()


def test_offline_mode_fails_closed_without_network_or_paddle_init(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    constructed = {"count": 0}

    class ShouldNotRunPaddle:
        def __init__(self, **kwargs: object) -> None:
            constructed["count"] += 1

    fake_mod = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = ShouldNotRunPaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)
    monkeypatch.setenv("IBVAP_ANPR_OFFLINE", "1")
    monkeypatch.setenv("IBVAP_ANPR_MODELS_DIR", str(tmp_path))

    def _deny_network(*args: object, **kwargs: object) -> object:
        raise AssertionError("Network access attempted during offline ANPR")

    monkeypatch.setattr(socket, "create_connection", _deny_network)

    reader = OCRReader(ocr_engine=None, device="cpu")
    assert reader.recognize(_sharp_plate_crop()) == []
    assert constructed["count"] == 0
    assert get_anpr_ocr_status() == "missing-offline"


def test_staged_local_models_pass_explicit_dirs_and_disable_hoster_check(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    det_dir, rec_dir = _stage_fake_models(tmp_path)
    captured: dict[str, object] = {}

    class FakeLocalPaddle:
        def __init__(self, **kwargs: object) -> None:
            captured["env_disable_check"] = os.environ.get("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK")
            captured.update(kwargs)

        def predict(self, input: object) -> list[dict[str, object]]:
            del input
            return [
                {
                    "rec_texts": ["WB02AB1234"],
                    "rec_scores": [0.96],
                    "rec_boxes": [[[0, 0], [120, 0], [120, 32], [0, 32]]],
                }
            ]

    fake_mod = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = FakeLocalPaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)
    monkeypatch.delenv("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", raising=False)
    monkeypatch.setenv("IBVAP_ANPR_OFFLINE", "1")
    monkeypatch.setenv("IBVAP_ANPR_MODELS_DIR", str(tmp_path))

    def _deny_network(*args: object, **kwargs: object) -> object:
        raise AssertionError("Network access attempted with staged local models")

    monkeypatch.setattr(socket, "create_connection", _deny_network)

    reader = OCRReader(ocr_engine=None, device="cpu")
    cands = reader.recognize(_sharp_plate_crop())

    assert len(cands) == 1
    assert cands[0].text == "WB02AB1234"
    assert captured["env_disable_check"] == "True"
    assert captured["engine"] == "onnxruntime"
    assert captured["text_detection_model_name"] == DEFAULT_DET_MODEL_NAME
    assert captured["text_detection_model_dir"] == str(det_dir)
    assert captured["text_recognition_model_name"] == DEFAULT_REC_MODEL_NAME
    assert captured["text_recognition_model_dir"] == str(rec_dir)
    assert "lang" not in captured


def test_offline_reader_recovers_after_models_are_staged(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    class FakeLocalPaddle:
        def __init__(self, **kwargs: object) -> None:
            del kwargs

        def predict(self, input: object) -> list[dict[str, object]]:
            del input
            return [
                {
                    "rec_texts": ["DL01CA9999"],
                    "rec_scores": [0.94],
                    "rec_boxes": [[[0, 0], [100, 0], [100, 30], [0, 30]]],
                }
            ]

    fake_mod = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = FakeLocalPaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)

    reader = OCRReader(ocr_engine=None, device="cpu", models_dir=tmp_path, offline=True)
    assert reader.recognize(_sharp_plate_crop()) == []

    _stage_fake_models(tmp_path)
    reader._paddle_last_error_at = 0.0  # pyright: ignore[reportPrivateUsage]
    cands = reader.recognize(_sharp_plate_crop())
    assert [c.text for c in cands] == ["DL01CA9999"]


def test_health_reports_anpr_ocr_staging_status(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("IBVAP_ANPR_MODELS_DIR", str(tmp_path))
    monkeypatch.setenv("IBVAP_ANPR_OFFLINE", "1")
    client: Any = TestClient(create_app())

    r1 = client.get("/api/v1/health")
    assert r1.status_code == 200
    assert r1.json()["checks"]["anpr_ocr"] == "missing-offline"

    _stage_fake_models(tmp_path)
    r2 = client.get("/api/v1/health")
    assert r2.status_code == 200
    assert r2.json()["checks"]["anpr_ocr"] == "staged-offline"


def test_staged_local_models_patch_preimported_paddlex_official_models_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Already-imported paddlex.inference.utils.official_models must also get DISABLE_MODEL_SOURCE_CHECK=True."""
    _stage_fake_models(tmp_path)
    fake_flags = types.ModuleType("paddlex.utils.flags")
    fake_flags.DISABLE_MODEL_SOURCE_CHECK = False  # type: ignore[attr-defined]
    fake_official = types.ModuleType("paddlex.inference.utils.official_models")
    fake_official.DISABLE_MODEL_SOURCE_CHECK = False  # type: ignore[attr-defined]

    class FakeLocalPaddle:
        def __init__(self, **kwargs: object) -> None:
            del kwargs
            assert fake_flags.DISABLE_MODEL_SOURCE_CHECK is True  # type: ignore[attr-defined]
            assert fake_official.DISABLE_MODEL_SOURCE_CHECK is True  # type: ignore[attr-defined]

        def predict(self, input: object) -> list[dict[str, object]]:
            del input
            return []

    fake_paddle_mod = types.ModuleType("paddleocr")
    fake_paddle_mod.PaddleOCR = FakeLocalPaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddlex.utils.flags", fake_flags)
    monkeypatch.setitem(sys.modules, "paddlex.inference.utils.official_models", fake_official)
    monkeypatch.setitem(sys.modules, "paddleocr", fake_paddle_mod)

    reader = OCRReader(ocr_engine=None, device="cpu", models_dir=tmp_path, offline=True)
    assert reader.recognize(_sharp_plate_crop()) == []
    assert fake_flags.DISABLE_MODEL_SOURCE_CHECK is True  # type: ignore[attr-defined]
    assert fake_official.DISABLE_MODEL_SOURCE_CHECK is True  # type: ignore[attr-defined]


def test_online_ocr_disables_slow_model_source_check_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, object] = {}

    class FakeOnlinePaddle:
        def __init__(self, **kwargs: object) -> None:
            captured["env_disable_check"] = os.environ.get("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK")
            captured.update(kwargs)

        def predict(self, input: object) -> list[dict[str, object]]:
            del input
            return []

    fake_mod = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = FakeOnlinePaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)
    monkeypatch.delenv("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", raising=False)
    monkeypatch.delenv("IBVAP_ANPR_OFFLINE", raising=False)

    reader = OCRReader(ocr_engine=None, device="cpu", models_dir=Path("nonexistent_ocr_dir"), offline=False)
    assert reader.recognize(_sharp_plate_crop()) == []
    assert captured["env_disable_check"] == "True"
