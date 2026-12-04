"""Quick probe for camera URLs before we commit to streaming them.

Opens the stream with PyAV, grabs a few frames to make sure there's
actually video there. Handles the phone apps (DroidCam / IP Webcam)
specially since they serve endless MJPEG and normal probing hangs.

Note: don't use float seconds for media timing, stick to time_base + pts.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse, urlunparse

import av
import cv2
import numpy as np

from ibvap.core.credentials import build_authenticated_url
from ibvap.core.ssrf import DEFAULT_POLICY, SSRFPolicy, pin_stream_url
from ibvap.core.stream_diagnostics import (
    LocalTlsTunnel,
    auth_failed_message,
    diagnose_tcp_tls_target,
    format_stream_error,
    has_auth_credentials,
    is_auth_failure_error,
    is_forbidden_error,
    is_tls_or_schannel_failure,
    probe_http_mjpeg_fallback,
    redact_error_text,
)


def _redact_error(exc: Exception) -> str:  # pyright: ignore[reportUnusedFunction]  # imported in tests
    return redact_error_text(exc)


def normalize_mjpeg_url(url: str) -> str:
    """Fix up phone URLs. Most folks just type IP:port, we add /video.

    DroidCam runs on 4747, IP Webcam on 8080. Both expect /video at the end,
    without it you get the settings page instead of the feed.
    """
    clean = url.strip().strip('"').strip("'")
    try:
        parsed = urlparse(clean)
        path = parsed.path.lower().rstrip("/")
        if (
            parsed.scheme.lower() in ("http", "https")
            and parsed.port in (4747, 8080, 8000, 8081, 8082, 8008, 8888)
            and not path
        ):
            return urlunparse(parsed._replace(path="/video"))
    except Exception:
        pass
    return clean


@dataclass(frozen=True)
class ProbeResult:
    codec: str
    width: int
    height: int
    pix_fmt: str | None
    fps: float | None
    time_base_num: int
    time_base_den: int
    has_audio: bool
    duration_seconds: float | None
    is_valid: bool
    warnings: list[str]
    resolved_endpoint: str | None = None


@dataclass(frozen=True)
class FrameProbe:
    pts: int | None
    dts: int | None
    time_base: tuple[int, int]
    width: int
    height: int
    pix_fmt: str | None
    is_keyframe: bool
    sha256: str  # for frozen-frame detection
    decode_ms: float
    preview_b64: str | None = None


def probe_url(
    url: str,
    timeout: float = 5.0,
    max_frames: int = 5,
    policy: SSRFPolicy | None = None,
    auth: tuple[str | None, str | None] | None = None,
) -> tuple[ProbeResult, list[FrameProbe]]:
    """Try opening the URL, check for a video track, decode a couple frames.

    Raises ProbeError if there's no video, nothing decodes, or it times out.
    Preflights the clean URL first (DNS + redirect inspection); SSRFError
    propagates on denial. When auth is given, credentials are injected only
    into the URL handed to av.open - validation always sees the clean URL.
    Phone feeds need format="mpjpeg" or ffmpeg sits there guessing forever.
    Retries 3x on those since phone wifi drops packets a lot.
    """
    url = normalize_mjpeg_url(url)
    if policy is None:
        policy = DEFAULT_POLICY
    pinned_url, _ = pin_stream_url(url, policy, timeout=min(timeout, 3.0))
    open_url = pinned_url
    if auth is not None:
        open_url = build_authenticated_url(pinned_url, auth[0], auth[1])
    start = time.monotonic()
    # FFmpeg-level network timeout in microseconds.
    # Do NOT pass timeout= kwarg to av.open() — PyAV's I/O callback
    # triggers AVERROR_EXIT on continuous MJPEG streams before negotiation
    # completes, since multipart/x-mixed-replace has no finite container end.
    us = str(int(timeout * 1_000_000))
    opts: dict[str, str] = {
        "timeout": us,  # generic ffmpeg I/O timeout (microseconds)
        "stimeout": us,  # RTSP socket timeout (microseconds)
        "rw_timeout": us,  # HTTP/TCP read-write timeout (microseconds)
        "analyzeduration": us,  # limit format analysis time
        "probesize": "500000",  # 500KB probe buffer (enough for MJPEG headers)
    }
    parsed_url = urlparse(url)
    if parsed_url.scheme.lower() in ("http", "https") and not policy.allow_redirects:
        opts["follow_redirects"] = "0"
    scheme = parsed_url.scheme.lower()
    if scheme in ("rtsp", "rtsps"):
        opts["rtsp_transport"] = "tcp"
    path = parsed_url.path.lower().rstrip("/")
    is_ip_webcam_mjpeg = (scheme in ("http", "https", "mjpeg")) and (
        path in {"/video", "/videofeed", "/mjpegfeed"}
        or parsed_url.port in (4747, 8080)
        or scheme == "mjpeg"
        or path.endswith((".mjpg", ".mjpeg", "/mjpeg"))
    )

    container: Any = None
    tunnel: LocalTlsTunnel | None = None
    max_open_attempts = 3 if is_ip_webcam_mjpeg else 1
    for attempt in range(max_open_attempts):
        try:
            # IP Webcam / DroidCam serves an endless multipart/x-mixed-replace response.
            # Explicit mpjpeg demuxer avoids format probing delays and network timeouts.
            container = (
                av.open(open_url, format="mpjpeg", options=opts)
                if is_ip_webcam_mjpeg
                else av.open(open_url, options=opts)
            )
            break
        except Exception as e:
            av_mod: Any = av
            av_error: Any = getattr(av_mod, "error", None)
            invalid_data_err = getattr(av_error, "InvalidDataError", ConnectionResetError)
            eof_err = getattr(av_error, "EOFError", ConnectionResetError)
            av_ffmpeg_err: type[BaseException] = getattr(av_error, "FFmpegError", OSError)
            is_transport_err = isinstance(e, (OSError, av_ffmpeg_err))
            has_creds = has_auth_credentials(auth)

            # Retry transient I/O / socket busy errors on phone streams (but never retry 401/403).
            if (
                attempt < max_open_attempts - 1
                and not is_auth_failure_error(e)
                and isinstance(
                    e,
                    (invalid_data_err, eof_err, ConnectionResetError),
                )
            ):
                time.sleep(0.4)
                continue

            if is_transport_err and scheme in ("http", "https"):
                fallback = probe_http_mjpeg_fallback(
                    clean_url=url,
                    pinned_url=pinned_url,
                    timeout=timeout,
                    max_frames=max_frames,
                    allow_redirects=policy.allow_redirects,
                    auth=auth,
                )
                if fallback is not None:
                    return fallback

            if is_auth_failure_error(e):
                raise ProbeError(
                    auth_failed_message(has_creds, forbidden=is_forbidden_error(e)),
                    code="auth_failed",
                    stage="Authenticating",
                ) from e

            if is_transport_err and scheme == "rtsps" and is_tls_or_schannel_failure(e):
                pinned_parsed = urlparse(pinned_url)
                pinned_host = pinned_parsed.hostname or ""
                remote_port = pinned_parsed.port or 322
                tls_diag = diagnose_tcp_tls_target(
                    pinned_host, remote_port, parsed_url.hostname or "", "rtsps", timeout=min(timeout, 2.0)
                )
                if tls_diag is not None:
                    code, stage, safe_msg = tls_diag
                    raise ProbeError(safe_msg, code=code, stage=stage) from e

                # OpenSSL succeeded where Windows Schannel failed — tunnel via ephemeral 127.0.0.1 loopback.
                tunnel = LocalTlsTunnel(
                    pinned_host,
                    remote_port,
                    parsed_url.hostname or "",
                    scheme="rtsps",
                    timeout=timeout,
                )
                try:
                    local_port = tunnel.start()
                    tunnel_base = urlunparse(parsed_url._replace(scheme="rtsp", netloc=f"127.0.0.1:{local_port}"))
                    tunnel_url = build_authenticated_url(tunnel_base, auth[0], auth[1]) if auth else tunnel_base
                    container = av.open(tunnel_url, options=opts)
                    break
                except Exception as tunnel_exc:
                    tunnel.close()
                    tunnel = None
                    code, stage, safe_msg = format_stream_error(tunnel_exc, url, has_auth=has_creds)
                    raise ProbeError(safe_msg, code=code, stage=stage) from tunnel_exc

            if is_transport_err and scheme in ("rtsp", "rtsps"):
                pinned_parsed = urlparse(pinned_url)
                tcp_diag = diagnose_tcp_tls_target(
                    pinned_parsed.hostname or "",
                    pinned_parsed.port or (322 if scheme == "rtsps" else 554),
                    parsed_url.hostname or "",
                    scheme,
                    timeout=min(timeout, 2.0),
                )
                if tcp_diag is not None:
                    code, stage, safe_msg = tcp_diag
                    raise ProbeError(safe_msg, code=code, stage=stage) from e

            code, stage, safe_msg = format_stream_error(e, url, has_auth=has_creds)
            raise ProbeError(safe_msg, code=code, stage=stage) from e

    if container is None:
        if tunnel is not None:
            tunnel.close()
        raise ProbeError("Failed to open stream container", code="open_failed", stage="Connecting")

    try:
        # Use context manager? av.Container supports closing
        video_streams = [s for s in container.streams if s.type == "video"]
        audio_streams = [s for s in container.streams if s.type == "audio"]
        if not video_streams:
            raise ProbeError("No video track", code="no_video")
        v = video_streams[0]
        codec = v.codec_context.name or "unknown"  # type: ignore[attr-defined]
        # av versions differ on where width/height live; prefer stream then context
        width = int(getattr(v, "width", 0) or getattr(v.codec_context, "width", 0) or 0)  # type: ignore[attr-defined]
        height = int(getattr(v, "height", 0) or getattr(v.codec_context, "height", 0) or 0)  # type: ignore[attr-defined]
        pix_fmt = getattr(v.codec_context, "pix_fmt", None)  # type: ignore[attr-defined]
        # time_base
        tb = v.time_base
        tb_num, tb_den = (int(tb.numerator), int(tb.denominator)) if tb else (1, 1000)
        # fps via average_rate
        fps: float | None = None
        try:
            if v.average_rate and v.average_rate.denominator:
                fps = float(v.average_rate)
        except Exception:
            fps = None
        duration: float | None = None
        try:
            if container.duration is not None:
                duration = max(0.0, float(container.duration) / av.time_base)
            elif v.duration is not None and v.time_base:
                duration = max(0.0, float(v.duration * v.time_base))
        except Exception:
            duration = None
        warnings: list[str] = []
        if width == 0 or height == 0:
            warnings.append("zero_dimensions")
        has_audio = len(audio_streams) > 0

        result = ProbeResult(
            codec=codec,
            width=width,
            height=height,
            pix_fmt=str(pix_fmt) if pix_fmt else None,
            fps=fps,
            time_base_num=tb_num,
            time_base_den=tb_den,
            has_audio=has_audio,
            duration_seconds=duration,
            is_valid=True,
            warnings=warnings,
        )

        # decode few frames
        frames: list[FrameProbe] = []
        decode_deadline = start + timeout
        for packet in container.demux(video=0):
            if time.monotonic() > decode_deadline:
                break
            for frame in packet.decode():
                t0 = time.monotonic()
                preview_b64: str | None = None
                arr: np.ndarray | None = None
                try:
                    arr = np.asarray(frame.to_ndarray(format="rgb24"))
                    h = hashlib.sha256(arr[::16, ::16].tobytes()[:4096]).hexdigest()[:16]
                    if not frames:
                        bgr: np.ndarray = cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)
                        if bgr.shape[1] > 640:
                            scale = 640.0 / bgr.shape[1]
                            bgr = cv2.resize(bgr, (640, max(1, int(bgr.shape[0] * scale))))
                        ok, enc = cv2.imencode(".jpg", bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 75])
                        if ok:
                            b64_str = base64.b64encode(enc.tobytes()).decode("ascii")
                            preview_b64 = f"data:image/jpeg;base64,{b64_str}"
                except Exception:
                    try:
                        h = hashlib.sha256(arr.tobytes()[:4096]).hexdigest()[:16] if arr is not None else "nohash"
                    except Exception:
                        h = "nohash"
                dt = (time.monotonic() - t0) * 1000
                frames.append(
                    FrameProbe(
                        pts=frame.pts,
                        dts=frame.dts,
                        time_base=(tb_num, tb_den),
                        width=frame.width,
                        height=frame.height,
                        pix_fmt=str(frame.format.name) if frame.format else None,
                        is_keyframe=bool(frame.key_frame),
                        sha256=h,
                        decode_ms=dt,
                        preview_b64=preview_b64,
                    )
                )
                if len(frames) >= max_frames:
                    break
            if len(frames) >= max_frames:
                break

        if not frames:
            raise ProbeError("No decodable frames", code="no_frames")

        return result, frames
    finally:
        with contextlib.suppress(Exception):
            container.close()
        if tunnel is not None:
            with contextlib.suppress(Exception):
                tunnel.close()


class ProbeError(RuntimeError):
    def __init__(self, msg: str, code: str, stage: str = "Inspecting stream") -> None:
        super().__init__(msg)
        self.code = code
        self.stage = stage
