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


def test_files_head_preflight_works(client):
    """The extension HEAD-preflights /files before chrome.downloads; a 405
    here silently broke every backend (YT/FB/stream) download."""
    fpath = settings.download_dir / "head_probe.mp4"
    fpath.parent.mkdir(parents=True, exist_ok=True)
    fpath.write_bytes(b"0123456789")
    try:
        r = client.head("/files/head_probe.mp4", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 200
        assert r.headers["content-length"] == "10"
        r = client.head("/files/missing.mp4", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 404
        r = client.head("/files/head_probe.mp4", headers={"X-API-Key": "nope"})
        assert r.status_code in (401, 403)
    finally:
        fpath.unlink(missing_ok=True)


def test_files_delete_removes_staging_copy(client):
    fpath = settings.download_dir / "staging_probe.mp4"
    fpath.parent.mkdir(parents=True, exist_ok=True)
    fpath.write_bytes(b"x")
    outside = settings.download_dir.parent / "grabbit_delete_outside.txt"
    outside.write_text("keep")
    try:
        r = client.delete("/files/staging_probe.mp4", headers={"X-API-Key": "nope"})
        assert r.status_code in (401, 403) and fpath.exists()
        r = client.delete("/files/staging_probe.mp4", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 204 and not fpath.exists()
        r = client.delete("/files/staging_probe.mp4", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 404
        # traversal never escapes download_dir
        r = client.delete("/files/..%2Fgrabbit_delete_outside.txt", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 404 and outside.exists()
    finally:
        fpath.unlink(missing_ok=True)
        outside.unlink(missing_ok=True)


def test_files_delete_permission_error_is_409(client, monkeypatch):
    fpath = settings.download_dir / "tcc_probe.mp4"
    fpath.parent.mkdir(parents=True, exist_ok=True)
    fpath.write_bytes(b"x")

    def deny(self, missing_ok=False):
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(Path, "unlink", deny)
    try:
        r = client.delete("/files/tcc_probe.mp4", headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 409
        assert "/Users" not in r.text and "tcc_probe" not in r.text
    finally:
        monkeypatch.undo()
        fpath.unlink(missing_ok=True)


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
    """A ../-style file_id must not escape download_dir.

    NOTE: the encoded '/' means this URL never matches the /files/{file_id}
    route at all (Starlette matches on the decoded path) — the 404 here is
    route-level defence. The endpoint's own sanitisation is covered by the
    direct-call test below.
    """
    parent = settings.download_dir.parent
    secret = parent / "grabbit_secret_outside.txt"
    secret.write_text("top secret")
    try:
        r = client.get("/files/..%2Fgrabbit_secret_outside.txt",
                        headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 404
        assert r.content != b"top secret"
    finally:
        secret.unlink(missing_ok=True)


def test_files_dotdot_segment_is_blocked(client):
    """'%2E%2E' decodes to '..' which DOES match the route — the endpoint's
    own guard must reject it (the parent dir exists, so without the guard
    this would resolve outside download_dir)."""
    settings.download_dir.mkdir(parents=True, exist_ok=True)
    r = client.get("/files/%2E%2E", headers={"X-API-Key": TEST_API_KEY})
    assert r.status_code == 404


async def test_serve_file_sanitises_traversal_names_directly():
    """Call the endpoint function directly, bypassing route matching, so the
    sanitisation itself is exercised (the HTTP traversal test above never
    reaches the function)."""
    from fastapi import HTTPException

    from app.routers.files import serve_file

    parent = settings.download_dir.parent
    secret = parent / "grabbit_secret_outside.txt"
    secret.write_text("top secret")
    try:
        for evil in ("../grabbit_secret_outside.txt",
                     "..\\grabbit_secret_outside.txt",
                     "..",
                     ""):
            with pytest.raises(HTTPException) as exc_info:
                await serve_file(evil, "ignored")
            assert exc_info.value.status_code == 404
    finally:
        secret.unlink(missing_ok=True)


def test_files_serves_filename_containing_hash(client):
    """Filenames with '#' (e.g. YouTube '#shorts' titles) must be servable
    via the percent-encoded download_url the backend now produces."""
    from app.services.ytdlp_service import make_download_url

    settings.download_dir.mkdir(parents=True, exist_ok=True)
    fname = "Chan_#shorts_best.mp4"
    fpath = settings.download_dir / fname
    fpath.write_bytes(b"shorts-bytes")
    try:
        url = make_download_url(fname)
        # The '#' must be encoded — unencoded it becomes a URL fragment and
        # the fetch requests a truncated path -> 404.
        assert "#" not in url
        r = client.get(url, headers={"X-API-Key": TEST_API_KEY})
        assert r.status_code == 200
        assert r.content == b"shorts-bytes"
    finally:
        fpath.unlink(missing_ok=True)


# ── /api/download domain validation (P1) ────────────────────────────────

@pytest.fixture
def whitelist_only(monkeypatch):
    """Whitelist-only mode (GRABBIT_ALLOW_PUBLIC_DOMAINS=false) — the
    look-alike-domain tests below are about the whitelist matcher."""
    monkeypatch.setattr(settings, "allow_public_domains", False)


def _fake_dns(monkeypatch, mapping):
    import socket

    def fake_getaddrinfo(host, *a, **kw):
        if host not in mapping:
            raise socket.gaierror("no such host")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 0)) for ip in mapping[host]]

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)


@pytest.mark.parametrize("url", [
    "http://localhost:8002/files/x",
    "http://127.0.0.1/admin",
    "http://internal.test/",          # resolves to 10.0.0.5
    "http://metadata.test/latest",    # resolves to 169.254.169.254
    "http://mixed.test/",             # one public + one private address
    "http://[::1]/",
    "http://nxdomain.test/",          # does not resolve
])
def test_download_public_mode_blocks_internal_hosts(client, monkeypatch, url):
    _fake_dns(monkeypatch, {
        "internal.test": ["10.0.0.5"],
        "metadata.test": ["169.254.169.254"],
        "mixed.test": ["93.184.215.14", "192.168.1.10"],
        "127.0.0.1": ["127.0.0.1"],
        "::1": ["::1"],
    })
    r = client.post("/api/download", headers={"X-API-Key": TEST_API_KEY},
                    json={"url": url, "format": "best"})
    assert r.status_code == 400, url


def test_download_public_mode_accepts_public_page(client, monkeypatch):
    from app.routers import download as download_router

    calls = []

    async def fake_download(task_id, url, fmt, hint, cookies=None):
        calls.append(url)

    monkeypatch.setattr(download_router._ytdlp_service, "download", fake_download)
    _fake_dns(monkeypatch, {"news.example": ["93.184.215.14"]})
    r = client.post("/api/download", headers={"X-API-Key": TEST_API_KEY},
                    json={"url": "https://news.example/story/1", "format": "best"})
    assert r.status_code == 202
    assert calls == ["https://news.example/story/1"]


def test_download_rejects_disallowed_domain(client, whitelist_only):
    """An attacker look-alike domain must be rejected by the endpoint."""
    r = client.post(
        "/api/download",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://evilinstagram.com/p/abc/", "format": "best"},
    )
    assert r.status_code == 400
    assert "not allowed" in r.json()["detail"].lower()


def test_download_rejects_subdomain_suffix_trick(client, whitelist_only):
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

    async def fake_download(task_id, url, fmt, hint, cookies=None):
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


def test_info_rejects_disallowed_domain(client, whitelist_only):
    r = client.post(
        "/api/info",
        headers={"X-API-Key": TEST_API_KEY},
        json={"url": "https://notyoutu.be/abc"},
    )
    assert r.status_code == 400


# ── recording error sanitisation (P2) ───────────────────────────────────

def test_recording_status_unconfigured_is_actionable_409(client):
    """With no OBS password configured, /status must return the same
    controlled 409 as /start and /stop (it used to collapse into an opaque
    502), and the message must not leak paths or hosts."""
    r = client.get("/api/record/status", headers={"X-API-Key": TEST_API_KEY})
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail == "obs_ws_password not configured (set GRABBIT_OBS_WS_PASSWORD)"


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


# ── "use my login" cookie hand-off ──────────────────────────────────────

_COOKIE = {"domain": ".member.example", "name": "sess", "value": "SECRET-VALUE-123",
           "path": "/", "secure": True, "hostOnly": False, "expirationDate": 1893456000.5}


def test_download_passes_cookies_to_service(client, monkeypatch):
    from app.routers import download as download_router

    got = {}

    async def fake_download(task_id, url, fmt, hint, cookies=None):
        got["cookies"] = cookies

    monkeypatch.setattr(download_router._ytdlp_service, "download", fake_download)
    monkeypatch.setattr(download_router, "is_download_allowed", lambda h: True)
    r = client.post("/api/download", headers={"X-API-Key": TEST_API_KEY},
                    json={"url": "https://member.example/v/1", "cookies": [_COOKIE]})
    assert r.status_code == 202
    assert [c.name for c in got["cookies"]] == ["sess"]
    assert "SECRET" not in repr(got["cookies"])  # redacted repr


def test_download_without_cookies_passes_none(client, monkeypatch):
    from app.routers import download as download_router

    got = {}

    async def fake_download(task_id, url, fmt, hint, cookies=None):
        got["cookies"] = cookies

    monkeypatch.setattr(download_router._ytdlp_service, "download", fake_download)
    r = client.post("/api/download", headers={"X-API-Key": TEST_API_KEY},
                    json={"url": "https://www.youtube.com/watch?v=x"})
    assert r.status_code == 202 and got["cookies"] is None


@pytest.mark.parametrize("field", ["value", "name", "domain", "path"])
def test_cookie_line_injection_rejected_without_echo(client, field):
    bad = dict(_COOKIE, **{field: "x\tinjected\nevil.example\tTRUE"})
    if field == "value":
        bad["value"] = "SECRET-VALUE-123\nx"
    r = client.post("/api/download", headers={"X-API-Key": TEST_API_KEY},
                    json={"url": "https://www.youtube.com/watch?v=x", "cookies": [bad]})
    assert r.status_code == 422
    assert "SECRET" not in r.text and "injected" not in r.text
