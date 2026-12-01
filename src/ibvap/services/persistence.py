"""Persistence service for IBVAP cameras, zones, and security events.

Bridges the in-memory streaming context with durable database storage
(PostgreSQL or SQLite WAL fallback), ensuring cameras, fences, and
timeline alerts survive application and service restarts.
"""

from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
import weakref
from typing import Any

import structlog
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from ibvap.config import Settings
from ibvap.core.camera_state import CameraState, CameraStateMachine
from ibvap.db import get_sessionmaker, init_db
from ibvap.events.outbox import (
    _DEDUP_EVENT_INDEX,
    _DEDUP_OUTBOX_INDEX,
    _EVENTS,
    _OUTBOX,
    _OUTBOX_ID_INDEX,
    OutboxEntry,
)
from ibvap.events.outbox import _LOCK as OUTBOX_LOCK
from ibvap.models import Camera as DBCamera
from ibvap.models import CredentialReference, Organization, Site
from ibvap.models import Outbox as DBOutbox
from ibvap.services.stream_worker import (
    _CAMERAS,
    _PLAYBACK,
    _STATE_MACHINES,
    _start_camera_worker,
)

logger = structlog.get_logger(__name__)

DEFAULT_SITE_ID = uuid.UUID("00000000-0000-0000-0000-000000000001")


class _ReentrantAsyncLock:
    """Serialize SQLite StaticPool async DB operations per event loop cleanly."""

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._owner: asyncio.Task[Any] | None = None
        self._depth = 0

    @contextlib.asynccontextmanager
    async def hold(self):
        task = asyncio.current_task()
        if task is not None and self._owner is task:
            self._depth += 1
            try:
                yield
            finally:
                self._depth -= 1
            return
        async with self._lock:
            self._owner = task
            self._depth = 1
            try:
                yield
            finally:
                self._depth = 0
                self._owner = None


_LOOP_DB_LOCKS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, _ReentrantAsyncLock] = weakref.WeakKeyDictionary()


@contextlib.asynccontextmanager
async def _db_write_guard():
    loop = asyncio.get_running_loop()
    holder = _LOOP_DB_LOCKS.get(loop)
    if holder is None:
        holder = _ReentrantAsyncLock()
        _LOOP_DB_LOCKS[loop] = holder
    async with holder.hold():
        yield


async def ensure_default_hierarchy(settings: Settings | None = None) -> uuid.UUID:
    """Ensure at least one Organization and Site exists for foreign keys."""
    async with _db_write_guard():
        sm = get_sessionmaker(settings)
        async with sm() as session:
            # Check if default site exists
            res = await session.execute(select(Site).where(Site.id == DEFAULT_SITE_ID))
            site = res.scalar_one_or_none()
            if site is not None:
                return site.id

            # Check or create default Organization
            org_res = await session.execute(select(Organization).limit(1))
            org = org_res.scalar_one_or_none()
            if org is None:
                org = Organization(name="Default Border Command")
                session.add(org)
                await session.flush()

            # Create default Site with deterministic UUID
            new_site = Site(
                id=DEFAULT_SITE_ID,
                organization_id=org.id,
                name="Default Operational Post",
                timezone="UTC",
            )
            session.add(new_site)
            try:
                await session.commit()
                return new_site.id
            except Exception:
                await session.rollback()
                return DEFAULT_SITE_ID


async def save_site_to_db(site_data: dict[str, Any], *, raise_on_error: bool = False) -> None:
    """Persist a site record into the database."""
    try:
        site_id_raw = site_data.get("id")
        if not site_id_raw:
            return
        site_uuid = uuid.UUID(str(site_id_raw))

        org_id_raw = site_data.get("organization_id")
        try:
            org_uuid = uuid.UUID(str(org_id_raw)) if org_id_raw else None
        except (ValueError, TypeError):
            if raise_on_error:
                raise
            org_uuid = None

        async with _db_write_guard():
            sm = get_sessionmaker()
            async with sm() as session:
                # Ensure org exists for FK
                if org_uuid:
                    org_res = await session.execute(select(Organization).where(Organization.id == org_uuid))
                    if org_res.scalar_one_or_none() is None:
                        session.add(Organization(id=org_uuid, name=f"Org-{str(org_uuid)[:8]}"))
                        await session.flush()
                else:
                    org_res = await session.execute(select(Organization).limit(1))
                    first_org = org_res.scalar_one_or_none()
                    if first_org is None:
                        first_org = Organization(name="Default Border Command")
                        session.add(first_org)
                        await session.flush()
                    org_uuid = first_org.id

                res = await session.execute(select(Site).where(Site.id == site_uuid))
                existing = res.scalar_one_or_none()
                if existing is not None:
                    existing.name = str(site_data.get("name", existing.name))
                    existing.timezone = str(site_data.get("timezone", existing.timezone))
                else:
                    new_site = Site(
                        id=site_uuid,
                        organization_id=org_uuid,
                        name=str(site_data.get("name", "Site")),
                        timezone=str(site_data.get("timezone", "UTC")),
                    )
                    session.add(new_site)
                await session.commit()
    except Exception as e:
        logger.warning("save_site_to_db_error", error=str(e), site_id=site_data.get("id"))
        if raise_on_error:
            raise


async def save_camera_to_db(cam_data: dict[str, Any]) -> None:
    """Persist or update camera metadata in the database."""
    try:
        raw_id = cam_data.get("id")
        if not raw_id:
            return
        try:
            cam_uuid = uuid.UUID(str(raw_id))
        except (ValueError, TypeError):
            logger.warning("save_camera_invalid_uuid", camera_id=raw_id)
            return

        raw_site = cam_data.get("site_id")
        try:
            site_uuid = uuid.UUID(str(raw_site)) if raw_site else DEFAULT_SITE_ID
        except (ValueError, TypeError):
            site_uuid = DEFAULT_SITE_ID

        meta = {
            "fence": cam_data.get("fence"),
            "zones": cam_data.get("zones"),
            "temporary": cam_data.get("temporary", False),
            "site_cidr_allowlist": cam_data.get("_site_cidr_allowlist"),
            "_raw_endpoint": cam_data.get("_raw_endpoint"),
        }

        async with _db_write_guard():
            sm = get_sessionmaker()
            async with sm() as session:
                # Ensure target site exists to satisfy FK even for newly-created site UUIDs
                site_res = await session.execute(select(Site).where(Site.id == site_uuid))
                if site_res.scalar_one_or_none() is None:
                    org_res = await session.execute(select(Organization).limit(1))
                    first_org = org_res.scalar_one_or_none()
                    if first_org is None:
                        first_org = Organization(name="Default Border Command")
                        session.add(first_org)
                        await session.flush()
                    site_name = (
                        "Default Operational Post" if site_uuid == DEFAULT_SITE_ID else f"Site-{str(site_uuid)[:8]}"
                    )
                    session.add(
                        Site(
                            id=site_uuid,
                            organization_id=first_org.id,
                            name=site_name,
                            timezone="UTC",
                        )
                    )
                    await session.flush()

                # Check if camera exists
                res = await session.execute(select(DBCamera).where(DBCamera.id == cam_uuid))
                existing = res.scalar_one_or_none()

                if existing is not None:
                    existing.name = str(cam_data.get("name", existing.name))
                    existing.source_type = str(cam_data.get("source_type", existing.source_type))
                    existing.endpoint = str(cam_data.get("endpoint", existing.endpoint))
                    existing.protocol = str(cam_data.get("protocol", existing.protocol))
                    existing.stream_epoch = int(cam_data.get("stream_epoch", existing.stream_epoch))
                    existing.desired_state = str(cam_data.get("desired_state", existing.desired_state))
                    existing.observed_state = str(cam_data.get("observed_state", existing.observed_state))
                    existing.meta = meta
                else:
                    new_cam = DBCamera(
                        id=cam_uuid,
                        site_id=site_uuid,
                        name=str(cam_data.get("name", "Camera")),
                        source_type=str(cam_data.get("source_type", "smartphone_ip_webcam")),
                        endpoint=str(cam_data.get("endpoint", "")),
                        protocol=str(cam_data.get("protocol", "http")),
                        stream_epoch=int(cam_data.get("stream_epoch", 0)),
                        desired_state=str(cam_data.get("desired_state", "STREAMING")),
                        observed_state=str(cam_data.get("observed_state", "STREAMING")),
                        meta=meta,
                    )
                    session.add(new_cam)

                enc = cam_data.get("_enc") or {}
                enc_user = enc.get("username")
                enc_pass = enc.get("password")
                cred_res = await session.execute(
                    select(CredentialReference).where(CredentialReference.camera_id == cam_uuid)
                )
                existing_cred = cred_res.scalar_one_or_none()
                if enc_user or enc_pass:
                    if existing_cred is not None:
                        existing_cred.username_enc = enc_user
                        existing_cred.password_enc = enc_pass
                    else:
                        session.add(
                            CredentialReference(
                                camera_id=cam_uuid,
                                username_enc=enc_user,
                                password_enc=enc_pass,
                            )
                        )
                elif existing_cred is not None:
                    await session.delete(existing_cred)

                await session.commit()
                logger.debug("camera_saved_to_db", camera_id=str(cam_uuid))
    except Exception as e:
        logger.warning("save_camera_to_db_error", error=str(e), camera_id=cam_data.get("id"))


async def delete_camera_from_db(camera_id: str) -> None:
    """Remove camera record from database."""
    try:
        try:
            cam_uuid = uuid.UUID(camera_id)
        except (ValueError, TypeError):
            return

        async with _db_write_guard():
            sm = get_sessionmaker()
            async with sm() as session:
                await session.execute(delete(DBCamera).where(DBCamera.id == cam_uuid))
                await session.commit()
                logger.debug("camera_deleted_from_db", camera_id=camera_id)
    except Exception as e:
        logger.warning("delete_camera_from_db_error", error=str(e), camera_id=camera_id)


async def save_outbox_event_to_db(entry: OutboxEntry) -> None:
    """Persist an outbox event into the durable database."""
    try:
        try:
            evt_uuid = uuid.UUID(entry.id)
        except (ValueError, TypeError):
            evt_uuid = uuid.uuid4()

        async with _db_write_guard():
            sm = get_sessionmaker()
            async with sm() as session:
                db_outbox = DBOutbox(
                    id=evt_uuid,
                    topic=entry.topic,
                    payload=entry.payload,
                    status=entry.status,
                    dedup_key=entry.dedup_key,
                )
                session.add(db_outbox)
                await session.commit()
    except IntegrityError:
        logger.debug("save_outbox_event_duplicate", event_id=entry.id, dedup_key=entry.dedup_key)
    except Exception as e:
        logger.warning("save_outbox_event_error", error=str(e), event_id=entry.id)


async def clear_outbox_events_from_db() -> int:
    """Clear all outbox events from the durable database."""
    try:
        async with _db_write_guard():
            sm = get_sessionmaker()
            async with sm() as session:
                res = await session.execute(delete(DBOutbox))
                await session.commit()
                return int(getattr(res, "rowcount", 0) or 0)
    except Exception as e:
        logger.warning("clear_outbox_events_error", error=str(e))
        return 0


_PENDING_MIRRORS_KEY = "ibvap_outbox_pending_mirrors"
_MIRROR_LISTENERS_ARMED_KEY = "ibvap_outbox_listeners_armed"


def _drain_pending_mirrors(sync_session) -> None:
    """after_commit hook: mirror committed DB rows into the in-mem timeline."""
    from ibvap.events.outbox import transactional_write

    pending = sync_session.info.pop(_PENDING_MIRRORS_KEY, [])
    sync_session.info.pop(_MIRROR_LISTENERS_ARMED_KEY, None)
    for item in pending:
        transactional_write(
            item["event"],
            dedup_key=item["key"],
            topics=item["topics"],
            entry_id=item["entry_id"],
            persist_to_db=False,
        )


def _discard_pending_mirrors(sync_session, previous_transaction) -> None:
    """after_soft_rollback hook: drop mirrors whose transaction did not commit.

    Fires for SAVEPOINT rollbacks too (e.g. our own dedup SAVEPOINT below) —
    those must NOT discard pendings, since the outer transaction survives
    (outermost transactions have ``parent is None``); the once-listener is
    consumed either way, so re-arm after ignoring a savepoint rollback.
    """
    from sqlalchemy import event as sa_event

    if getattr(previous_transaction, "parent", None) is not None:
        sa_event.listen(sync_session, "after_soft_rollback", _discard_pending_mirrors, once=True)
        return
    sync_session.info.pop(_PENDING_MIRRORS_KEY, None)
    sync_session.info.pop(_MIRROR_LISTENERS_ARMED_KEY, None)


def _defer_mirror(session: AsyncSession, event: dict[str, Any], key: str | None, topic: str, entry_id: str) -> None:
    """Queue the in-mem mirror until the caller's transaction commits.

    A caller rollback discards the queue (no in-mem phantoms, no polluted
    ``_DEDUP_*``). Handlers are idempotent pop-based drains, so a transient
    duplicate once-listener (left over when the sibling event fired first) is
    a harmless no-op.
    """
    from sqlalchemy import event as sa_event

    sync_session = session.sync_session
    sync_session.info.setdefault(_PENDING_MIRRORS_KEY, []).append(
        {"event": event, "key": key, "topics": (topic,), "entry_id": entry_id}
    )
    if not sync_session.info.get(_MIRROR_LISTENERS_ARMED_KEY):
        sa_event.listen(sync_session, "after_commit", _drain_pending_mirrors, once=True)
        sa_event.listen(sync_session, "after_soft_rollback", _discard_pending_mirrors, once=True)
        sync_session.info[_MIRROR_LISTENERS_ARMED_KEY] = True


async def save_event_with_outbox(
    session: AsyncSession,
    event: dict[str, Any],
    dedup_key: str | None = None,
    topics: tuple[str, ...] = ("event.created",),
) -> str:
    """Write an event + outbox row in the caller's session/transaction.

    Same-transaction guarantee: the ``DBOutbox`` row is added and flushed in
    the PASSED-IN session with NO commit inside — the caller commits, so the
    event write and any surrounding writes commit atomically. Returns the
    event id (``event["id"]`` is normalized to the row UUID string), which is
    also the in-mem outbox entry id, so ``mark_delivered(returned_id)`` works
    and ids are stable across restores.

    Ordering choice: DB-add first; the in-mem ``transactional_write`` mirror
    is deferred to ``after_commit`` so a caller rollback leaves no in-mem
    phantom and no polluted ``_DEDUP_*``. The flush runs in a SAVEPOINT so an
    ``IntegrityError`` on ``dedup_key`` rolls back only this write, in which
    case the pre-existing row's id is returned (idempotent).
    """
    key = dedup_key or event.get("dedup_key")
    raw_id = event.get("id")
    try:
        row_uuid = uuid.UUID(str(raw_id)) if raw_id is not None else uuid.uuid4()
    except (ValueError, TypeError, AttributeError):
        row_uuid = uuid.uuid4()
    event["id"] = str(row_uuid)
    if key is not None:
        event["dedup_key"] = key
    event.setdefault("created_at", time.time())
    topic = topics[0] if topics else "event.created"

    if key is not None:
        res = await session.execute(select(DBOutbox).where(DBOutbox.dedup_key == key))
        existing = res.scalar_one_or_none()
        if existing is not None:
            existing_id = str(existing.id)
            event["id"] = existing_id
            _defer_mirror(session, event, key, topic, existing_id)
            return existing_id

    row = DBOutbox(id=row_uuid, topic=topic, payload=dict(event), status="pending", dedup_key=key)
    session.add(row)
    try:
        async with session.begin_nested():
            await session.flush()
    except IntegrityError:
        if key is None:
            raise
        # Lost a dedup race: another writer committed the same dedup_key.
        res = await session.execute(select(DBOutbox).where(DBOutbox.dedup_key == key))
        existing = res.scalar_one_or_none()
        if existing is not None:
            existing_id = str(existing.id)
            event["id"] = existing_id
            _defer_mirror(session, event, key, topic, existing_id)
            return existing_id
        raise
    _defer_mirror(session, event, key, topic, str(row_uuid))
    return str(row_uuid)


async def init_persistence(settings: Settings | None = None) -> None:
    """Boot up database persistence, verify schema, and restore active entities."""
    try:
        db_ready = await init_db(settings)
        if not db_ready:
            logger.warning("persistence_init_skipped", reason="db_init_failed")
            return

        await ensure_default_hierarchy(settings)

        # 1. Restore Cameras
        cameras_to_start: list[str] = []
        async with _db_write_guard():
            sm = get_sessionmaker(settings)
            async with sm() as session:
                res = await session.execute(select(DBCamera))
                saved_cameras = res.scalars().all()
                cred_rows = (await session.execute(select(CredentialReference))).scalars().all()
                cred_map = {str(c.camera_id): c for c in cred_rows}

                for cam in saved_cameras:
                    cam_id = str(cam.id)
                    if cam_id in _CAMERAS:
                        continue  # already loaded

                    meta = cam.meta or {}
                    if meta.get("temporary"):
                        continue  # skip temporary camera test feeds

                    cred = cred_map.get(cam_id)
                    enc_dict = {
                        "username": cred.username_enc if cred else None,
                        "password": cred.password_enc if cred else None,
                    }
                    has_creds = bool(enc_dict["username"] or enc_dict["password"])
                    cam_data: dict[str, Any] = {
                        "id": cam_id,
                        "name": cam.name,
                        "site_id": str(cam.site_id),
                        "source_type": cam.source_type,
                        "endpoint": cam.endpoint,
                        "protocol": cam.protocol,
                        "stream_epoch": cam.stream_epoch,
                        "desired_state": cam.desired_state,
                        "observed_state": cam.observed_state,
                        "has_credentials": has_creds,
                        "temporary": False,
                        "created_at": cam.created_at.timestamp() if cam.created_at else time.time(),
                        "_enc": enc_dict,
                    }

                    if meta.get("fence"):
                        cam_data["fence"] = meta["fence"]
                    if meta.get("zones"):
                        cam_data["zones"] = meta["zones"]
                    if meta.get("_raw_endpoint"):
                        cam_data["_raw_endpoint"] = meta["_raw_endpoint"]

                    _CAMERAS[cam_id] = cam_data

                    # Initialize State Machine
                    cam_sm = CameraStateMachine(camera_id=cam_id, stream_epoch=cam.stream_epoch)
                    if cam.desired_state == "DISABLED":
                        cam_sm.disable()
                    else:
                        cam_sm.transition(CameraState.VALIDATING, reason="restored_from_db", safe_message="Validating")
                        cam_sm.transition(CameraState.SAVING, reason="restored_from_db", safe_message="Saving")
                        cam_sm.transition(CameraState.STARTING, reason="restored_from_db", safe_message="Restored")
                        cam_sm.transition(CameraState.STREAMING, reason="restored_from_db", safe_message="Streaming")
                    _STATE_MACHINES[cam_id] = cam_sm

                    # Initialize playback if file camera
                    if cam.source_type == "video_footage":
                        _PLAYBACK[cam_id] = {
                            "state": "playing",
                            "position_seconds": 0.0,
                            "duration_seconds": None,
                            "fps": None,
                        }

                    # Start worker if not disabled and not synthetic
                    if cam.desired_state != "DISABLED" and not (
                        cam.endpoint and cam.endpoint.startswith("synthetic://")
                    ):
                        cameras_to_start.append(cam_id)

                logger.info("cameras_restored_from_db", count=len(saved_cameras))

                # 2. Restore recent events to timeline (up to 500)
                ev_res = await session.execute(select(DBOutbox).order_by(DBOutbox.created_at.desc()).limit(500))
                saved_events = ev_res.scalars().all()

                with OUTBOX_LOCK:
                    existing_ids = {e.get("id") for e in _EVENTS if e.get("id")}
                    # Reverse to append oldest first
                    for se in reversed(saved_events):
                        if str(se.id) not in existing_ids and isinstance(se.payload, dict):
                            _EVENTS.append(se.payload)
                            outbox_ent = OutboxEntry(
                                id=str(se.id),
                                topic=se.topic,
                                payload=se.payload,
                                dedup_key=se.dedup_key,
                                status=se.status,
                                created_at=se.created_at.timestamp() if se.created_at else time.time(),
                            )
                            _OUTBOX.append(outbox_ent)
                            _OUTBOX_ID_INDEX[outbox_ent.id] = outbox_ent
                            if se.dedup_key:
                                _DEDUP_OUTBOX_INDEX[se.dedup_key] = outbox_ent
                                if isinstance(se.payload, dict):
                                    _DEDUP_EVENT_INDEX[se.dedup_key] = se.payload
                            existing_ids.add(str(se.id))
                        elif not isinstance(se.payload, dict):
                            logger.debug("restore_skipped_non_dict_payload", outbox_id=str(se.id))

                logger.info("events_restored_from_db", count=len(saved_events))

            # Restore sites from database into _SITES
            try:
                from ibvap.api.routes.sites import _SITES

                async with sm() as session:
                    sites_res = await session.execute(select(Site))
                    for s in sites_res.scalars():
                        _SITES[str(s.id)] = {
                            "id": str(s.id),
                            "organization_id": str(s.organization_id),
                            "name": s.name,
                            "timezone": s.timezone,
                        }
            except Exception:
                pass

        for cam_id in cameras_to_start:
            await asyncio.to_thread(_start_camera_worker, cam_id)

    except Exception as e:
        logger.error("persistence_initialization_error", error=str(e))
