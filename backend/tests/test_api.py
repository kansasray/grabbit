"""Integration tests for the FastAPI app via TestClient.

Covers:
  * /files auth — API key accepted ONLY via the X-API-Key header, never a
    query string (P2), and path-traversal protection.
  * /api/download domain validation in the endpoint (P1 — endswith bypass).
  * recording endpoints return generic errors, not raw exception text (P2).
  * CORS is not a wildcard (P2).
  * auth — missing / wrong keys are rejected.
"""

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from tests.conftest import TEST_API_KEY


@pytest.fixture
def client():
    # `with` triggers the lifespan -> router singletons get initialised.
    with TestClient(app) as c:
        yield c


# ── auth ────────────────────────────────────────────────────────────────

def test_health_needs_no_auth(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}


def test_status_endpoint_rejects_missing_key(client):
    r = client.get("/api/status/some-id")
    assert r.status_code == 422  # X-API-Key header is required


def test_status_endpoint_rejects_wrong_key(client):
    r = client.get("/api/status/some-id", headers={"X-API-Key": "wrong"})
    assert r.status_code == 401


# ── /files auth — header only, no ?key= (P2) ────────────────────────────

def test_files_rejects_missing_key(client):
    r = client.get("/files/anything.mp4")
    assert r.status_code == 422  # header required, no query fallback


def test_files_rejects_query_string_key(client):
    """A ?key= query param must NOT authenticate — it would leak into logs."""
    r = client.get(f"/files/anything.mp4?key={TEST_API_KEY}")
    # Missing the required X-API-Key header -> 422, regardless of ?key=.
    assert r.status_code == 422


def test_files_rejects_wrong_header_key(client):
    r = client.get("/files/anything.mp4", headers={"X-API-Key": "nope"})
    assert r.status_code == 401


def test_files_serves_existing_file_with_header_key(client):
    settings.download_dir.mkdir(parents=True, exist_ok=True)
    fpath = settings.download_dir / "grabbit_test_clip.mp4"
    fpath.write_bytes(b"fake-video-bytes")
    try:
        r = client.get("/files/grabbit_test_clip.mp4",
                        headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 200
        assert r.content == b"fake-video-bytes"
    finally:
        fpath.unlink(missing_ok=True)


def test_files_404_for_unknown_file(client):
    r = client.get("/files/definitely-not-here.mp4",
                    headers={"X-API-Key": TEST_API_KEY})
    assert r.status_code == 404


def test_files_path_traversal_is_blocked(client):
    """A ../-style file_id must not escape download_dir."""
    # Place a secret file one level above download_dir.
    parent = settings.download_dir.parent
    secret = parent / "grabbit_secret_outside.txt"
    secret.write_text("top secret")
    try:
        r = client.get("/files/..%2Fgrabbit_secret_outside.txt",
                        headers={"X-API-Key": TEST_API_KEY})
        # Path().name strips the traversal; the file resolves inside
        # download_dir and is simply not found -> 404, never 200.
        assert r.status_code == 404
        assert r.content != b"top secret"
    finally:
        secret.unlink(missing_ok=True)


# ── /api/download domain validation (P1) ────────────────────────────────

def test_download_rejects_disallowed_domain(client):
    """An attacker look-alike domain must be rejected by the endpoint."""
    r = client.post(
        "/api/download",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://evilinstagram.com/p/abc/", "format": "best"},
    )
    assert r.status_code == 400
    assert "not allowed" in r.json()["detail"].lower()


def test_download_rejects_subdomain_suffix_trick(client):
    r = client.post(
        "/api/download",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://youtube.com.attacker.net/x", "format": "best"},
    )
    assert r.status_code == 400


def test_download_accepts_allowed_domain(client, monkeypatch):
    """A genuine allowed URL passes domain validation and is queued (202).

    The yt-dlp service is replaced with a stub so the endpoint's background
    task records the call instead of performing a real network download.
    """
    from app.routers import download as download_router

    calls = []

    async def fake_download(task_id, url, fmt, hint):
        calls.append((task_id, url, fmt, hint))

    monkeypatch.setattr(download_router._ytdlp_service, "download", fake_download)

    r = client.post(
        "/api/download",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "format": "best"},
    )
    assert r.status_code == 202
    body = r.json()
    assert body["status"] == "queued"
    assert body["task_id"]

    # The background task ran with the stub — exactly one queued download.
    assert len(calls) == 1
    assert calls[0][1] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"


def test_info_rejects_disallowed_domain(client):
    r = client.post(
        "/api/info",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://notyoutu.be/abc"},
    )
    assert r.status_code == 400


# ── recording error sanitisation (P2) ───────────────────────────────────

def test_recording_status_error_is_generic(client):
    """With OBS unreachable (no password configured) the endpoint must return
    a generic message, not raw obsws exception text."""
    r = client.get("/api/record/status", headers={"X-API-Key": TEST_API_KEY})
    # Either a controlled 409 (RuntimeError: not configured) or a generic 502.
    assert r.status_code in (409, 502)
    detail = r.json()["detail"]
    if r.status_code == 502:
        assert detail == "OBS status failed"  # generic, no internals leaked


# ── CORS (P2) ───────────────────────────────────────────────────────────

def test_cors_is_not_wildcard(client):
    """A random origin must not be echoed back as allowed."""
    r = client.get(
        "/health",
        headers={"Origin": "https://attacker.example"},
    )
    acao = r.headers.get("access-control-allow-origin")
    assert acao != "*"
    assert acao != "https://attacker.example"


def test_cors_allows_known_extension_page_origin(client):
    r = client.get(
        "/health",
        headers={"Origin": "https://www.youtube.com"},
    )
    assert r.headers.get("access-control-allow-origin") == "https://www.youtube.com"
