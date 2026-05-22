"""Helpers for returning HTTP errors without leaking internal detail.

Raw exception text (yt-dlp output, obsws errors) can disclose internal hosts,
ports, file paths, or URLs. ``http_error`` returns a generic, caller-safe
message; callers should log the underlying exception server-side themselves.
"""

import logging

from fastapi import HTTPException

logger = logging.getLogger(__name__)


def http_error(status_code: int, detail: str) -> HTTPException:
    """Build an HTTPException with a fixed, caller-safe ``detail`` string."""
    return HTTPException(status_code=status_code, detail=detail)


def safe_502(exc: Exception, context: str) -> HTTPException:
    """Log ``exc`` and return a generic 502 with no internal detail leaked."""
    logger.warning("%s failed: %s", context, exc)
    return HTTPException(status_code=502, detail=f"{context} failed")
