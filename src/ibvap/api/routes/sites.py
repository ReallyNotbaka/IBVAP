"""Sites CRUD - minimal Phase 2."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError

from ibvap.api.auth import require_api_token

router = APIRouter(prefix="/api/v1/sites", tags=["sites"])

_SITES: dict[str, dict[str, Any]] = {}
SITES = _SITES


class SiteCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    organization_id: str
    timezone: str = "UTC"


@router.post("", response_model=dict[str, Any])
async def create_site(req: SiteCreate, _auth: bool = Depends(require_api_token)) -> dict[str, Any]:
    from ibvap.services.persistence import save_site_to_db

    try:
        org_uuid = uuid.UUID(str(req.organization_id))
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=422, detail="Invalid organization_id UUID") from exc

    sid = str(uuid.uuid4())
    data = {"id": sid, "name": req.name, "organization_id": str(org_uuid), "timezone": req.timezone}
    try:
        await save_site_to_db(data, raise_on_error=True)
    except IntegrityError as exc:
        raise HTTPException(status_code=409, detail="Site conflict or missing organization") from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail="Failed to persist site") from exc
    _SITES[sid] = data
    return data


@router.get("", response_model=list[dict[str, Any]])
async def list_sites() -> list[dict[str, Any]]:
    return list(_SITES.values())
