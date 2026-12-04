from __future__ import annotations

from typing import Any

import cv2
import numpy as np
import pytest

from ibvap.core.anpr import ANPRPipeline, OCRReader, PlateCandidate, PlateDetector, PlateResult, normalize_plate


def fake_reader() -> OCRReader:
    return OCRReader(
        ocr_engine=lambda crop: [
            PlateCandidate(
                text="MH12DE1234",
                confidence=0.95,
                quality=float(cv2.Laplacian(cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()),
                bbox_norm=(0.0, 0.0, 1.0, 1.0),
            )
        ]
    )


def test_normalize_plate_diverse_inputs() -> None:
    assert normalize_plate("mh 01 ab 1234") == "MH01AB1234"
    assert normalize_plate("dl-8c-aa-1111") == "DL8CAA1111"
    assert normalize_plate("KA.05.NB.9999") == "KA05NB9999"
    assert normalize_plate("abc-123") == "ABC123"
    assert normalize_plate("AB12") == "AB12"
    assert normalize_plate("!!!") == ""
    assert normalize_plate("   ") == ""


def test_plate_detector_empty_and_blank_crops() -> None:
    detector = PlateDetector()

    # Empty array
    assert detector.detect(np.zeros((0, 0, 3), dtype=np.uint8)) == []

    # Tiny crop below minimum dimensions
    assert detector.detect(np.zeros((10, 10, 3), dtype=np.uint8)) == []

    # Blank solid color crop
    blank = np.full((200, 300, 3), 128, dtype=np.uint8)
    assert detector.detect(blank) == []


def test_plate_detector_synthetic_plate_localization() -> None:
    detector = PlateDetector()

    # Synthetic vehicle crop (h=200, w=300) with plate at (75, 130) to (225, 170)
    # Plate size: w=150, h=40, aspect=3.75, area=6000 (10% of total area)
    vehicle_crop = np.full((200, 300, 3), 100, dtype=np.uint8)
    cv2.rectangle(vehicle_crop, (75, 130), (225, 170), (240, 240, 240), -1)
    cv2.rectangle(vehicle_crop, (75, 130), (225, 170), (20, 20, 20), 2)
    cv2.putText(vehicle_crop, "MH01AB1234", (80, 160), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (10, 10, 10), 2)

    boxes = detector.detect(vehicle_crop)
    assert len(boxes) >= 1

    x1_n, y1_n, x2_n, y2_n = boxes[0]
    # Check normalized bounds are reasonable approximations of the synthetic plate
    assert 0.15 <= x1_n <= 0.35
    assert 0.55 <= y1_n <= 0.75
    assert 0.65 <= x2_n <= 0.85
    assert 0.75 <= y2_n <= 0.95


def test_ocr_reader_quality_gate() -> None:
    ocr = fake_reader()

    # Uniform image has 0 Laplacian variance
    flat_img = np.full((40, 150, 3), 200, dtype=np.uint8)
    assert ocr.check_quality(flat_img) < 10.0
    assert ocr.recognize(flat_img) == []

    # Blurred / low contrast plate
    blurred = cv2.GaussianBlur(flat_img, (15, 15), 0)
    assert ocr.check_quality(blurred) < 10.0
    assert ocr.recognize(blurred) == []


def test_ocr_reader_recognition() -> None:
    ocr = fake_reader()

    # Synthetic plate crop
    plate_crop = np.full((40, 160, 3), 240, dtype=np.uint8)
    cv2.putText(plate_crop, "MH12DE1234", (5, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (15, 15, 15), 2)

    assert ocr.check_quality(plate_crop) >= 10.0
    candidates = ocr.recognize(plate_crop)
    assert len(candidates) >= 1
    assert len(candidates[0].text) >= 4
    assert candidates[0].confidence > 0.0


def test_multiframe_temporal_consensus() -> None:
    pipeline = ANPRPipeline()

    # Feed sequence with noise
    stream = ["MH01AB1234", "MH01AB1234", "MH01AB123X", "MH01AB1234", "MH01AB1234"]
    consensus = ""
    for item in stream:
        consensus = pipeline.consensus_for(vehicle_id=1, text=item)
    assert consensus == "MH01AB1234"

    # Test sliding window shift: feed 12 new items
    for _ in range(12):
        consensus = pipeline.consensus_for(vehicle_id=1, text="KA05NB9999")
    assert consensus == "KA05NB9999"


def test_anpr_pipeline_end_to_end() -> None:
    pipeline = ANPRPipeline(ocr=fake_reader())

    vehicle_crop = np.full((200, 300, 3), 90, dtype=np.uint8)
    cv2.rectangle(vehicle_crop, (75, 130), (225, 170), (240, 240, 240), -1)
    cv2.rectangle(vehicle_crop, (75, 130), (225, 170), (20, 20, 20), 2)
    cv2.putText(vehicle_crop, "MH01AB1234", (80, 160), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (10, 10, 10), 2)

    first = pipeline.process_vehicle_crop(vehicle_crop, vehicle_id=42)
    assert first is not None
    # Single vote must not report a consensus yet (A5: no single-sample lock).
    assert first.consensus is None

    result = pipeline.process_vehicle_crop(vehicle_crop, vehicle_id=42)
    assert result is not None
    assert isinstance(result, PlateResult)
    assert len(result.plate_text) >= 4
    assert result.consensus == "MH12DE1234"
    assert len(result.candidates) >= 1
    assert result.quality >= 10.0


def test_history_scoped_per_epoch() -> None:
    """Votes from a previous stream epoch must not outvote a new vehicle reusing the id."""
    pipeline = ANPRPipeline(ocr=fake_reader())
    for _ in range(10):
        pipeline.consensus_for(7, "OLDPLATE1", stream_epoch=1)
    # New epoch: the 10 old votes must neither decide nor linger.
    assert pipeline.consensus_for(7, "NEWPLATE2", stream_epoch=2) == "NEWPLATE2"
    assert all(k[0] == 2 for k in pipeline._history)  # pyright: ignore[reportPrivateUsage]
    assert pipeline.consensus_for(7, "NEWPLATE2", stream_epoch=2) == "NEWPLATE2"


class _NoBoxDetector:
    def detect(self, crop: np.ndarray) -> list[tuple[float, float, float, float]]:
        return []


def test_no_detector_box_no_fallback() -> None:
    """Zero plate boxes means no result - never OCR a blind center crop."""
    pipeline = ANPRPipeline(detector=_NoBoxDetector(), ocr=fake_reader())  # type: ignore[arg-type]
    rng = np.random.default_rng(5)
    textured = rng.integers(0, 255, (200, 300, 3), dtype=np.uint8)
    assert pipeline.process_vehicle_crop(textured, vehicle_id=9) is None


def test_anpr_warmup_runs_detector() -> None:
    """warmup() exercises the plate detector without needing vehicles."""
    pipeline = ANPRPipeline(detector=_NoBoxDetector(), ocr=fake_reader())  # type: ignore[arg-type]
    assert pipeline.warmup() is None
    blank = np.zeros((120, 160, 3), dtype=np.uint8)
    assert pipeline.detector.detect(blank) == []


def test_anpr_warmup_swallows_detector_failure() -> None:
    """A broken detector must not kill worker start."""

    class ExplodingDetector:
        def detect(self, crop: np.ndarray) -> list[tuple[float, float, float, float]]:
            raise RuntimeError("detector exploded")

    pipeline = ANPRPipeline(detector=ExplodingDetector(), ocr=fake_reader())  # type: ignore[arg-type]
    assert pipeline.warmup() is None


def test_anpr_warmup_never_touches_paddle(monkeypatch: pytest.MonkeyPatch) -> None:
    """warmup() must not construct PaddleOCR (slow, crash-prone) - engine stays lazy."""
    import sys
    import types

    class Exploding:
        def __init__(self, **kw: object) -> None:
            raise OSError("no CUDA")

    fake_mod: Any = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = Exploding
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)
    pipeline = ANPRPipeline(ocr=OCRReader(ocr_engine=None, device="cpu"))
    assert pipeline.warmup() is None


def test_paddle_construction_serialized(monkeypatch: pytest.MonkeyPatch) -> None:
    """Concurrent first-use PaddleOCR construction must not overlap."""
    import sys
    import threading
    import time
    import types

    state = {"inside": 0, "max_inside": 0}

    class SlowCtor:
        def __init__(self, **kw: object) -> None:
            state["inside"] += 1
            state["max_inside"] = max(state["max_inside"], state["inside"])
            time.sleep(0.05)
            state["inside"] -= 1

        def predict(self, input: object) -> list[Any]:
            return []

    fake_mod: Any = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = SlowCtor
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)
    readers = [OCRReader(ocr_engine=None, device="cpu") for _ in range(3)]
    rng = np.random.default_rng(9)
    crop = rng.integers(0, 255, (40, 160, 3), dtype=np.uint8)
    threads = [threading.Thread(target=r.recognize, args=(crop,)) for r in readers]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10.0)
    assert state["max_inside"] == 1


def test_anpr_pipeline_empty_and_blank() -> None:
    pipeline = ANPRPipeline(ocr=fake_reader())

    assert pipeline.process_vehicle_crop(np.zeros((0, 0, 3), dtype=np.uint8), vehicle_id=1) is None

    blank = np.full((200, 300, 3), 100, dtype=np.uint8)
    assert pipeline.process_vehicle_crop(blank, vehicle_id=1) is None


def test_ocr_reader_uses_onnxruntime_engine(monkeypatch: pytest.MonkeyPatch) -> None:
    """OCRReader must configure PaddleOCR with engine='onnxruntime' to avoid missing paddlepaddle crash."""
    captured_kwargs: dict[str, Any] = {}

    class FakePaddle:
        def __init__(self, **kwargs: object) -> None:
            captured_kwargs.update(kwargs)

        def predict(self, input: object) -> list[dict[str, Any]]:
            return [
                {
                    "rec_texts": ["KA01AB1234"],
                    "rec_scores": [0.95],
                    "rec_boxes": [[[0, 0], [100, 0], [100, 30], [0, 30]]],
                }
            ]

    import sys
    import types

    fake_mod: Any = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = FakePaddle
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)

    reader = OCRReader(ocr_engine=None, device="cpu")
    # High-quality sharp test image
    img = np.full((50, 150, 3), 255, dtype=np.uint8)
    cv2.putText(img, "KA01AB1234", (5, 35), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 0, 0), 2)
    cands = reader.recognize(img)

    assert captured_kwargs.get("engine") == "onnxruntime"
    assert len(cands) == 1
    assert cands[0].text == "KA01AB1234"


def test_plate_detector_wider_aspect_and_area_ratios() -> None:
    """Plate detector must detect 2-row plates (aspect ~1.4) and small plates on large trucks (area ratio ~0.005)."""
    detector = PlateDetector()

    # Two-row plate: 70x50 -> aspect 1.4, area 3500 in 200x300 (total area 60000, ratio 0.058)
    crop_2row = np.full((200, 300, 3), 100, dtype=np.uint8)
    cv2.rectangle(crop_2row, (100, 100), (170, 150), (250, 250, 250), -1)
    cv2.rectangle(crop_2row, (100, 100), (170, 150), (10, 10, 10), 2)
    cv2.putText(crop_2row, "DL01", (105, 122), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1)
    cv2.putText(crop_2row, "AB12", (105, 142), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 0), 1)

    boxes = detector.detect(crop_2row)
    assert len(boxes) >= 1, "Failed to detect 2-row plate with aspect ~1.4"


def test_anpr_prefers_alphanumeric_plates_over_brand_decals() -> None:
    """Brand badges / stickers like IVECO or WESTOLOTTO must never beat real alphanumeric plates."""
    import numpy as np

    class _MixedOCR(OCRReader):
        def recognize(self, plate_crop: np.ndarray) -> list[PlateCandidate]:
            del plate_crop
            return [
                PlateCandidate(text="IVECO", confidence=1.0, quality=120.0, bbox_norm=(0.0, 0.0, 1.0, 0.5)),
                PlateCandidate(text="WESTOL", confidence=1.0, quality=120.0, bbox_norm=(0.0, 0.0, 1.0, 0.5)),
                PlateCandidate(text="AP48955", confidence=0.95, quality=110.0, bbox_norm=(0.1, 0.5, 0.9, 1.0)),
            ]

    class _StubPlateDet(PlateDetector):
        def detect(self, vehicle_crop: np.ndarray) -> list[tuple[float, float, float, float]]:
            del vehicle_crop
            return [(0.2, 0.6, 0.8, 0.8)]

    pipeline = ANPRPipeline(detector=_StubPlateDet(), ocr=_MixedOCR())
    crop = np.full((120, 200, 3), 120, dtype=np.uint8)

    res1 = pipeline.process_vehicle_crop(crop, vehicle_id=1)
    res2 = pipeline.process_vehicle_crop(crop, vehicle_id=1)
    assert res1 is not None and res1.plate_text == "AP48955"
    assert res2 is not None and res2.consensus == "AP48955"


def test_anpr_rejects_pure_alpha_brand_word_alone() -> None:
    """A lone vehicle brand badge with zero digits must not be reported as a plate."""

    class _BrandOnlyOCR(OCRReader):
        def recognize(self, plate_crop: np.ndarray) -> list[PlateCandidate]:
            del plate_crop
            return [PlateCandidate(text="IVECO", confidence=1.0, quality=120.0, bbox_norm=(0.0, 0.0, 1.0, 1.0))]

    class _StubPlateDet(PlateDetector):
        def detect(self, vehicle_crop: np.ndarray) -> list[tuple[float, float, float, float]]:
            del vehicle_crop
            return [(0.2, 0.5, 0.8, 0.7)]

    pipeline = ANPRPipeline(detector=_StubPlateDet(), ocr=_BrandOnlyOCR())
    crop = np.full((120, 200, 3), 120, dtype=np.uint8)
    assert pipeline.process_vehicle_crop(crop, vehicle_id=2) is None


def test_ocr_reader_merges_two_line_stacked_plates(monkeypatch: pytest.MonkeyPatch) -> None:
    """Two-line stacked plates inside one box merge into a single normalized plate candidate."""
    import sys
    import types

    class _TwoLinePaddle:
        def __init__(self, **kwargs: object) -> None:
            del kwargs

        def predict(self, input: object) -> list[dict[str, Any]]:
            del input
            return [
                {
                    "rec_texts": ["MH12", "DE1234"],
                    "rec_scores": [0.96, 0.94],
                    "rec_boxes": [
                        [[20, 10], [110, 10], [110, 35], [20, 35]],
                        [[15, 42], [125, 42], [125, 70], [15, 70]],
                    ],
                }
            ]

    fake_mod = types.ModuleType("paddleocr")
    fake_mod.PaddleOCR = _TwoLinePaddle  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_mod)

    reader = OCRReader(ocr_engine=None, device="cpu")
    img = np.full((80, 140, 3), 240, dtype=np.uint8)
    cv2.putText(img, "MH12", (20, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (10, 10, 10), 2)
    cv2.putText(img, "DE1234", (15, 65), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (10, 10, 10), 2)
    cands = reader.recognize(img)
    assert any(c.text == "MH12DE1234" for c in cands)
