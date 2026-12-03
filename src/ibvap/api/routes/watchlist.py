"""Watchlist API routes - Biometric enrollment, query, and un-enrollment."""

from __future__ import annotations

import asyncio
import base64
import threading
import time
import uuid
from typing import Any, cast

import cv2
import numpy as np
import structlog
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Response, UploadFile
from pydantic import BaseModel, Field

from ibvap.api.auth import require_api_token
from ibvap.core.face import FaceDetector, FaceRecognizer
from ibvap.core.watchlist import (
    TargetType,
    ThreatLevel,
    WatchlistEntry,
    get_watchlist_store,
    normalize_plate_string,
)

router = APIRouter(prefix="/api/v1/watchlist", tags=["watchlist"])

logger = structlog.get_logger(__name__)

# Bound per-photo in-memory reads (photos are small; models/uploads handle large files).
MAX_PHOTO_BYTES = 10 * 1024 * 1024
MAX_PHOTO_DIM = 1920

_detector: FaceDetector | None = None
_recognizer: FaceRecognizer | None = None
_FACE_MODELS_LOCK = threading.Lock()


def _get_face_models() -> tuple[FaceDetector, FaceRecognizer]:
    global _detector, _recognizer
    with _FACE_MODELS_LOCK:
        if _detector is None:
            _detector = FaceDetector()
        if _recognizer is None:
            _recognizer = FaceRecognizer()
        return _detector, _recognizer


class WatchlistSummaryItem(BaseModel):
    id: str
    name: str
    threat_level: str
    notes: str
    created_at: float
    photo_count: int
    thumbnail_b64: str
    sight_count: int
    last_sighted: float | None
    target_type: str = "face"
    plate_number: str | None = None
    vehicle_description: str | None = None


class WatchlistResponse(BaseModel):
    # Task 5 fix-round 1: uniform paginated envelope key `items` (was `entries`).
    items: list[WatchlistSummaryItem]
    total: int = 0
    limit: int = 50
    offset: int = 0


class PlateEnrollRequest(BaseModel):
    name: str
    plate_number: str
    threat_level: str = "HIGH"
    notes: str = ""
    vehicle_description: str | None = None
    thumbnail_b64: str | None = Field(default=None, max_length=256_000)


@router.get("", response_model=WatchlistResponse)
def list_watchlist(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
) -> WatchlistResponse:
    store = get_watchlist_store()
    items: list[WatchlistSummaryItem] = []
    for e in store.list_entries():
        items.append(
            WatchlistSummaryItem(
                id=e.id,
                name=e.name,
                threat_level=e.threat_level.value,
                notes=e.notes,
                created_at=e.created_at,
                photo_count=len(e.gallery),
                thumbnail_b64=e.thumbnail_b64,
                sight_count=e.sight_count,
                last_sighted=e.last_sighted,
                target_type=e.target_type.value,
                plate_number=e.plate_number,
                vehicle_description=e.vehicle_description,
            )
        )
    # Task 5: bounded page (OOM-safe) + total; uniform `items` envelope key.
    total = len(items)
    return WatchlistResponse(items=items[offset : offset + limit], total=total, limit=limit, offset=offset)


@router.post("/enroll-plate", status_code=201)
def enroll_plate(
    req: PlateEnrollRequest, response: Response, _auth: bool = Depends(require_api_token)
) -> dict[str, Any]:
    name = req.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail={"code": "empty_name", "message": "Target name cannot be empty"})
    raw_plate = req.plate_number.strip()
    if not raw_plate:
        raise HTTPException(status_code=400, detail={"code": "empty_plate", "message": "License plate cannot be empty"})

    norm_plate = normalize_plate_string(raw_plate)
    if len(norm_plate) < 3:
        raise HTTPException(
            status_code=400,
            detail={"code": "plate_too_short", "message": "Plate must have at least 3 alphanumeric characters"},
        )

    try:
        threat = ThreatLevel(req.threat_level.upper())
    except ValueError:
        threat = ThreatLevel.HIGH

    store = get_watchlist_store()
    entry_id = str(uuid.uuid4())
    entry = WatchlistEntry(
        id=entry_id,
        name=name,
        threat_level=threat,
        notes=req.notes.strip(),
        target_type=TargetType.PLATE,
        plate_number=raw_plate.upper(),
        normalized_plate=norm_plate,
        vehicle_description=req.vehicle_description.strip() if req.vehicle_description else None,
        thumbnail_b64=req.thumbnail_b64 or "",
    )
    store.add_entry(entry)
    logger.info("enrolled_plate_target", entry_id=entry_id, plate=norm_plate, name=name)
    response.headers["Location"] = f"/api/v1/watchlist/{entry_id}"
    return {
        "status": "enrolled",
        "entry_id": entry_id,
        "name": name,
        "plate_number": entry.plate_number,
        "threat_level": entry.threat_level.value,
        "target_type": "plate",
    }


@router.post("/enroll", status_code=201)
async def enroll_suspect(
    response: Response,
    name: str = Form(...),
    threat_level: str = Form("HIGH"),
    notes: str = Form(""),
    photos: list[UploadFile] = File(...),  # noqa: B008 - FastAPI idiomatic dependency
    _auth: bool = Depends(require_api_token),
) -> dict[str, Any]:
    if not photos:
        raise HTTPException(
            status_code=400,
            detail={"code": "photo_required", "message": "At least one photo is required for biometric enrollment"},
        )
    if len(photos) > 5:
        raise HTTPException(
            status_code=400, detail={"code": "too_many_photos", "message": "Maximum 5 photos allowed per suspect"}
        )

    name = name.strip()
    if not name:
        raise HTTPException(status_code=400, detail={"code": "empty_name", "message": "Name cannot be empty"})

    try:
        level = ThreatLevel(threat_level.upper())
    except ValueError:
        # Backward compat: invalid levels fall back to HIGH (do NOT 400 to avoid breaking clients).
        logger.warning("invalid_threat_level_fallback", threat_level=threat_level)
        level = ThreatLevel.HIGH

    detector, recognizer = await asyncio.to_thread(_get_face_models)
    gallery: list[np.ndarray] = []
    thumbnail_b64 = ""
    rejection_reasons: list[str] = []

    for idx, photo in enumerate(photos):
        # Bounded read: fail fast on oversize instead of unbounded buffering.
        content = await photo.read(MAX_PHOTO_BYTES + 1)
        if len(content) > MAX_PHOTO_BYTES:
            rejection_reasons.append(f"Photo {idx + 1}: file too large (max 10MB)")
            continue
        if not content:
            rejection_reasons.append(f"Photo {idx + 1}: unreadable image file")
            continue

        def _decode_and_detect(payload: bytes) -> tuple[np.ndarray | None, list[Any]]:
            arr = np.frombuffer(payload, dtype=np.uint8)
            img = cast("np.ndarray | None", cv2.imdecode(arr, cv2.IMREAD_COLOR))
            if img is None or img.size == 0:
                return None, []
            # Downscale oversized enrollment photos to bound CPU/memory.
            h0, w0 = img.shape[:2]
            scale = min(1.0, MAX_PHOTO_DIM / max(h0, w0))
            if scale < 1.0:
                img = cv2.resize(img, (int(w0 * scale), int(h0 * scale)), interpolation=cv2.INTER_LINEAR)
            return img, detector.detect(img)

        img, faces = await asyncio.to_thread(_decode_and_detect, bytes(content))
        if img is None or img.size == 0:
            rejection_reasons.append(f"Photo {idx + 1}: unreadable image file")
            continue

        h, w = img.shape[:2]
        if not faces:
            rejection_reasons.append(f"Photo {idx + 1}: no face detected")
            continue

        # Find largest face by area
        best_face = max(faces, key=lambda f: (f.bbox_norm[2] - f.bbox_norm[0]) * (f.bbox_norm[3] - f.bbox_norm[1]))
        bx1, by1, bx2, by2 = best_face.bbox_norm
        fw = (bx2 - bx1) * w
        fh = (by2 - by1) * h

        # Quality Gating
        if fw < 40 or fh < 40:
            rejection_reasons.append(f"Photo {idx + 1}: face too small ({int(fw)}x{int(fh)} < 40x40)")
            continue

        if abs(best_face.quality.pose_yaw) > 40.0:
            rejection_reasons.append(f"Photo {idx + 1}: head turned too far ({best_face.quality.pose_yaw:.1f} deg)")
            continue

        if best_face.quality.blur < 15.0:
            rejection_reasons.append(f"Photo {idx + 1}: image too blurry (blur {best_face.quality.blur:.1f} < 15.0)")
            continue

        # Extract 128-d embedding (blocking CPU — offload from event loop).
        def _embed(image: np.ndarray, face: Any) -> tuple[np.ndarray, np.ndarray]:
            aligned = recognizer.align_crop(image, face)
            feat = recognizer.extract_feature(aligned).flatten()
            return aligned, feat

        aligned, feat = await asyncio.to_thread(_embed, img, best_face)
        feat_norm = float(np.linalg.norm(feat))
        if feat_norm > 0:
            feat = feat / feat_norm
            gallery.append(feat)

            # Generate thumbnail from first valid aligned crop
            if not thumbnail_b64:
                thumb: np.ndarray = cv2.resize(aligned, (96, 96))
                ok, encoded = cv2.imencode(".jpg", thumb, [int(cv2.IMWRITE_JPEG_QUALITY), 80])
                if ok:
                    thumbnail_b64 = base64.b64encode(encoded.tobytes()).decode("ascii")

    if not gallery:
        msg = "No suitable faces found for enrollment. " + "; ".join(rejection_reasons)
        raise HTTPException(status_code=400, detail={"code": "no_face_detected", "message": msg})

    suspect_id = f"suspect-{uuid.uuid4().hex[:8]}"
    entry = WatchlistEntry(
        id=suspect_id,
        name=name,
        threat_level=level,
        notes=notes,
        created_at=time.time(),
        gallery=gallery,
        thumbnail_b64=thumbnail_b64,
    )
    await asyncio.to_thread(get_watchlist_store().add_entry, entry)

    response.headers["Location"] = f"/api/v1/watchlist/{suspect_id}"
    return {
        "status": "enrolled",
        "entry": {
            "id": entry.id,
            "name": entry.name,
            "threat_level": entry.threat_level.value,
            "notes": entry.notes,
            "photo_count": len(entry.gallery),
            "thumbnail_b64": entry.thumbnail_b64,
        },
    }


@router.delete("/{entry_id}")
def delete_suspect(entry_id: str, _auth: bool = Depends(require_api_token)) -> dict[str, Any]:
    # Task 1 P0: mutating route now behind API-token guard.
    store = get_watchlist_store()
    removed = store.remove_entry(entry_id)
    if not removed:
        raise HTTPException(
            status_code=404, detail={"code": "suspect_not_found", "message": f"Suspect with ID '{entry_id}' not found"}
        )
    return {"status": "removed", "id": entry_id}
