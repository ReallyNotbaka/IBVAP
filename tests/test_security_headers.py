"""Tests for HTTP security headers middleware."""

from __future__ import annotations

from collections.abc import AsyncGenerator

import pytest
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from httpx import ASGITransport, AsyncClient

from ibvap.api.app import SecurityHeadersMiddleware, create_app


@pytest.mark.asyncio
async def test_api_responses_include_security_headers() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        res = await client.get("/api/v1/health")
    assert res.status_code == 200
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert res.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert res.headers["permissions-policy"] == "camera=(), microphone=(), geolocation=()"
    csp = res.headers["content-security-policy"]
    assert "default-src 'self'" in csp
    assert "frame-ancestors 'none'" in csp
    assert "strict-transport-security" not in res.headers


@pytest.mark.asyncio
async def test_error_responses_include_security_headers() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        res = await client.post("/api/v1/cameras", json={})
    assert res.status_code == 401
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert "content-security-policy" in res.headers


@pytest.mark.asyncio
async def test_docs_skip_restrictive_csp_but_keep_core_headers() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        res = await client.get("/docs")
    assert res.status_code == 200
    assert res.headers["x-content-type-options"] == "nosniff"
    assert res.headers["x-frame-options"] == "DENY"
    assert "content-security-policy" not in res.headers


@pytest.mark.asyncio
async def test_hsts_added_only_for_https_requests() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client:
        plain = await client.get("/api/v1/health")
        proxied = await client.get("/api/v1/health", headers={"X-Forwarded-Proto": "https"})
    assert "strict-transport-security" not in plain.headers
    assert proxied.headers["strict-transport-security"] == "max-age=31536000; includeSubDomains"


@pytest.mark.asyncio
async def test_streaming_response_gets_security_headers_without_buffering() -> None:
    app = FastAPI()
    app.add_middleware(SecurityHeadersMiddleware)

    async def _stream() -> StreamingResponse:
        async def gen() -> AsyncGenerator[bytes, None]:
            yield b"chunk-1"
            yield b"chunk-2"

        return StreamingResponse(gen(), media_type="multipart/x-mixed-replace; boundary=frame")

    app.add_api_route("/_test/stream", _stream, methods=["GET"])

    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as client,
        client.stream("GET", "/_test/stream") as res,
    ):
        body = await res.aread()
        assert res.status_code == 200
        assert res.headers["x-content-type-options"] == "nosniff"
        assert body == b"chunk-1chunk-2"
