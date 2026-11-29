from enum import Enum
from typing import Optional
from pydantic import BaseModel, Field, HttpUrl


class DownloadFormat(str, Enum):
    best = "best"
    best_audio = "bestaudio"
    p720 = "720p"
    p1080 = "1080p"
    p1440 = "1440p"
    p4k = "2160p"


class InfoRequest(BaseModel):
    url: HttpUrl


class InfoResponse(BaseModel):
    title: str
    duration: Optional[float] = None
    thumbnail: Optional[str] = None


# Cookie fields go into a Netscape cookie file line — tabs / newlines would
# let one value inject extra lines, so they are rejected outright.
_NO_CTRL = r"^[^\t\r\n]*$"


class CookieItem(BaseModel):
    """One browser cookie (shape of chrome.cookies.Cookie, subset)."""

    domain: str = Field(min_length=1, max_length=255, pattern=_NO_CTRL)
    name: str = Field(max_length=4096, pattern=_NO_CTRL)
    value: str = Field(max_length=8192, pattern=_NO_CTRL)
    path: str = Field(default="/", max_length=1024, pattern=_NO_CTRL)
    secure: bool = False
    hostOnly: bool = False
    expirationDate: Optional[float] = None

    def __repr__(self) -> str:  # never let a value reach logs / tracebacks
        return f"CookieItem(domain={self.domain!r}, name=<redacted>)"

    __str__ = __repr__


class DownloadRequest(BaseModel):
    url: HttpUrl
    format: DownloadFormat = DownloadFormat.best
    filename_hint: Optional[str] = None
    # "Use my login" (popup checkbox, off by default): the extension forwards
    # the cookies Chrome would send to `url`. Used for this one yt-dlp run via
    # a 0600 temp file that is deleted afterwards — never stored or logged.
    cookies: Optional[list[CookieItem]] = Field(default=None, max_length=300)


class DownloadResponse(BaseModel):
    task_id: str
    status: str = "queued"


class TaskStatus(BaseModel):
    task_id: str
    status: str  # queued, downloading, processing, completed, failed
    progress: Optional[float] = None
    filename: Optional[str] = None
    download_url: Optional[str] = None
    error: Optional[str] = None
