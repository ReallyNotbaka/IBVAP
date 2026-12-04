"""Tests for camera stream error formatting, TLS 1.3 OpenSSL fallback, and HTML subpath discovery."""

from __future__ import annotations

import datetime
import hashlib
import http.server
import ipaddress
import re
import ssl
import threading
import time
from pathlib import Path
from typing import Any

import av
import cv2
import numpy as np
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from fastapi.testclient import TestClient

from ibvap.api.routes import cameras as cameras_mod
from ibvap.core import probe as probe_mod
from ibvap.core.credentials import encrypt_secret
from ibvap.core.ssrf import SSRFPolicy
from ibvap.core.stream_diagnostics import LocalTlsTunnel, format_stream_error, redact_error_text
from ibvap.services import stream_worker as sw_mod


def _make_self_signed_cert(tmp_dir: Path) -> tuple[str, str]:
    cert_path = tmp_dir / "cert.pem"
    key_path = tmp_dir / "key.pem"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subj = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.UTC)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subj)
        .issuer_name(subj)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(
            x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return str(cert_path), str(key_path)


def _pin_to_loopback(url: str, _policy: object, timeout: float = 3.0) -> tuple[str, list[str]]:
    _ = timeout
    return (url.replace("192.0.0.8", "127.0.0.1"), ["192.0.0.8"])


def _sample_jpeg_bytes() -> bytes:
    img = np.zeros((48, 64, 3), dtype=np.uint8)
    img[:, :] = (40, 120, 200)
    ok, enc = cv2.imencode(".jpg", img)
    assert ok
    return enc.tobytes()


def test_format_stream_error_translates_cryptic_errno_codes() -> None:
    av_mod: Any = av
    unknown_err = av_mod.error.UnknownError(1313558101, "Unknown error occurred", "https://192.0.0.8:4444")
    code, stage, msg = format_stream_error(unknown_err, "https://192.0.0.8:4444")
    assert code == "open_failed"
    assert stage == "Connecting"
    assert "[Errno" not in msg
    assert "http://" in msg

    timeout_err = av_mod.error.UndefinedError(138, "Error number -138 occurred", "http://192.0.0.8:8080/video")
    code, stage, msg = format_stream_error(timeout_err, "http://192.0.0.8:8080/video")
    assert code == "open_failed"
    assert stage == "Connecting"
    assert "Timed out" in msg
    assert "[Errno" not in msg

    not_found_err = av_mod.error.HTTPNotFoundError(875574520, "Server returned 404 Not Found", "https://cam/bad")
    code, stage, msg = format_stream_error(not_found_err, "https://cam/bad")
    assert code == "open_failed"
    assert stage == "Inspecting stream"
    assert "404 Not Found" in msg

    reset_err = ConnectionResetError(10054, "Connection reset by peer")
    code, stage, msg = format_stream_error(reset_err, "http://192.0.0.8:4444")
    assert code == "open_failed"
    assert stage == "Connecting"
    assert "https://" in msg

    auth_err = av_mod.error.HTTPUnauthorizedError(825242872, "401 Unauthorized", "http://192.0.0.8:8080/video")
    code, stage, msg = format_stream_error(auth_err, "http://192.0.0.8:8080/video")
    assert code == "auth_failed"
    assert stage == "Authenticating"


def test_https_tls13_mjpeg_html_root_discovers_subpath(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cert_file, key_file = _make_self_signed_cert(tmp_path)
    jpg = _sample_jpeg_bytes()

    class CamHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/video/mjpeg":
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.end_headers()
                for _ in range(3):
                    self.wfile.write(
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode()
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
                    self.wfile.flush()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b'<html><body><img src="/video/mjpeg" /></body></html>')

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), CamHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    try:
        policy = SSRFPolicy(
            allowed_schemes=frozenset({"http", "https"}),
            allowed_hosts=None,
            allowed_ports=frozenset({port}),
            site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
        )
        monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)

        # Real PyAV fails on TLSv1.3 (UnknownError 1313558101); OpenSSL fallback recovers /video/mjpeg
        result, frames = probe_mod.probe_url(f"https://192.0.0.8:{port}", timeout=3.0, max_frames=2, policy=policy)
        assert result.codec == "mjpeg"
        assert result.width == 64
        assert result.height == 48
        assert result.resolved_endpoint == f"https://192.0.0.8:{port}/video/mjpeg"
        assert len(frames) == 2
        assert frames[0].preview_b64 is not None
    finally:
        srv.shutdown()


def test_https_html_viewer_only_returns_clear_unsupported_media_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cert_file, key_file = _make_self_signed_cert(tmp_path)

    class WebOnlyHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/":
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.end_headers()
                self.wfile.write(b"<html><body>WebRTC only camera viewer</body></html>")
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), WebOnlyHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    try:
        policy = SSRFPolicy(
            allowed_schemes=frozenset({"http", "https"}),
            allowed_hosts=None,
            allowed_ports=frozenset({port}),
            site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
        )
        monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)

        with pytest.raises(probe_mod.ProbeError) as ei:
            probe_mod.probe_url(f"https://192.0.0.8:{port}", timeout=2.0, policy=policy)
        assert ei.value.code == "unsupported_media"
        assert ei.value.stage == "Inspecting stream"
        assert "HTML web page" in str(ei.value)
        assert "[Errno" not in str(ei.value)
    finally:
        srv.shutdown()


def test_https_against_plain_http_reports_protocol_mismatch(monkeypatch: pytest.MonkeyPatch) -> None:
    class PlainHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), PlainHandler)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    try:
        policy = SSRFPolicy(
            allowed_schemes=frozenset({"http", "https"}),
            allowed_hosts=None,
            allowed_ports=frozenset({port}),
            site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
        )
        monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)

        with pytest.raises(probe_mod.ProbeError) as ei:
            probe_mod.probe_url(f"https://192.0.0.8:{port}/video", timeout=2.0, policy=policy)
        assert ei.value.code == "open_failed"
        assert ei.value.stage == "Connecting"
        assert "[Errno" not in str(ei.value)
        assert "http://" in str(ei.value)
    finally:
        srv.shutdown()


def test_local_tls_tunnel_rewrites_rtsps_authority_over_tls13(tmp_path: Path) -> None:
    import socket as socket_mod

    cert_file, key_file = _make_self_signed_cert(tmp_path)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)

    srv = socket_mod.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    srv_port = srv.getsockname()[1]
    seen_lines: list[str] = []

    def accept_once() -> None:
        conn, _ = srv.accept()
        with ctx.wrap_socket(conn, server_side=True) as tls_conn:
            data = tls_conn.recv(4096).decode("ascii", errors="replace")
            seen_lines.append(data.splitlines()[0] if data else "")
            tls_conn.sendall(
                f"RTSP/1.0 200 OK\r\nContent-Base: rtsps://192.0.0.8:{srv_port}/live\r\n\r\n".encode("ascii")
            )

    t = threading.Thread(target=accept_once, daemon=True)
    t.start()

    try:
        with (
            LocalTlsTunnel("127.0.0.1", srv_port, "192.0.0.8", scheme="rtsps", timeout=2.0) as tunnel,
            socket_mod.create_connection(("127.0.0.1", tunnel.local_port), timeout=2.0) as cli,
        ):
            cli.sendall(f"DESCRIBE rtsp://127.0.0.1:{tunnel.local_port}/live RTSP/1.0\r\n\r\n".encode("ascii"))
            reply = cli.recv(4096).decode("ascii", errors="replace")
        t.join(timeout=2.0)
        assert seen_lines == [f"DESCRIBE rtsps://192.0.0.8:{srv_port}/live RTSP/1.0"]
        assert f"rtsp://127.0.0.1:{tunnel.local_port}/live" in reply
    finally:
        srv.close()


def test_camera_test_route_marks_connecting_failed_and_exposes_resolved_path(
    api_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("IBVAP_MEDIA__SITE_CIDR_ALLOWLIST", '["192.0.0.0/24"]')

    def fail_connect(*args: Any, **kwargs: Any) -> Any:
        raise probe_mod.ProbeError(
            "TLS/encrypted handshake failed for 192.0.0.8 — try switching Protocol to http://.",
            code="open_failed",
            stage="Connecting",
        )

    monkeypatch.setattr(cameras_mod, "probe_url", fail_connect)
    resp = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": "https://192.0.0.8:8000", "protocol": "https"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["result"] == "unreachable"
    stages_map = {s["name"]: s["status"] for s in body["stages"]}
    assert stages_map["Connecting"] == "failed"
    assert "Authenticating" not in stages_map

    def ok_discovered(*args: Any, **kwargs: Any) -> tuple[probe_mod.ProbeResult, list[probe_mod.FrameProbe]]:
        return (
            probe_mod.ProbeResult(
                codec="mjpeg",
                width=1280,
                height=720,
                pix_fmt="yuvj420p",
                fps=30.0,
                time_base_num=1,
                time_base_den=30,
                has_audio=False,
                duration_seconds=None,
                is_valid=True,
                warnings=[],
                resolved_endpoint="https://192.0.0.8:8000/video/mjpeg",
            ),
            [],
        )

    monkeypatch.setattr(cameras_mod, "probe_url", ok_discovered)
    resp_ok = api_client.post(
        "/api/v1/cameras/test",
        json={"endpoint": "https://192.0.0.8:8000", "protocol": "https"},
    )
    assert resp_ok.status_code == 200
    ok_body = resp_ok.json()
    assert ok_body["result"] == "ok"
    assert ok_body["probe"]["resolved_path"] == "/video/mjpeg"
    assert ok_body["probe"]["redacted_endpoint"] == "https://192.0.0.8:8000/video/mjpeg"


def test_stream_worker_streams_tls13_https_mjpeg_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cert_file, key_file = _make_self_signed_cert(tmp_path)
    jpg = _sample_jpeg_bytes()
    stop_srv = threading.Event()

    class LiveMjpegHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.end_headers()
            while not stop_srv.is_set():
                try:
                    self.wfile.write(
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode()
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
                    self.wfile.flush()
                    time.sleep(0.03)
                except OSError:
                    break

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), LiveMjpegHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    cam_id = "test-tls13-worker"
    sw_mod.CAMERAS[cam_id] = {
        "id": cam_id,
        "name": "TLS13 Phone",
        "endpoint": f"https://192.0.0.8:{port}/video/mjpeg",
        "protocol": "https",
        "source_type": "smartphone_ip_webcam",
        "observed_state": "CONNECTING",
        "desired_state": "STREAMING",
        "stream_epoch": 1,
    }
    monkeypatch.setattr(sw_mod, "pin_stream_url", _pin_to_loopback)
    stop_worker = threading.Event()
    t = threading.Thread(target=sw_mod.camera_worker, args=(cam_id, stop_worker), daemon=True)
    t.start()
    try:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and sw_mod.FRAMES.get(cam_id) is None:
            time.sleep(0.05)
        assert sw_mod.FRAMES.get(cam_id) is not None
        assert sw_mod.CAMERAS[cam_id]["observed_state"] == "STREAMING"
    finally:
        stop_worker.set()
        stop_srv.set()
        t.join(timeout=3.0)
        srv.shutdown()
        sw_mod.CAMERAS.pop(cam_id, None)
        sw_mod.FRAMES.pop(cam_id, None)
        sw_mod.HEALTH.pop(cam_id, None)
        sw_mod.OBSERVATIONS.pop(cam_id, None)


def _verify_digest_auth(auth_header: str, method: str, uri: str, username: str, password: str) -> bool:
    if not auth_header.lower().startswith("digest "):
        return False
    parsed = {k: (v1 or v2) for k, v1, v2 in re.findall(r'(\w+)=(?:"([^"]*)"|([^,\s]+))', auth_header)}
    if parsed.get("username") != username or not parsed.get("response"):
        return False
    ha1 = hashlib.md5(f"{username}:{parsed.get('realm', '')}:{password}".encode()).hexdigest()
    ha2 = hashlib.md5(f"{method}:{uri}".encode()).hexdigest()
    qop = parsed.get("qop")
    nonce = parsed.get("nonce", "")
    if qop:
        expected = hashlib.md5(
            f"{ha1}:{nonce}:{parsed.get('nc', '')}:{parsed.get('cnonce', '')}:{qop}:{ha2}".encode()
        ).hexdigest()
    else:
        expected = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
    return parsed["response"] == expected


def test_https_digest_auth_probe_and_live_stream(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cert_file, key_file = _make_self_signed_cert(tmp_path)
    jpg = _sample_jpeg_bytes()
    stop_srv = threading.Event()
    mode = {"stream_forever": False}

    class DigestCamHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            auth_hdr = self.headers.get("Authorization", "")
            if not _verify_digest_auth(auth_hdr, "GET", self.path, "admin", "camsecret"):
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Digest realm="phonecam", qop="auth", nonce="n12345"')
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.end_headers()
            count = 0
            while not stop_srv.is_set() and (mode["stream_forever"] or count < 2):
                try:
                    self.wfile.write(
                        b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                        + str(len(jpg)).encode()
                        + b"\r\n\r\n"
                        + jpg
                        + b"\r\n"
                    )
                    self.wfile.flush()
                    count += 1
                    time.sleep(0.02)
                except OSError:
                    break

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), DigestCamHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)
    monkeypatch.setattr(sw_mod, "pin_stream_url", _pin_to_loopback)
    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=frozenset({port}),
        site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
    )

    try:
        with pytest.raises(probe_mod.ProbeError) as missing_exc:
            probe_mod.probe_url(f"https://192.0.0.8:{port}/video", timeout=2.5, policy=policy)
        assert missing_exc.value.code == "auth_failed"
        assert "authentication required" in str(missing_exc.value).lower()

        with pytest.raises(probe_mod.ProbeError) as wrong_exc:
            probe_mod.probe_url(
                f"https://192.0.0.8:{port}/video",
                timeout=2.5,
                policy=policy,
                auth=("admin", "wrong"),
            )
        assert wrong_exc.value.code == "auth_failed"
        assert "check Username, Password" in str(wrong_exc.value)

        res, frames = probe_mod.probe_url(
            f"https://192.0.0.8:{port}/video",
            timeout=2.5,
            max_frames=2,
            policy=policy,
            auth=("admin", "camsecret"),
        )
        assert res.codec == "mjpeg"
        assert len(frames) >= 1

        mode["stream_forever"] = True
        monkeypatch.setenv("IBVAP_CREDENTIAL_KEY", "test-digest-credential-key-32byte")
        cam_id = "test-digest-worker"
        sw_mod.CAMERAS[cam_id] = {
            "id": cam_id,
            "name": "Digest Cam",
            "endpoint": f"https://192.0.0.8:{port}/video",
            "protocol": "https",
            "source_type": "ip_camera",
            "_enc": {
                "username": encrypt_secret("admin"),
                "password": encrypt_secret("camsecret"),
            },
            "observed_state": "CONNECTING",
            "desired_state": "STREAMING",
            "stream_epoch": 1,
        }
        stop_worker = threading.Event()
        worker_thread = threading.Thread(target=sw_mod.camera_worker, args=(cam_id, stop_worker), daemon=True)
        worker_thread.start()
        try:
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline and sw_mod.FRAMES.get(cam_id) is None:
                time.sleep(0.05)
            assert sw_mod.FRAMES.get(cam_id) is not None
            assert sw_mod.CAMERAS[cam_id]["observed_state"] == "STREAMING"
        finally:
            stop_worker.set()
            worker_thread.join(timeout=3.0)
            sw_mod.CAMERAS.pop(cam_id, None)
            sw_mod.FRAMES.pop(cam_id, None)
            sw_mod.HEALTH.pop(cam_id, None)
            sw_mod.OBSERVATIONS.pop(cam_id, None)
    finally:
        stop_srv.set()
        srv.shutdown()


def test_http_html_landing_page_with_401_substream_surfaces_auth_failed(monkeypatch: pytest.MonkeyPatch) -> None:
    class HtmlWithAuthStreamHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/video/mjpeg":
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="cam"')
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.end_headers()
            self.wfile.write(b'<html><body><img src="/video/mjpeg"/></body></html>')

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), HtmlWithAuthStreamHandler)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)
    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=frozenset({port}),
        site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
    )
    try:
        with pytest.raises(probe_mod.ProbeError) as exc_info:
            probe_mod.probe_url(f"http://192.0.0.8:{port}/", timeout=2.5, policy=policy)
        assert exc_info.value.code == "auth_failed"
        assert exc_info.value.stage == "Authenticating"
    finally:
        srv.shutdown()


def test_redact_error_text_scrubs_query_tokens() -> None:
    redacted = redact_error_text("GET https://admin:topsecret@192.0.0.8:4444/video?pwd=secret123&token=abc failed")
    assert "topsecret" not in redacted
    assert "secret123" not in redacted
    assert "abc" not in redacted
    assert "pwd=***" in redacted
    assert "token=***" in redacted


def test_http_403_unconfigured_app_credentials_message_is_preserved(monkeypatch: pytest.MonkeyPatch) -> None:
    class UnconfiguredCameraHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            body = (
                b"SECURITY ERROR: Authentication credentials not properly configured.\r\n"
                b"Configure username and password in app settings."
            )
            self.send_response(403)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), UnconfiguredCameraHandler)
    port = srv.server_port
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    monkeypatch.setattr(probe_mod, "pin_stream_url", _pin_to_loopback)
    policy = SSRFPolicy(
        allowed_schemes=frozenset({"http", "https", "rtsp", "rtsps"}),
        allowed_hosts=None,
        allowed_ports=frozenset({port}),
        site_cidr_allowlist=(ipaddress.ip_network("192.0.0.0/24"),),
    )
    try:
        for auth_pair in (None, ("admin", "pass")):
            with pytest.raises(probe_mod.ProbeError) as exc_info:
                probe_mod.probe_url(f"http://192.0.0.8:{port}/", timeout=2.5, policy=policy, auth=auth_pair)
            assert exc_info.value.code == "auth_failed"
            assert exc_info.value.stage == "Authenticating"
            assert "camera app settings" in str(exc_info.value).lower()
    finally:
        srv.shutdown()

    av_mod: Any = av
    forbidden_err = av_mod.error.HTTPForbiddenError(825242874, "403 Forbidden", "rtsp://192.0.0.8:8554/live")
    code, stage, msg = format_stream_error(forbidden_err, "rtsp://192.0.0.8:8554/live", has_auth=False)
    assert code == "auth_failed"
    assert stage == "Authenticating"
    assert "403 Forbidden" in msg
