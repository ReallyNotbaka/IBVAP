"""System settings and C2 dispatch configuration API routes."""

from __future__ import annotations

import asyncio
from dataclasses import asdict
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, HttpUrl, TypeAdapter, field_validator

from ibvap.api.auth import require_api_token
from ibvap.core.dispatcher import (
    SystemSettings,
    get_settings,
    save_settings,
    test_webhook_connection,
    validate_webhook_url,
)
from ibvap.core.ssrf import DEFAULT_ALLOWED_PORTS, SSRFError, normalize_allowed_ports

router = APIRouter(prefix="/api/v1/system", tags=["system"])


class SettingsUpdate(BaseModel):
    c2_webhook_url: str | None = None
    c2_webhook_enabled: bool | None = None
    c2_min_severity: str | None = Field(default=None, pattern="^(ALL|HIGH|CRITICAL)$")
    detection_confidence_threshold: float | None = Field(default=None, ge=0.1, le=0.95)
    loiter_cooldown_seconds: float | None = Field(default=None, ge=1.0, le=300.0)
    evidence_retention_days: int | None = Field(default=None, ge=1, le=365)
    allowed_stream_ports: list[int] | None = None

    @field_validator("allowed_stream_ports")
    @classmethod
    def _validate_ports(cls, v: list[int] | None) -> list[int] | None:
        if v is None:
            return None
        return normalize_allowed_ports(v)


class WebhookTestRequest(BaseModel):
    url: str


@router.get("/settings", response_model=dict[str, Any])
async def get_system_settings() -> dict[str, Any]:
    """Retrieve runtime settings and C2 dispatch configuration."""
    s = get_settings()
    return {
        "c2_webhook_url": s.c2_webhook_url,
        "c2_webhook_enabled": s.c2_webhook_enabled,
        "c2_min_severity": s.c2_min_severity,
        "detection_confidence_threshold": s.detection_confidence_threshold,
        "loiter_cooldown_seconds": s.loiter_cooldown_seconds,
        "evidence_retention_days": s.evidence_retention_days,
        "allowed_stream_ports": list(s.allowed_stream_ports),
        "default_allowed_stream_ports": sorted(DEFAULT_ALLOWED_PORTS),
    }


_WEBHOOK_URL_ADAPTER: TypeAdapter[HttpUrl] = TypeAdapter(HttpUrl)


def _check_webhook_url_or_400(url: str | None) -> str | None:
    """Task 1 P0 fix-round 1: HttpUrl + SSRF policy check. Raises HTTPException(400).

    Strict: any SSRFError — including transient DNS failure — is a 400 at save
    time. Unresolvable hosts cannot be proven safe, so they are not persisted.
    """
    if url is None or not url.strip():
        return None
    clean = url.strip().strip('"').strip("'")
    try:
        _WEBHOOK_URL_ADAPTER.validate_python(clean)
    except Exception:
        raise HTTPException(status_code=400, detail="Webhook URL must be a valid http:// or https:// URL") from None
    try:
        return validate_webhook_url(clean)
    except SSRFError as e:
        raise HTTPException(status_code=400, detail=f"Webhook URL blocked ({e.code}): {e.safe_message}") from e


@router.post("/settings", response_model=dict[str, Any])
async def update_system_settings(body: SettingsUpdate, _auth: bool = Depends(require_api_token)) -> dict[str, Any]:
    """Update runtime settings and C2 dispatch configuration."""
    current = get_settings()
    fields = body.model_fields_set

    webhook_url = body.c2_webhook_url if "c2_webhook_url" in fields else current.c2_webhook_url
    # Task 1 P0: validate c2_webhook_url on save (blocking DNS resolution offloaded).
    if "c2_webhook_url" in fields:
        webhook_url = await asyncio.to_thread(_check_webhook_url_or_400, webhook_url)

    new_s = SystemSettings(
        c2_webhook_url=webhook_url,
        c2_webhook_enabled=(
            bool(body.c2_webhook_enabled)
            if "c2_webhook_enabled" in fields and body.c2_webhook_enabled is not None
            else current.c2_webhook_enabled
        ),
        c2_min_severity=(
            body.c2_min_severity
            if "c2_min_severity" in fields and body.c2_min_severity is not None
            else current.c2_min_severity
        ),
        detection_confidence_threshold=(
            body.detection_confidence_threshold
            if "detection_confidence_threshold" in fields and body.detection_confidence_threshold is not None
            else current.detection_confidence_threshold
        ),
        loiter_cooldown_seconds=(
            body.loiter_cooldown_seconds
            if "loiter_cooldown_seconds" in fields and body.loiter_cooldown_seconds is not None
            else current.loiter_cooldown_seconds
        ),
        evidence_retention_days=(
            body.evidence_retention_days
            if "evidence_retention_days" in fields and body.evidence_retention_days is not None
            else current.evidence_retention_days
        ),
        allowed_stream_ports=(
            list(body.allowed_stream_ports)
            if "allowed_stream_ports" in fields and body.allowed_stream_ports is not None
            else list(current.allowed_stream_ports)
        ),
    )
    await asyncio.to_thread(save_settings, new_s)
    return {
        "status": "saved",
        "settings": {
            **asdict(new_s),
            "default_allowed_stream_ports": sorted(DEFAULT_ALLOWED_PORTS),
        },
    }


@router.post("/webhook/test", response_model=dict[str, Any])
async def test_c2_webhook(body: WebhookTestRequest, _auth: bool = Depends(require_api_token)) -> dict[str, Any]:
    """Send test alert ping to verify external C2 webhook."""
    try:
        _WEBHOOK_URL_ADAPTER.validate_python(body.url)
    except Exception:
        raise HTTPException(status_code=400, detail="Webhook URL must be a valid http:// or https:// URL") from None
    try:
        return await test_webhook_connection(body.url)
    except SSRFError as e:
        if e.code in ("dns_failed", "unreachable"):
            return {
                "success": False,
                "status_code": 0,
                "elapsed_ms": 0.0,
                "message": f"Connection failed: {e.safe_message}",
            }
        raise HTTPException(status_code=400, detail=f"Webhook URL blocked ({e.code}): {e.safe_message}") from e
