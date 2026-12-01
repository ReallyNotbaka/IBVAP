from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient

from ibvap.core import probe as probe_module


def test_ip_webcam_uses_mjpeg_demuxer(monkeypatch: Any) -> None:
    calls = []

    def fake_open(url: Any, **kwargs: Any):
        calls.append((url, kwargs))
        raise RuntimeError("stop after inspecting options")

    monkeypatch.setattr(probe_module.av, "open", fake_open)

    # Probing a private IP requires an explicit operator-style policy now.
    import ipaddress

    from ibvap.core.ssrf import SSRFPolicy

    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=None,
        site_cidr_allowlist=(ipaddress.ip_network("192.168.0.0/16"),),
    )
    try:
        probe_module.probe_url("http://192.168.1.20:8080/video", timeout=3, policy=policy)
    except probe_module.ProbeError as error:
        assert error.code == "open_failed"
    assert calls == [
        (
            "http://192.168.1.20:8080/video",
            {
                "format": "mpjpeg",
                "options": {
                    "timeout": "3000000",
                    "stimeout": "3000000",
                    "rw_timeout": "3000000",
                    "analyzeduration": "3000000",
                    "probesize": "500000",
                    "follow_redirects": "0",
                },
            },
        )
    ]


@pytest.mark.parametrize(
    ("endpoint", "expected_result", "expected_reason"),
    [
        ("http://user:pass@example.com/video", {"blocked", "error"}, "credential_in_url"),
        # loopback will be resolved to 127.0.0.1 and blocked
        ("http://127.0.0.1:8080/video", {"blocked"}, "blocked"),
        ("http://192.168.1.10:8080/video", {"blocked"}, "blocked_private"),
    ],
)
def test_unsaved_test_blocks_unsafe_endpoints(
    api_client: TestClient, endpoint: str, expected_result: set[str], expected_reason: str
) -> None:
    resp = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": endpoint, "protocol": "http"},
    )
    assert resp.status_code == 200
    data = resp.json()
    # should be blocked / error
    assert data["result"] in expected_result
    assert expected_reason in (data["reason_code"] or "")


def test_unsaved_test_private_with_allowlist_synthetic_ok(api_client: TestClient) -> None:
    c = api_client
    # synthetic harness bypasses network - returns ok
    resp = c.post(
        "/api/v1/cameras/test",
        json={"endpoint": "synthetic://test", "protocol": "http", "site_cidr_allowlist": ["192.168.1.0/24"]},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["result"] == "ok"
    assert data["probe"] is not None
    assert data["probe"]["codec"] == "h264"


def test_private_endpoint_blocked_despite_request_allowlist(api_client: TestClient) -> None:
    """Caller-supplied CIDRs must never authorize private IPs (server config owns policy)."""
    resp = api_client.post(
        "/api/v1/cameras/test",
        json={
            "endpoint": "http://192.168.1.10:8080/video",
            "protocol": "http",
            "site_cidr_allowlist": ["192.168.1.0/24"],
        },
    )
    assert resp.status_code == 200
    assert resp.json()["result"] == "blocked"


def test_operator_allowlist_permits_configured_private(api_client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """Operator-owned server setting (not the request) authorizes private ranges."""
    monkeypatch.setenv("IBVAP_MEDIA__SITE_CIDR_ALLOWLIST", '["192.168.1.0/24"]')
    resp = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": "http://192.168.1.10:8080/video", "protocol": "http"},
    )
    assert resp.status_code == 200
    assert resp.json()["result"] != "blocked"


def test_create_and_list_cameras(api_client: TestClient) -> None:
    c = api_client
    # allow private via CIDR allowlist + synthetic endpoint
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "Entrance phone",
            "site_id": "00000000-0000-4000-8000-000000000001",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://entrance",
            "protocol": "http",
            "site_cidr_allowlist": ["10.0.0.0/8"],
        },
    )
    assert resp.status_code == 201, resp.text
    cam = resp.json()
    assert cam["name"] == "Entrance phone"
    assert cam["observed_state"] == "STREAMING"
    # credentials not leaked
    assert "password" not in str(cam).lower()
    assert cam["endpoint"] == "synthetic://entrance"

    # list (Task 5 paginated envelope)
    resp = c.get("/api/v1/cameras")
    assert resp.status_code == 200
    body = resp.json()
    assert set(body) >= {"items", "total"}
    assert any(x["id"] == cam["id"] for x in body["items"])


def test_camera_fence_is_validated_and_saved(api_client: TestClient) -> None:
    c = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "Fence camera",
            "site_id": "00000000-0000-4000-8000-000000000001",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://fence",
            "protocol": "http",
        },
    )
    camera_id = resp.json()["id"]
    polygon = [[0.1, 0.2], [0.9, 0.2], [0.8, 0.8], [0.2, 0.8]]
    saved = c.put(f"/api/v1/cameras/{camera_id}/fence", json={"polygon": polygon})
    assert saved.status_code == 200
    assert saved.json()["fence"]["polygon"] == polygon

    invalid = c.put(f"/api/v1/cameras/{camera_id}/fence", json={"polygon": [[0.1, 0.1], [0.2, 0.2]]})
    assert invalid.status_code == 422


def test_camera_line_fence_and_deletion(api_client: TestClient) -> None:
    c = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "Line tripwire camera",
            "site_id": "00000000-0000-4000-8000-000000000001",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://tripwire",
            "protocol": "http",
        },
    )
    camera_id = resp.json()["id"]
    line = [[0.1, 0.3], [0.9, 0.7]]
    # Save as line fence via fence_type="line"
    saved_line = c.put(
        f"/api/v1/cameras/{camera_id}/fence",
        json={"polygon": line, "fence_type": "line"},
    )
    assert saved_line.status_code == 200
    assert saved_line.json()["fence"]["polygon"] == line
    assert saved_line.json()["fence"]["fence_type"] == "line"

    # Save via line field
    saved_line_field = c.put(
        f"/api/v1/cameras/{camera_id}/fence",
        json={"line": line},
    )
    assert saved_line_field.status_code == 200
    assert saved_line_field.json()["fence"]["polygon"] == line

    # Delete fence via DELETE endpoint
    deleted = c.delete(f"/api/v1/cameras/{camera_id}/fence")
    assert deleted.status_code == 200
    assert deleted.json().get("fence") is None

    # Clear fence via PUT empty polygon
    saved_again = c.put(
        f"/api/v1/cameras/{camera_id}/fence",
        json={"polygon": line, "fence_type": "line"},
    )
    assert saved_again.status_code == 200
    cleared = c.put(
        f"/api/v1/cameras/{camera_id}/fence",
        json={"polygon": []},
    )
    assert cleared.status_code == 200
    assert cleared.json().get("fence") is None

    # Save with enabled=False
    saved_disabled = c.put(
        f"/api/v1/cameras/{camera_id}/fence",
        json={"polygon": line, "fence_type": "line", "enabled": False},
    )
    assert saved_disabled.status_code == 200
    assert saved_disabled.json()["fence"]["enabled"] is False


def test_disable_and_reconnect(api_client: TestClient) -> None:
    c = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "Road-facing phone",
            "site_id": "00000000-0000-4000-8000-000000000002",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://road",
            "protocol": "http",
        },
    )
    cam_id = resp.json()["id"]
    # disable
    resp = c.post(f"/api/v1/cameras/{cam_id}/disable")
    assert resp.status_code == 200
    assert resp.json()["observed_state"] == "DISABLED"
    # reconnect should fail when disabled
    resp = c.post(f"/api/v1/cameras/{cam_id}/reconnect")
    assert resp.status_code == 400
    # enable
    resp = c.post(f"/api/v1/cameras/{cam_id}/enable")
    assert resp.status_code == 200
    # health
    resp = c.get(f"/api/v1/cameras/{cam_id}/health")
    assert resp.status_code == 200
    assert resp.json()["camera_id"] == cam_id


def test_create_rejects_credential_in_url(api_client: TestClient) -> None:
    c = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "bad",
            "site_id": "00000000-0000-4000-8000-000000000003",
            "endpoint": "http://user:pass@192.168.1.10/video",
            "protocol": "http",
            "username": "user",
            "password": "pass",
        },
    )
    assert resp.status_code == 400


def test_create_rejects_private_endpoint_without_allowlist(api_client: TestClient) -> None:
    c = api_client
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": "private-no-allowlist",
            "site_id": "00000000-0000-4000-8000-000000000004",
            "endpoint": "http://192.168.1.10:8080/video",
            "protocol": "http",
        },
    )
    assert resp.status_code == 400
    assert resp.json()["detail"]["code"] == "blocked_private"


def test_droidcam_port_4747_uses_mjpeg_demuxer(monkeypatch: Any) -> None:
    calls = []

    def fake_open(url: Any, **kwargs: Any):
        calls.append((url, kwargs))
        raise RuntimeError("stop after inspecting options")

    monkeypatch.setattr(probe_module.av, "open", fake_open)

    import ipaddress

    from ibvap.core.ssrf import SSRFPolicy

    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=None,
        site_cidr_allowlist=(ipaddress.ip_network("10.0.0.0/8"),),
    )
    try:
        probe_module.probe_url("http://10.80.5.52:4747", timeout=3, policy=policy)
    except probe_module.ProbeError as error:
        assert error.code == "open_failed"
    assert len(calls) == 1
    assert calls[0][0] == "http://10.80.5.52:4747/video"
    assert calls[0][1]["format"] == "mpjpeg"


def test_normalize_mjpeg_url() -> None:
    assert probe_module.normalize_mjpeg_url("http://10.80.5.52:4747") == "http://10.80.5.52:4747/video"
    assert probe_module.normalize_mjpeg_url("http://10.80.5.52:4747/") == "http://10.80.5.52:4747/video"
    assert probe_module.normalize_mjpeg_url("http://10.80.5.52:4747/video") == "http://10.80.5.52:4747/video"
    assert probe_module.normalize_mjpeg_url("http://192.168.1.50:8080") == "http://192.168.1.50:8080/video"
    assert probe_module.normalize_mjpeg_url("rtsp://192.168.1.50:554/stream1") == "rtsp://192.168.1.50:554/stream1"


def test_redact_strips_query_token() -> None:
    from ibvap.core.credentials import redact_url

    redacted = redact_url("http://192.168.1.10:8080/video?token=secret123")
    assert "secret123" not in redacted
    assert redacted.startswith("http://192.168.1.10:8080/video")
    # userinfo stripping still works
    assert "pass" not in redact_url("http://admin:pass@192.168.1.10:8080/video")


def test_probe_uses_supplied_credentials(monkeypatch: Any) -> None:
    import ipaddress

    from ibvap.core.ssrf import SSRFPolicy

    calls = []

    def fake_open(url: Any, **kwargs: Any):
        calls.append(url)
        raise RuntimeError("stop after inspecting url")

    monkeypatch.setattr(probe_module.av, "open", fake_open)
    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=None,
        site_cidr_allowlist=(ipaddress.ip_network("192.168.0.0/16"),),
    )
    try:
        probe_module.probe_url("http://192.168.1.20:8080/video", timeout=3, policy=policy, auth=("admin", "s3cret"))
    except probe_module.ProbeError as error:
        assert error.code == "open_failed"
    assert calls == ["http://admin:s3cret@192.168.1.20:8080/video"]


def test_create_with_credentials_but_no_key_rejected(api_client: TestClient, monkeypatch: Any) -> None:
    monkeypatch.delenv("IBVAP_CREDENTIAL_KEY", raising=False)
    resp = api_client.post(
        "/api/v1/cameras",
        json={
            "name": "authed",
            "site_id": "00000000-0000-4000-8000-000000000006",
            "endpoint": "synthetic://authed",
            "protocol": "http",
            "username": "admin",
            "password": "s3cret",
        },
    )
    assert resp.status_code == 400
    assert resp.json()["detail"]["code"] == "credential_storage_unavailable"


def _create_file_camera(c: TestClient, name: str) -> str:
    resp = c.post(
        "/api/v1/cameras",
        json={
            "name": name,
            "site_id": "00000000-0000-4000-8000-000000000007",
            "source_type": "video_footage",
            "endpoint": "tests/fixtures/test_upload_face.mp4",
            "protocol": "file",
        },
    )
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def test_playback_stop_cleans_worker_state(api_client: TestClient) -> None:
    """Playback stop must not leak the worker entry, pipeline, or camera."""
    from ibvap.api.routes import cameras as C
    from tests.conftest import wait_until

    c = api_client
    cam_id = _create_file_camera(c, "Stop camera")
    try:
        assert wait_until(lambda: C._FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=8.0)
        assert c.post(f"/api/v1/cameras/{cam_id}/playback/stop").status_code == 200
        assert cam_id not in C._WORKERS
        assert cam_id not in C._ACTIVE_PIPELINES
        assert cam_id not in C._CAMERAS
    finally:
        if cam_id in C._CAMERAS:
            c.delete(f"/api/v1/cameras/{cam_id}")


def test_reconnect_replaces_dead_worker(api_client: TestClient) -> None:
    """Reconnect joins the old worker: no duplicate decoders afterwards."""
    from ibvap.api.routes import cameras as C
    from tests.conftest import wait_until

    c = api_client
    cam_id = _create_file_camera(c, "Reconnect camera")
    try:
        assert wait_until(lambda: C._FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=8.0)
        old_thread = C._WORKERS[cam_id][1]
        assert c.post(f"/api/v1/cameras/{cam_id}/reconnect").status_code == 200
        assert not old_thread.is_alive()
        assert C._WORKERS[cam_id][1] is not old_thread
        assert wait_until(lambda: C._FRAME_VERSIONS.get(cam_id, 0) >= 1, timeout_s=8.0)
    finally:
        if cam_id in C._CAMERAS:
            c.delete(f"/api/v1/cameras/{cam_id}")


def test_release_pipeline_only_pops_own() -> None:
    """A dying worker must never pull the pipeline out from under its replacement."""
    from ibvap.api.routes import cameras as C

    sentinel: Any = object()
    C._ACTIVE_PIPELINES["cid-x"] = sentinel
    try:
        C._release_pipeline("cid-x", object())
        assert C._ACTIVE_PIPELINES["cid-x"] is sentinel
        C._release_pipeline("cid-x", sentinel)
        assert "cid-x" not in C._ACTIVE_PIPELINES
    finally:
        C._ACTIVE_PIPELINES.pop("cid-x", None)


def test_stop_worker_joins_thread() -> None:
    """_stop_worker pops, signals, waits bounded, and reports exit status."""
    import threading

    from ibvap.api.routes import cameras as C

    never = threading.Event()
    stuck = threading.Thread(target=never.wait, daemon=True)
    stuck.start()
    C._WORKERS["cid-stuck"] = (threading.Event(), stuck)
    try:
        assert C._stop_worker("cid-stuck", timeout=0.2) is False
        assert "cid-stuck" not in C._WORKERS
    finally:
        C._WORKERS.pop("cid-stuck", None)
        never.set()

    done = threading.Event()
    done.set()
    quick = threading.Thread(target=lambda: done.wait(0.01), daemon=True)
    quick.start()
    quick.join(timeout=2.0)
    C._WORKERS["cid-quick"] = (threading.Event(), quick)
    try:
        assert C._stop_worker("cid-quick", timeout=2.0) is True
    finally:
        C._WORKERS.pop("cid-quick", None)


def test_network_stream_with_video_extension_not_treated_as_file(api_client: TestClient) -> None:
    """Network streams (RTSP/HTTP) ending in .mp4/.mkv must not be misclassified as local files."""
    from ibvap.api.routes.cameras import _is_file_endpoint

    assert not _is_file_endpoint("rtsp://192.168.1.50:554/live.mp4", "rtsp")
    assert not _is_file_endpoint("rtsp://192.168.1.50:554/live.mp4", None)
    assert not _is_file_endpoint("http://192.168.1.50:8080/stream.mp4", "http")
    assert not _is_file_endpoint("http://192.168.1.50:8080/stream.mp4", None)
    assert not _is_file_endpoint("192.168.1.50:554/live.mp4", None)

    # Calling test endpoint with rtsp .mp4 URL must pass through to SSRF/network probe, not invalid_file_path
    resp = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": "rtsp://192.168.1.50:554/live.mp4", "protocol": "rtsp"},
    )
    assert resp.status_code == 200
    assert resp.json()["reason_code"] != "invalid_file_path"


def test_clean_file_path_edge_cases() -> None:
    """_clean_file_path handles various quote, space, and file URI permutations."""
    from ibvap.api.routes.cameras import _clean_file_path

    assert _clean_file_path('  " C:\\video.mp4 "  ') == "C:\\video.mp4"
    assert _clean_file_path("file:///C:/video.mp4") == "C:/video.mp4"
    assert _clean_file_path("file://localhost/C:/video.mp4") == "C:/video.mp4"
    assert _clean_file_path("file://C:/video.mp4") == "C:/video.mp4"
    assert _clean_file_path("file:\\\\\\C:\\video.mp4") == "C:\\video.mp4"


def test_cameras_list_paginated_envelope(api_client: TestClient) -> None:
    """Task 5 contract: paginated envelope {items, total, limit, offset}."""
    r = api_client.get("/api/v1/cameras?limit=10&offset=0")
    assert r.status_code == 200
    body = r.json()
    assert set(body) >= {"items", "total"}
    assert body["limit"] == 10
    assert body["offset"] == 0
    assert isinstance(body["items"], list)
    assert body["total"] >= len(body["items"])


def test_create_camera_returns_201_with_location(api_client: TestClient) -> None:
    """Task 5 contract: creates return 201 + Location."""
    r = api_client.post(
        "/api/v1/cameras",
        json={
            "name": "Contract 201 camera",
            "site_id": "00000000-0000-4000-8000-000000000021",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://contract-201",
            "protocol": "http",
        },
    )
    assert r.status_code == 201, r.text
    cam = r.json()
    assert cam["name"] == "Contract 201 camera"
    assert r.headers["location"] == f"/api/v1/cameras/{cam['id']}"
    api_client.delete(f"/api/v1/cameras/{cam['id']}")


def test_create_camera_rejects_non_uuid_site_id(api_client: TestClient) -> None:
    """Task 5 contract: site_id is a UUID (any version) — garbage gets a 422."""
    r = api_client.post(
        "/api/v1/cameras",
        json={
            "name": "Bad site camera",
            "site_id": "not-a-uuid",
            "source_type": "smartphone_ip_webcam",
            "endpoint": "synthetic://bad-site",
            "protocol": "http",
        },
    )
    assert r.status_code == 422


def test_create_camera_accepts_default_and_v7_site_ids(api_client: TestClient) -> None:
    """Site ids are DB-owned (uuid7 / nil-adjacent default): any UUID version must 201."""
    c = api_client
    for tag, site_id in [
        ("default", "00000000-0000-0000-0000-000000000001"),
        ("v7", "0193a5f2-7b1e-7c3d-9e4f-1234567890ab"),
    ]:
        r = c.post(
            "/api/v1/cameras",
            json={
                "name": f"Site {tag} camera",
                "site_id": site_id,
                "source_type": "smartphone_ip_webcam",
                "endpoint": f"synthetic://site-{tag}",
                "protocol": "http",
            },
        )
        assert r.status_code == 201, r.text
        c.delete(f"/api/v1/cameras/{r.json()['id']}")


def test_unsaved_test_reports_auth_failed_on_401(api_client: TestClient, monkeypatch: Any) -> None:
    from ibvap.api.routes import cameras as cameras_mod
    from ibvap.core import probe as probe_mod

    monkeypatch.setenv("IBVAP_MEDIA__SITE_CIDR_ALLOWLIST", '["192.168.1.0/24"]')

    def fake_probe(*args: Any, **kwargs: Any) -> Any:
        raise probe_mod.ProbeError("Camera authentication failed (check username and password)", code="auth_failed")

    monkeypatch.setattr(cameras_mod, "probe_url", fake_probe)

    resp = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": "http://192.168.1.50:8080/video", "protocol": "http", "username": "bad", "password": "bad"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["result"] == "auth_failed"
    assert data["reason_code"] == "auth_failed"
    auth_stages = [s for s in data["stages"] if s["name"] == "Authenticating"]
    assert auth_stages, "No Authenticating stage found"
    assert auth_stages[-1]["status"] == "failed"
