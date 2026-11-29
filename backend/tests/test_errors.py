"""Tests for app.errors — generic error helpers.

Covers the P2 fix: OBS / yt-dlp endpoints must not echo raw exception text
(which can disclose internal hosts, ports, paths) back to the caller.
"""

import logging

import pytest
from fastapi import HTTPException

from app.errors import http_error, safe_502, safe_download_error


def test_http_error_builds_exception_with_fixed_detail():
    exc = http_error(404, "File not found")
    assert isinstance(exc, HTTPException)
    assert exc.status_code == 404
    assert exc.detail == "File not found"


def test_safe_502_returns_generic_detail_without_leaking_exception():
    leaky = Exception("connection to 10.0.0.5:4455 refused; password='hunter2'")
    exc = safe_502(leaky, "OBS start")

    assert exc.status_code == 502
    # The caller-facing detail must NOT contain the internal host/port/secret.
    assert "10.0.0.5" not in exc.detail
    assert "hunter2" not in exc.detail
    assert exc.detail == "OBS start failed"


def test_safe_502_logs_full_exception_server_side(caplog):
    """The underlying detail is still recorded in server logs for debugging."""
    with caplog.at_level(logging.WARNING):
        safe_502(Exception("internal-host:9999 boom"), "OBS stop")
    assert "internal-host:9999" in caplog.text
    assert "OBS stop" in caplog.text


# ── safe_download_error — fixed actionable messages, no raw text ─────────

@pytest.mark.parametrize(
    "exc_text,expected",
    [
        # Cookie expiry — the #1 recurring failure — must stay diagnosable.
        ("ERROR: [youtube] abc: Sign in to confirm you're not a bot",
         "Authentication expired — re-export browser cookies"),
        ("The provided YouTube account cookies are no longer valid",
         "Authentication expired — re-export browser cookies"),
        ("ERROR: [youtube] abc: Private video. Sign in if you've been granted access",
         "Authentication expired — re-export browser cookies"),
        ("ERROR: [youtube] abc: Video unavailable",
         "Video unavailable (private, removed, or region-locked)"),
        ("ERROR: Unsupported URL: https://example.com/x",
         "Unsupported or invalid URL"),
    ],
)
def test_safe_download_error_maps_known_classes(exc_text, expected):
    assert safe_download_error(Exception(exc_text)) == expected


def test_safe_download_error_unknown_falls_back_to_generic():
    assert safe_download_error(Exception("some new yt-dlp failure")) == "Download failed"


def test_safe_download_error_never_echoes_exception_text():
    """The returned message is a fixed string — internal paths/URLs in the
    exception must never reach the caller."""
    leaky = Exception(
        "ERROR: unable to download video data: /Users/kansasray/secret/path "
        "https://internal-host:9999/stream"
    )
    msg = safe_download_error(leaky)
    assert "/Users/" not in msg
    assert "internal-host" not in msg
