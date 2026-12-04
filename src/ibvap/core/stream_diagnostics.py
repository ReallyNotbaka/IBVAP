"""Stream transport diagnostics, OpenSSL MJPEG fallback, and TLS loopback relay.

Translates cryptic FFmpeg/PyAV/WinSock errno failures into clear operator
messages and provides an OpenSSL-backed path for HTTPS/RTSPS cameras when
FFmpeg's Windows Schannel backend fails TLS 1.3 or cipher negotiation.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import re
import socket
import ssl
import threading
import urllib.parse
from collections.abc import Iterator
from html.parser import HTMLParser
from typing import TYPE_CHECKING, cast

import cv2
import httpx
import numpy as np

from ibvap.core.ssrf import SSRFError

if TYPE_CHECKING:
    from ibvap.core.probe import FrameProbe, ProbeResult

_CRED_IN_TEXT_RE = re.compile(r"([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s@]+@")
_QUERY_SECRET_RE = re.compile(r"([?&](?:pwd|pass|password|token|auth|key)=)[^&\s'\"]+", re.IGNORECASE)
_ERRNO_PREFIX_RE = re.compile(r"\[Errno\s+-?\d+\]\s*", re.IGNORECASE)

_COMMON_MJPEG_PATHS: tuple[str, ...] = (
    "/video/mjpeg",
    "/video",
    "/videofeed",
    "/mjpegfeed",
    "/mjpeg",
    "/stream.mjpg",
)


def redact_error_text(exc: BaseException | str) -> str:
    """Scrub embedded credentials and query secrets from exception text."""
    return _QUERY_SECRET_RE.sub(r"\1***", _CRED_IN_TEXT_RE.sub(r"\1***@", str(exc)))


def has_auth_credentials(auth: tuple[str | None, str | None] | None) -> bool:
    """Return True when either username or password is non-empty."""
    if not auth:
        return False
    user, password = auth
    return bool((user or "") or (password or ""))


def auth_failed_message(
    has_auth: bool | None = None,
    *,
    forbidden: bool = False,
    detail: str | None = None,
) -> str:
    """Build an actionable operator message for 401/403 authentication errors."""
    if detail:
        clean_detail = " ".join(redact_error_text(detail).split())[:180]
        low_detail = clean_detail.lower()
        if any(
            tok in low_detail for tok in ("not properly configured", "in app settings", "credentials not configured")
        ):
            return (
                "Camera app blocked access (HTTP 403): Authentication credentials are not configured in the "
                "camera app settings. Set a username and password in the camera app first, then enter them here."
            )
        if forbidden and clean_detail:
            return f"Camera denied access (HTTP 403): {clean_detail}"
    if forbidden:
        return (
            "Camera denied access (403 Forbidden) — check that credentials and streaming permissions "
            "are configured in the camera app settings, then verify Username and Password."
        )
    if has_auth is False:
        return "Camera authentication required — open Credentials and enter Username and Password."
    return "Camera authentication failed — check Username, Password, or URL query token (HTTP 401/403)."


def is_forbidden_error(exc: BaseException) -> bool:
    """Return True when an exception indicates HTTP/RTSP 403 Forbidden rather than 401."""
    exc_name = type(exc).__name__
    if exc_name == "HTTPForbiddenError":
        return True
    combined = f"{redact_error_text(exc)} {_extract_av_log_text(exc)}".lower()
    has_403 = "403" in combined or "forbidden" in combined
    has_401 = "401" in combined or "unauthorized" in combined
    return has_403 and not has_401


def _format_http_auth_error(resp: httpx.Response, has_auth: bool) -> str:
    """Read an optional short plain-text 401/403 explanation from a camera response."""
    detail: str | None = None
    ct = resp.headers.get("content-type", "").lower()
    if resp.status_code == 403 and ("text/plain" in ct or not ct):
        raw = bytearray()
        with contextlib.suppress(Exception):
            for chunk in resp.iter_bytes(chunk_size=512):
                raw.extend(chunk)
                if len(raw) >= 512:
                    break
        if raw:
            decoded = raw[:512].decode("utf-8", errors="ignore").strip()
            if decoded and "<html" not in decoded.lower():
                detail = decoded
    return auth_failed_message(has_auth, forbidden=(resp.status_code == 403), detail=detail)


def is_auth_failure_error(exc: BaseException) -> bool:
    """Return True when an exception indicates HTTP/RTSP 401/403 authentication failure."""
    exc_name = type(exc).__name__
    if exc_name in {"HTTPUnauthorizedError", "HTTPForbiddenError"}:
        return True
    combined = f"{redact_error_text(exc)} {_extract_av_log_text(exc)}".lower()
    return any(tok in combined for tok in ("401", "403", "unauthorized", "forbidden", "authentication"))


def build_lenient_ssl_context() -> ssl.SSLContext:
    """Create an OpenSSL TLS client context supporting TLS 1.2/1.3 for IP cameras.

    IP/LAN cameras routinely present self-signed certificates whose CN/SAN does
    not match the local IP literal. Endpoint authorization and DNS pinning are
    enforced upstream by ``SSRFPolicy`` / ``pin_stream_url``.
    """
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _extract_av_log_text(exc: BaseException) -> str:
    log = getattr(exc, "log", None)
    if isinstance(log, tuple):
        typed_log = cast("tuple[object, ...]", log)
        log_tuple = tuple(str(part) for part in typed_log if part is not None)
        if len(log_tuple) >= 3:
            return f"{log_tuple[1]} {log_tuple[2]}".strip()
        return " ".join(log_tuple).strip()
    return ""


def format_stream_error(
    exc: BaseException,
    url: str,
    *,
    has_auth: bool | None = None,
) -> tuple[str, str, str]:
    """Map FFmpeg, PyAV, SSL, and OS socket errors to ``(code, stage, safe_message)``."""
    parsed = urllib.parse.urlparse(url)
    scheme = parsed.scheme.lower()
    host = parsed.hostname or "camera"
    port = parsed.port

    errno_val = getattr(exc, "errno", None)
    exc_name = type(exc).__name__
    msg = redact_error_text(exc)
    log_text = _extract_av_log_text(exc)
    combined = f"{msg} {log_text}".lower()

    if any(tok in combined for tok in ("401", "403", "unauthorized", "forbidden", "authentication")) or (
        exc_name in {"HTTPUnauthorizedError", "HTTPForbiddenError"}
    ):
        return (
            "auth_failed",
            "Authenticating",
            auth_failed_message(has_auth, forbidden=is_forbidden_error(exc)),
        )

    if exc_name == "HTTPNotFoundError" or errno_val == 875574520 or "404 not found" in combined:
        path = parsed.path or "/"
        return (
            "open_failed",
            "Inspecting stream",
            f"Camera returned HTTP/RTSP 404 Not Found for '{path}' — verify the Path field "
            "(e.g. /video, /video/mjpeg, or /live).",
        )

    if exc_name == "HTTPBadRequestError" or errno_val == 808465656 or "400 bad request" in combined:
        return (
            "open_failed",
            "Inspecting stream",
            "Camera rejected the stream request (400 Bad Request) — verify the Protocol and Path fields.",
        )

    if exc_name == "HTTPServerError" or errno_val == 1482175992 or "5xx server error" in combined:
        return (
            "open_failed",
            "Inspecting stream",
            "Camera returned a server error (5xx) — ensure streaming is started in the camera app.",
        )

    if (
        isinstance(exc, ConnectionRefusedError)
        or errno_val in (107, 111, 10061)
        or "connection refused" in combined
        or "wsaeconnrefused" in combined
    ):
        port_hint = f":{port}" if port else ""
        return (
            "open_failed",
            "Connecting",
            f"Connection refused by {host}{port_hint} — check the Port and confirm the camera app is streaming.",
        )

    if (
        isinstance(exc, (TimeoutError, socket.timeout))
        or errno_val in (110, 138, 10060)
        or "timed out" in combined
        or "etimedout" in combined
    ):
        return (
            "open_failed",
            "Connecting",
            f"Timed out waiting for response from {host} — check Wi-Fi/hotspot connectivity, port, and firewall.",
        )

    if errno_val in (113, 10051, 10065) or "no route to host" in combined or "unreachable" in combined:
        return (
            "open_failed",
            "Connecting",
            f"Camera host {host} is unreachable on the network — ensure both devices are on the same network.",
        )

    if (
        isinstance(exc, ssl.SSLError)
        or errno_val == 1313558101
        or any(
            tok in combined
            for tok in (
                "tls:",
                "0x800903",
                "security context",
                "ssl",
                "wrong_version_number",
                "http_request",
                "unsupported_protocol",
                "certificate",
            )
        )
    ):
        if scheme == "https":
            hint = "try switching Protocol to http:// or verify the camera supports HTTPS."
        elif scheme == "rtsps":
            hint = "try switching Protocol to rtsp:// or verify TLS on the camera."
        else:
            hint = "verify the stream Protocol matches what the camera expects."
        return (
            "open_failed",
            "Connecting",
            f"TLS/encrypted handshake failed for {host} — {hint}",
        )

    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError)) or errno_val in (104, 10053, 10054):
        if scheme == "http":
            return (
                "open_failed",
                "Connecting",
                f"Camera at {host} closed the plain HTTP connection — try switching Protocol to https://.",
            )
        if scheme == "rtsp":
            return (
                "open_failed",
                "Connecting",
                f"Camera at {host} closed the RTSP connection — try switching Protocol to rtsps://.",
            )
        return (
            "open_failed",
            "Connecting",
            f"Camera at {host} closed the connection unexpectedly — verify the Protocol and camera stream.",
        )

    if (
        exc_name in {"InvalidDataError", "EOFError"}
        or errno_val in (1094995529, 5)
        or "stream ends prematurely" in combined
        or "invalid data found" in combined
    ):
        if scheme in ("http", "https"):
            return (
                "open_failed",
                "Inspecting stream",
                "Connected to endpoint, but received non-video or web page data — "
                "check the Path (e.g. /video or /video/mjpeg) or try RTSP/RTSPS.",
            )
        return (
            "open_failed",
            "Inspecting stream",
            "Connected to endpoint, but received invalid stream data — verify the Protocol and Path.",
        )

    clean_msg = _ERRNO_PREFIX_RE.sub("", msg).strip()
    return ("open_failed", "Inspecting stream", f"Failed to open stream: {clean_msg}")


def is_tls_or_schannel_failure(exc: BaseException) -> bool:
    """Return True when PyAV likely failed on Windows Schannel / TLS negotiation."""
    if isinstance(exc, ssl.SSLError):
        return True
    errno_val = getattr(exc, "errno", None)
    if errno_val == 1313558101:
        return True
    combined = f"{redact_error_text(exc)} {_extract_av_log_text(exc)}".lower()
    return any(tok in combined for tok in ("tls:", "0x800903", "security context", "schannel"))


class _ImgSrcParser(HTMLParser):
    """Extract candidate image/stream URLs from an HTML landing page."""

    def __init__(self) -> None:
        super().__init__()
        self.candidates: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() not in {"img", "source", "video"}:
            return
        for key, value in attrs:
            if key.lower() == "src" and value:
                self.candidates.append(value.strip())


def _extract_same_origin_candidates(html_text: str, base_url: str) -> list[str]:
    parser = _ImgSrcParser()
    with contextlib.suppress(Exception):
        parser.feed(html_text[:65536])

    base_parsed = urllib.parse.urlparse(base_url)
    seen: list[str] = []
    for raw_src in parser.candidates:
        if not raw_src or raw_src.startswith(("data:", "javascript:")):
            continue
        joined = urllib.parse.urljoin(base_url, raw_src)
        parsed = urllib.parse.urlparse(joined)
        if parsed.scheme == base_parsed.scheme and parsed.netloc == base_parsed.netloc:
            path = parsed.path or "/"
            candidate = f"{path}?{parsed.query}" if parsed.query else path
            if candidate not in seen:
                seen.append(candidate)
    for path in _COMMON_MJPEG_PATHS:
        if path not in seen:
            seen.append(path)
    return seen


def _build_httpx_auth(auth: tuple[str | None, str | None] | None) -> httpx.Auth | None:
    if not has_auth_credentials(auth) or auth is None:
        return None
    user, password = auth
    return httpx.BasicAuth(user or "", password or "")


@contextlib.contextmanager
def _open_http_stream(
    pinned_url: str,
    *,
    ssl_ctx: ssl.SSLContext,
    timeout: httpx.Timeout,
    allow_redirects: bool,
    headers: dict[str, str],
    auth: tuple[str | None, str | None] | None,
) -> Iterator[httpx.Response]:
    """Open an HTTP/HTTPS stream supporting Basic Auth with transparent Digest Auth retry."""
    httpx_auth = _build_httpx_auth(auth)
    with (
        httpx.Client(
            verify=ssl_ctx,
            follow_redirects=allow_redirects,
            timeout=timeout,
            auth=httpx_auth,
        ) as basic_client,
        basic_client.stream("GET", pinned_url, headers=headers) as basic_resp,
    ):
        www_auth = basic_resp.headers.get("www-authenticate", "").lower()
        retry_digest = (
            basic_resp.status_code == 401 and has_auth_credentials(auth) and "digest" in www_auth and auth is not None
        )
        if not retry_digest:
            yield basic_resp
            return

    if auth is not None:
        with (
            httpx.Client(
                verify=ssl_ctx,
                follow_redirects=allow_redirects,
                timeout=timeout,
                auth=httpx.DigestAuth(auth[0] or "", auth[1] or ""),
            ) as digest_client,
            digest_client.stream("GET", pinned_url, headers=headers) as digest_resp,
        ):
            yield digest_resp


def _is_mjpeg_content_type(content_type: str) -> bool:
    ct = content_type.lower()
    return "multipart/x-mixed-replace" in ct or "image/jpeg" in ct or "video/x-motion-jpeg" in ct


def _extract_jpegs_from_buffer(buffer: bytearray, scan_state: list[int] | None = None) -> list[bytes]:
    """Extract complete JPEG frames (SOI..EOI) from a mutable stream buffer."""
    frames: list[bytes] = []
    start_pos = scan_state[0] if scan_state is not None else 2
    while True:
        soi = buffer.find(b"\xff\xd8")
        if soi == -1:
            if len(buffer) > 1:
                del buffer[:-1]
            start_pos = 2
            break
        if soi > 0:
            del buffer[:soi]
            start_pos = 2
        search_from = max(2, min(start_pos, max(2, len(buffer) - 1)))
        eoi = buffer.find(b"\xff\xd9", search_from)
        if eoi == -1:
            if len(buffer) > 4 * 1024 * 1024:
                buffer.clear()
                start_pos = 2
            else:
                start_pos = max(2, len(buffer) - 1)
            break
        frame_bytes = bytes(buffer[: eoi + 2])
        del buffer[: eoi + 2]
        start_pos = 2
        if len(frame_bytes) > 100:
            frames.append(frame_bytes)
    if scan_state is not None:
        scan_state[0] = start_pos
    return frames


def iter_http_mjpeg_jpegs(
    pinned_url: str,
    *,
    host_header: str,
    timeout: float,
    allow_redirects: bool = False,
    auth: tuple[str | None, str | None] | None = None,
) -> Iterator[bytes]:
    """Stream validated JPEG frames from an HTTP/HTTPS MJPEG feed over OpenSSL.

    Supports TLS 1.3 and self-signed LAN camera certs seamlessly while honoring
    the pre-pinned IP literal and ``allow_redirects`` policy.
    """
    ssl_ctx = build_lenient_ssl_context()
    req_timeout = httpx.Timeout(connect=min(timeout, 3.0), read=max(timeout, 3.0), write=2.0, pool=2.0)
    headers = {"Host": host_header, "User-Agent": "IBVAP-Stream/1.0"}

    with _open_http_stream(
        pinned_url,
        ssl_ctx=ssl_ctx,
        timeout=req_timeout,
        allow_redirects=allow_redirects,
        headers=headers,
        auth=auth,
    ) as resp:
        if resp.status_code in (301, 302, 303, 307, 308) and not allow_redirects:
            raise SSRFError("blocked_redirect", "Redirects are not allowed by policy")
        if resp.status_code in (401, 403):
            raise RuntimeError(_format_http_auth_error(resp, has_auth_credentials(auth)))
        if resp.status_code >= 400:
            raise RuntimeError(f"HTTP {resp.status_code} {resp.reason_phrase}")

        content_type = resp.headers.get("content-type", "")
        if not _is_mjpeg_content_type(content_type) and content_type:
            raise RuntimeError(f"Unsupported HTTP content-type: {content_type}")

        buf = bytearray()
        scan_state = [2]
        for chunk in resp.iter_bytes(chunk_size=65536):
            if not chunk:
                continue
            buf.extend(chunk)
            yield from _extract_jpegs_from_buffer(buf, scan_state)


def _probe_single_http_target(
    pinned_url: str,
    *,
    host_header: str,
    timeout: float,
    max_frames: int,
    allow_redirects: bool,
    auth: tuple[str | None, str | None] | None,
) -> tuple[str, str, bytes, list[bytes]]:
    """Inspect one pinned HTTP/HTTPS target. Returns ``(kind, content_type, html_prefix, jpegs)``."""
    ssl_ctx = build_lenient_ssl_context()
    req_timeout = httpx.Timeout(connect=min(timeout, 2.5), read=max(timeout, 2.0), write=2.0, pool=2.0)
    headers = {"Host": host_header, "User-Agent": "IBVAP-Probe/1.0"}

    with _open_http_stream(
        pinned_url,
        ssl_ctx=ssl_ctx,
        timeout=req_timeout,
        allow_redirects=False,
        headers=headers,
        auth=auth,
    ) as resp:
        if resp.status_code in (301, 302, 303, 307, 308):
            if not allow_redirects:
                raise SSRFError("blocked_redirect", "Redirects are not allowed by policy")
            return ("redirect", resp.headers.get("location", ""), b"", [])
        if resp.status_code in (401, 403):
            raise _DiagnosedProbeFailure(
                "auth_failed",
                "Authenticating",
                _format_http_auth_error(resp, has_auth_credentials(auth)),
            )
        if resp.status_code == 404:
            path = urllib.parse.urlparse(pinned_url).path or "/"
            raise _DiagnosedProbeFailure(
                "open_failed",
                "Inspecting stream",
                f"Camera returned HTTP 404 Not Found for '{path}' — "
                "verify the Path field (e.g. /video, /video/mjpeg, or /live).",
            )
        if resp.status_code >= 400:
            raise _DiagnosedProbeFailure(
                "open_failed",
                "Inspecting stream",
                f"Camera returned HTTP {resp.status_code} {resp.reason_phrase} — "
                "check stream settings in the camera app.",
            )

        ct = resp.headers.get("content-type", "")
        ct_low = ct.lower()
        if "text/html" in ct_low or "application/xhtml" in ct_low:
            preview = bytearray()
            for chunk in resp.iter_bytes(chunk_size=8192):
                preview.extend(chunk)
                if len(preview) >= 32768:
                    break
            return ("html", ct, bytes(preview[:32768]), [])

        if _is_mjpeg_content_type(ct_low):
            jpegs: list[bytes] = []
            buf = bytearray()
            for chunk in resp.iter_bytes(chunk_size=16384):
                if not chunk:
                    continue
                buf.extend(chunk)
                jpegs.extend(_extract_jpegs_from_buffer(buf))
                if len(jpegs) >= max_frames:
                    break
                if "image/jpeg" in ct_low and buf.startswith(b"\xff\xd8") and len(jpegs) >= 1:
                    break
            return ("mjpeg", ct, b"", jpegs[:max_frames])

        return ("other", ct, b"", [])


class _DiagnosedProbeFailure(RuntimeError):
    def __init__(self, code: str, stage: str, safe_message: str) -> None:
        super().__init__(safe_message)
        self.code = code
        self.stage = stage
        self.safe_message = safe_message


def _frames_from_jpegs(jpegs: list[bytes]) -> tuple[ProbeResult, list[FrameProbe]]:
    from ibvap.core.probe import FrameProbe, ProbeError, ProbeResult

    frames: list[FrameProbe] = []
    for jpg_bytes in jpegs:
        arr_raw = np.frombuffer(jpg_bytes, dtype=np.uint8)
        bgr = cast("np.ndarray | None", cv2.imdecode(arr_raw, cv2.IMREAD_COLOR))
        if bgr is None or bgr.size == 0:
            continue
        h_val, w_val = int(bgr.shape[0]), int(bgr.shape[1])
        h_digest = hashlib.sha256(bgr[::16, ::16].tobytes()[:4096]).hexdigest()[:16]
        preview_b64: str | None = None
        if not frames:
            preview_img = bgr
            if w_val > 640:
                scale = 640.0 / w_val
                preview_img = cv2.resize(bgr, (640, max(1, int(h_val * scale))))
            ok, enc = cv2.imencode(".jpg", preview_img, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
            if ok:
                preview_b64 = f"data:image/jpeg;base64,{base64.b64encode(enc.tobytes()).decode('ascii')}"
        frames.append(
            FrameProbe(
                pts=None,
                dts=None,
                time_base=(1, 1000),
                width=w_val,
                height=h_val,
                pix_fmt="yuvj420p",
                is_keyframe=True,
                sha256=h_digest,
                decode_ms=0.0,
                preview_b64=preview_b64,
            )
        )
    if not frames:
        raise ProbeError("Connected to stream, but no decodable video frames arrived", code="no_frames")

    result = ProbeResult(
        codec="mjpeg",
        width=frames[0].width,
        height=frames[0].height,
        pix_fmt="yuvj420p",
        fps=None,
        time_base_num=1,
        time_base_den=1000,
        has_audio=False,
        duration_seconds=None,
        is_valid=True,
        warnings=[],
    )
    return result, frames


def probe_http_mjpeg_fallback(
    *,
    clean_url: str,
    pinned_url: str,
    timeout: float,
    max_frames: int,
    allow_redirects: bool,
    auth: tuple[str | None, str | None] | None,
) -> tuple[ProbeResult, list[FrameProbe]] | None:
    """Attempt OpenSSL HTTP/HTTPS inspection and MJPEG probe when ``av.open`` fails.

    Returns ``(ProbeResult, frames)`` on recovery, raises ``ProbeError`` on
    definitive diagnosis (TLS mismatch, HTML viewer page, 401/404, etc.), or
    returns ``None`` if diagnosis is inconclusive so caller falls back to the
    formatted original PyAV error.
    """
    from dataclasses import replace

    from ibvap.core.probe import ProbeError

    clean_parsed = urllib.parse.urlparse(clean_url)
    orig_host = clean_parsed.hostname or ""
    host_header = f"[{orig_host}]" if ":" in orig_host and not orig_host.startswith("[") else orig_host
    if clean_parsed.port is not None:
        host_header = f"{host_header}:{clean_parsed.port}"

    try:
        kind, ct_or_loc, html_bytes, jpegs = _probe_single_http_target(
            pinned_url,
            host_header=host_header,
            timeout=timeout,
            max_frames=max_frames,
            allow_redirects=allow_redirects,
            auth=auth,
        )
    except SSRFError:
        raise
    except _DiagnosedProbeFailure as diag:
        raise ProbeError(diag.safe_message, code=diag.code, stage=diag.stage) from None
    except httpx.ConnectTimeout as exc:
        raise ProbeError(
            f"Timed out waiting for response from {clean_parsed.hostname or 'camera'} — "
            "check Wi-Fi/hotspot connectivity, port, and firewall.",
            code="open_failed",
            stage="Connecting",
        ) from exc
    except httpx.ReadTimeout as exc:
        raise ProbeError(
            f"Connected to {clean_parsed.hostname or 'camera'}, but timed out waiting for video data.",
            code="open_failed",
            stage="Inspecting stream",
        ) from exc
    except httpx.ConnectError as exc:
        code, stage, safe_msg = format_stream_error(exc.__cause__ or exc, clean_url)
        raise ProbeError(safe_msg, code=code, stage=stage) from exc
    except Exception:
        return None

    if kind == "mjpeg":
        return _frames_from_jpegs(jpegs)

    if kind == "html":
        is_root = (clean_parsed.path or "") in ("", "/")
        if is_root:
            html_text = html_bytes.decode("utf-8", errors="ignore")
            candidates = _extract_same_origin_candidates(html_text, clean_url)
            pinned_parsed = urllib.parse.urlparse(pinned_url)
            last_auth_failure: _DiagnosedProbeFailure | None = None
            for candidate_path in candidates:
                cand_parts = urllib.parse.urlparse(candidate_path)
                cand_query = cand_parts.query or clean_parsed.query
                cand_pinned = urllib.parse.urlunparse(pinned_parsed._replace(path=cand_parts.path, query=cand_query))
                cand_clean = urllib.parse.urlunparse(clean_parsed._replace(path=cand_parts.path, query=cand_query))
                try:
                    ckind, _, _, cjpegs = _probe_single_http_target(
                        cand_pinned,
                        host_header=host_header,
                        timeout=min(timeout, 1.5),
                        max_frames=max_frames,
                        allow_redirects=allow_redirects,
                        auth=auth,
                    )
                    if ckind == "mjpeg" and cjpegs:
                        res, frames = _frames_from_jpegs(cjpegs)
                        return replace(res, resolved_endpoint=cand_clean), frames
                except _DiagnosedProbeFailure as diag:
                    if diag.code == "auth_failed" and last_auth_failure is None:
                        last_auth_failure = diag
                except Exception:
                    pass
            if last_auth_failure is not None:
                raise ProbeError(
                    last_auth_failure.safe_message,
                    code=last_auth_failure.code,
                    stage=last_auth_failure.stage,
                )

        host_display = clean_parsed.hostname or "camera"
        raise ProbeError(
            "Endpoint returned an HTML web page (text/html) instead of a video stream. "
            "Enter the camera's stream path (e.g. /video or /video/mjpeg) or switch to its "
            f"RTSP/RTSPS URL (e.g. rtsps://{host_display}:8554/live).",
            code="unsupported_media",
            stage="Inspecting stream",
        )

    if kind == "other" and ct_or_loc:
        ct_clean = ct_or_loc.split(";")[0].strip()
        raise ProbeError(
            f"Endpoint responded with unsupported content type '{ct_clean}' instead of a video stream.",
            code="unsupported_media",
            stage="Inspecting stream",
        )

    return None


def _wrap_tls_socket(raw_sock: socket.socket, orig_host: str) -> ssl.SSLSocket:
    import ipaddress

    sni: str | None = None
    try:
        ipaddress.ip_address(orig_host)
    except ValueError:
        sni = orig_host or None
    return build_lenient_ssl_context().wrap_socket(raw_sock, server_hostname=sni)


class LocalTlsTunnel:
    """Ephemeral 127.0.0.1 loopback-to-OpenSSL bridge for TLSv1.3 RTSPS/HTTPS streams.

    Connects strictly to the pre-resolved SSRF-pinned IP literal so DNS rebinding
    cannot occur. Used as a fallback when FFmpeg's Windows Schannel TLS fails.
    """

    def __init__(
        self,
        pinned_ip: str,
        remote_port: int,
        orig_host: str,
        *,
        scheme: str = "rtsps",
        timeout: float = 3.0,
    ) -> None:
        self._pinned_ip = pinned_ip
        self._remote_port = remote_port
        self._orig_host = orig_host
        self._scheme = scheme
        self._timeout = timeout
        host_fmt = f"[{orig_host}]" if ":" in orig_host and not orig_host.startswith("[") else orig_host
        self._remote_authority = f"{scheme}://{host_fmt}:{remote_port}".encode("ascii")
        self._stop = threading.Event()
        self._server: socket.socket | None = None
        self._upstream: ssl.SSLSocket | None = None
        self._accept_thread: threading.Thread | None = None
        self.local_port: int = 0

    def start(self) -> int:
        raw_sock = socket.create_connection((self._pinned_ip, self._remote_port), timeout=min(self._timeout, 3.0))
        try:
            tls_sock = _wrap_tls_socket(raw_sock, self._orig_host)
        except Exception:
            with contextlib.suppress(Exception):
                raw_sock.close()
            raise

        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            srv.settimeout(max(self._timeout, 2.0))
            self.local_port = int(srv.getsockname()[1])
        except Exception:
            with contextlib.suppress(Exception):
                srv.close()
            with contextlib.suppress(Exception):
                tls_sock.close()
            raise

        self._server = srv
        self._upstream = tls_sock
        self._accept_thread = threading.Thread(target=self._serve_once, daemon=True, name="tls-loopback")
        self._accept_thread.start()
        return self.local_port

    def _rewrite_c2s(self, data: bytes) -> bytes:
        local_auth = f"rtsp://127.0.0.1:{self.local_port}".encode("ascii")
        return data.replace(local_auth, self._remote_authority)

    def _rewrite_s2c(self, data: bytes) -> bytes:
        # Leave binary interleaved RTP ($...) untouched
        if data.startswith(b"$"):
            return data
        local_auth = f"rtsp://127.0.0.1:{self.local_port}".encode("ascii")
        return data.replace(self._remote_authority, local_auth)

    def _pump(self, src: socket.socket, dst: socket.socket, *, c2s: bool) -> None:
        src.settimeout(None)
        while not self._stop.is_set():
            try:
                chunk = src.recv(32768)
            except (OSError, ssl.SSLError):
                break
            if not chunk:
                break
            payload = self._rewrite_c2s(chunk) if c2s else self._rewrite_s2c(chunk)
            try:
                dst.sendall(payload)
            except (OSError, ssl.SSLError):
                break
        self._stop.set()
        with contextlib.suppress(Exception):
            dst.shutdown(socket.SHUT_WR)

    def _serve_once(self) -> None:
        srv = self._server
        upstream = self._upstream
        if srv is None or upstream is None:
            return
        local_conn: socket.socket | None = None
        try:
            local_conn, _ = srv.accept()
            t1 = threading.Thread(target=self._pump, args=(local_conn, upstream), kwargs={"c2s": True}, daemon=True)
            t2 = threading.Thread(target=self._pump, args=(upstream, local_conn), kwargs={"c2s": False}, daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
        except OSError:
            pass
        finally:
            if local_conn is not None:
                with contextlib.suppress(Exception):
                    local_conn.close()
            self.close()

    def close(self) -> None:
        self._stop.set()
        if self._server is not None:
            with contextlib.suppress(Exception):
                self._server.close()
            self._server = None
        if self._upstream is not None:
            with contextlib.suppress(Exception):
                self._upstream.close()
            self._upstream = None
        t = self._accept_thread
        if t is not None and t is not threading.current_thread() and t.is_alive():
            t.join(timeout=0.5)

    def __enter__(self) -> LocalTlsTunnel:
        self.start()
        return self

    def __exit__(self, *args: object) -> None:
        self.close()


def diagnose_tcp_tls_target(
    pinned_ip: str, port: int, orig_host: str, scheme: str, timeout: float = 2.0
) -> tuple[str, str, str] | None:
    """Verify TCP reachability and OpenSSL TLS handshake for non-HTTP or inconclusive streams."""
    raw: socket.socket | None = None
    try:
        raw = socket.create_connection((pinned_ip, port), timeout=min(timeout, 2.0))
        if scheme in ("https", "rtsps"):
            with _wrap_tls_socket(raw, orig_host):
                return None
        return None
    except Exception as exc:
        return format_stream_error(exc, f"{scheme}://{orig_host}:{port}")
    finally:
        if raw is not None:
            with contextlib.suppress(Exception):
                raw.close()
