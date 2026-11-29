"""Tests for app.config — API-key validation and the domain whitelist.

Covers two P1 security fixes:
  * The backend must refuse to start with a missing / placeholder API key.
  * The domain whitelist must use exact / subdomain matching, not a bare
    ``str.endswith`` (which let attacker-registered look-alike domains through
    and enabled SSRF via yt-dlp).
"""

import pytest
from pydantic import ValidationError

from app.config import Settings, is_allowed_domain
from tests.conftest import TEST_API_KEY


# ── API key validation (P1) ─────────────────────────────────────────────

def test_missing_api_key_rejected(monkeypatch):
    """No GRABBIT_API_KEY -> Settings() must fail (required field)."""
    monkeypatch.delenv("GRABBIT_API_KEY", raising=False)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


@pytest.mark.parametrize(
    "bad_key",
    ["change-me-in-production", "changeme", "secret", "test", "CHANGE-ME-IN-PRODUCTION", ""],
)
def test_insecure_placeholder_api_keys_rejected(bad_key):
    """Known placeholder keys are rejected case-insensitively."""
    with pytest.raises(ValidationError):
        Settings(api_key=bad_key, _env_file=None)


def test_short_api_key_rejected():
    """A key shorter than the minimum length is rejected."""
    with pytest.raises(ValidationError):
        Settings(api_key="abc123", _env_file=None)


def test_valid_api_key_accepted():
    """A long, non-placeholder key passes validation."""
    s = Settings(api_key="a-strong-unique-secret-key", _env_file=None)
    assert s.api_key == "a-strong-unique-secret-key"


def test_padded_api_key_is_stripped():
    """A key with accidental whitespace (e.g. from a key file) is stored
    stripped — browsers strip header whitespace, so a padded server-side key
    would 401 every request."""
    s = Settings(api_key="  a-strong-unique-secret-key  ", _env_file=None)
    assert s.api_key == "a-strong-unique-secret-key"


def test_whitespace_padded_short_key_rejected():
    """Length is checked AFTER stripping — 16 chars of mostly whitespace must
    not pass."""
    with pytest.raises(ValidationError):
        Settings(api_key="      abc123      ", _env_file=None)


# ── max_concurrent_downloads must be positive ───────────────────────────

@pytest.mark.parametrize("bad_value", [0, -1])
def test_nonpositive_max_concurrent_downloads_rejected(bad_value):
    """0 would deadlock the download semaphore silently (every task stuck in
    'queued' forever); negatives crash Semaphore() at startup."""
    with pytest.raises(ValidationError):
        Settings(api_key=TEST_API_KEY, max_concurrent_downloads=bad_value,
                 _env_file=None)


# ── list env vars accept CSV (and JSON) ─────────────────────────────────

def test_cors_origins_env_accepts_comma_separated(monkeypatch):
    """The documented comma-separated form must work — pydantic-settings'
    default JSON-only parsing crashed the backend at import."""
    monkeypatch.setenv(
        "GRABBIT_CORS_ORIGINS",
        "chrome-extension://abcdefgh, https://www.youtube.com",
    )
    s = Settings(api_key=TEST_API_KEY, _env_file=None)
    assert s.cors_origins == [
        "chrome-extension://abcdefgh",
        "https://www.youtube.com",
    ]


def test_cors_origins_env_accepts_json_array(monkeypatch):
    """The JSON-array form (pydantic-settings native) keeps working."""
    monkeypatch.setenv(
        "GRABBIT_CORS_ORIGINS", '["chrome-extension://abcdefgh"]'
    )
    s = Settings(api_key=TEST_API_KEY, _env_file=None)
    assert s.cors_origins == ["chrome-extension://abcdefgh"]


def test_allowed_domains_env_accepts_comma_separated(monkeypatch):
    monkeypatch.setenv("GRABBIT_ALLOWED_DOMAINS", "example.com,www.example.com")
    s = Settings(api_key=TEST_API_KEY, _env_file=None)
    assert s.allowed_domains == ["example.com", "www.example.com"]


# ── Domain whitelist / SSRF (P1) ────────────────────────────────────────

@pytest.mark.parametrize(
    "host",
    [
        "instagram.com",
        "www.instagram.com",
        "youtube.com",
        "www.youtube.com",
        "youtu.be",
        "facebook.com",
        "m.facebook.com",
        "web.facebook.com",
        # proper subdomains of an allowed domain
        "scontent.instagram.com",
        "rr1---sn-abc.youtube.com",
    ],
)
def test_allowed_domains_pass(host):
    assert is_allowed_domain(host) is True


@pytest.mark.parametrize(
    "host",
    [
        # attacker-registered look-alikes that the old endswith() let through
        "evilinstagram.com",
        "xyoutube.com",
        "notyoutu.be",
        "malicious-youtube.com",
        "instagram.com.attacker.net",  # allowed name only as a left-label
        "youtube.com.evil.io",
        # unrelated hosts
        "example.com",
        "169.254.169.254",
        "localhost",
        "",
    ],
)
def test_disallowed_domains_blocked(host):
    """These must NOT pass — a bare endswith() check would wrongly allow the
    look-alike domains, which is the SSRF bypass this fix closes."""
    assert is_allowed_domain(host) is False


def test_domain_match_is_case_insensitive():
    assert is_allowed_domain("WWW.YouTube.COM") is True


def test_trailing_dot_host_handled():
    """A fully-qualified hostname with a trailing dot still matches."""
    assert is_allowed_domain("www.youtube.com.") is True


# ── CORS origins (P2) ───────────────────────────────────────────────────

def test_cors_origins_strip_wildcard():
    """A wildcard entry must never reach the CORS middleware."""
    s = Settings(api_key=TEST_API_KEY, cors_origins=["*", "https://www.youtube.com", ""],
                 _env_file=None)
    assert s.allowed_cors_origins == ["https://www.youtube.com"]


def test_cors_origins_default_has_no_wildcard():
    s = Settings(api_key=TEST_API_KEY, _env_file=None)
    assert "*" not in s.allowed_cors_origins
    assert s.allowed_cors_origins  # non-empty
