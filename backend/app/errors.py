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


# Known yt-dlp failure classes mapped to FIXED caller-safe messages. The match
# text never reaches the caller — only the fixed string on the right does — so
# this cannot reintroduce the raw-error leak. It restores diagnosability for
# recurring, actionable failures (expired cookies being the #1 case: the
# /tmp cookies file is wiped on every reboot).
_DOWNLOAD_ERROR_CLASSES: list[tuple[tuple[str, ...], str]] = [
    (
        ("sign in", "login required", "cookies", "authentication", "account"),
        "Authentication expired — re-export browser cookies",
    ),
    (
        ("private video", "video unavailable", "has been removed",
         "not available in your country", "geo restricted"),
        "Video unavailable (private, removed, or region-locked)",
    ),
    (
        ("unsupported url", "is not a valid url"),
        "Unsupported or invalid URL",
    ),
]


def safe_download_error(exc: Exception) -> str:
    """Map a yt-dlp exception to a fixed, caller-safe error message.

    Returns one of a small set of constant strings; never echoes exception
    text. Unrecognized errors collapse to the generic 'Download failed'.
    """
    text = str(exc).lower()
    for needles, message in _DOWNLOAD_ERROR_CLASSES:
        if any(n in text for n in needles):
            return message
    return "Download failed"
