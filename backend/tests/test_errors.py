"""Tests for app.errors — generic error helpers.

Covers the P2 fix: OBS / yt-dlp endpoints must not echo raw exception text
(which can disclose internal hosts, ports, paths) back to the caller.
"""

import logging

from fastapi import HTTPException

from app.errors import http_error, safe_502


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
