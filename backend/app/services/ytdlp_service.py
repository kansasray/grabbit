import asyncio
import logging
import os
import tempfile
from pathlib import Path
from typing import Optional
from urllib.parse import quote

import yt_dlp

from app.config import settings
from app.errors import safe_download_error
from app.services.task_manager import TaskManager

log = logging.getLogger(__name__)

FORMAT_MAP = {
    "best": "bv*+ba/b",
    "bestaudio": "ba/b",
    "720p": "bv*[height<=720]+ba/b[height<=720]",
    "1080p": "bv*[height<=1080]+ba/b[height<=1080]",
    "1440p": "bv*[height<=1440]+ba/b[height<=1440]",
    "2160p": "bv*[height<=2160]+ba/b[height<=2160]",
}


def make_download_url(file_id: str) -> str:
    """Build a /files URL with the filename percent-encoded.

    Filenames can contain '#' (e.g. YouTube '#shorts' titles passed through a
    filename hint) — unencoded, the extension's fetch treats everything after
    '#' as a URL fragment and requests a truncated path -> 404.
    """
    return f"/files/{quote(file_id, safe='')}"


def write_cookie_file(cookies: list) -> str:
    """Write cookies to a private Netscape cookie file; return its path.

    mkstemp creates the file 0600 in the user temp dir. Each cookie keeps its
    own domain (host-only vs. subdomain flag), so yt-dlp only sends it to the
    site it belongs to — not to CDNs or redirect targets on other domains.
    The caller deletes the file when the download ends.
    """
    fd, path = tempfile.mkstemp(prefix="grabbit-cookies-", suffix=".txt")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("# Netscape HTTP Cookie File\n")
            for c in cookies:
                domain = c.domain
                if not c.hostOnly and not domain.startswith("."):
                    domain = "." + domain
                sub = "FALSE" if c.hostOnly else "TRUE"
                expiry = str(int(c.expirationDate)) if c.expirationDate else "0"
                secure = "TRUE" if c.secure else "FALSE"
                f.write("\t".join([domain, sub, c.path or "/", secure, expiry, c.name, c.value]) + "\n")
    except BaseException:
        os.unlink(path)
        raise
    return path


class YtDlpService:
    def __init__(self, download_dir: Path, task_manager: TaskManager):
        self.download_dir = download_dir
        self.task_manager = task_manager
        # Honour the configured concurrency limit instead of a hard-coded 3.
        self._semaphore = asyncio.Semaphore(settings.max_concurrent_downloads)
        self.download_dir.mkdir(parents=True, exist_ok=True)

    def _make_progress_hook(self, task_id: str):
        def hook(d):
            if d["status"] == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                downloaded = d.get("downloaded_bytes", 0)
                if total > 0:
                    progress = (downloaded / total) * 100
                    self.task_manager.update_task(
                        task_id, status="downloading", progress=round(progress, 1)
                    )
            elif d["status"] == "finished":
                self.task_manager.update_task(
                    task_id,
                    status="processing",
                    progress=100.0,
                    filename=os.path.basename(d["filename"]),
                )

        return hook

    def _base_opts(self) -> dict:
        """yt-dlp options shared by download() and extract_info().

        One source of truth — extractor_args / cookiefile drift between the
        two call sites would make /api/info and downloads disagree on
        signature solving.
        """
        opts = {
            "quiet": True,
            "no_warnings": True,
            "extractor_args": {
                "facebook": {"js_runtimes": ["node"]},
                "youtube": {"js_runtimes": ["node"]},
            },
        }
        if settings.cookies_file and os.path.isfile(settings.cookies_file):
            opts["cookiefile"] = settings.cookies_file
        return opts

    def _download_opts(self, format_key: str, outtmpl: str, task_id: str) -> dict:
        return {
            **self._base_opts(),
            "format": FORMAT_MAP.get(format_key, FORMAT_MAP["best"]),
            "outtmpl": outtmpl,
            "progress_hooks": [self._make_progress_hook(task_id)],
            "merge_output_format": "mp4",
            # windowsfilenames (NOT restrictfilenames): strips only genuinely
            # problematic chars (<>:"|?* etc.) and caps length.
            # restrictfilenames force-ASCIIfied every CJK title to
            # underscores ('_ [id].mp4').
            # One task = one file: a YT watch URL with &list= gets just that
            # video; a generic multi-video page gets its first video.
            "noplaylist": True,
            "playlist_items": "1",
            "windowsfilenames": True,
            "trim_file_name": 150,
        }

    async def download(
        self,
        task_id: str,
        url: str,
        format_key: str,
        filename_hint: Optional[str] = None,
        cookies: Optional[list] = None,
    ):
        async with self._semaphore:
            cookie_path = None
            try:
                self.task_manager.update_task(task_id, status="downloading")

                outtmpl = str(self.download_dir / "%(title)s [%(id)s].%(ext)s")
                if filename_hint:
                    base = Path(filename_hint).stem
                    outtmpl = str(self.download_dir / f"{base}.%(ext)s")

                opts = self._download_opts(format_key, outtmpl, task_id)
                if cookies:
                    # Per-request login cookies replace the global cookies file.
                    cookie_path = write_cookie_file(cookies)
                    opts["cookiefile"] = cookie_path

                loop = asyncio.get_event_loop()
                result = await asyncio.wait_for(
                    loop.run_in_executor(None, self._do_download, opts, url),
                    timeout=600,  # 10 minute timeout
                )

                if result:
                    file_id = os.path.basename(result)
                    self.task_manager.update_task(
                        task_id,
                        status="completed",
                        file_path=result,
                        filename=file_id,
                        download_url=make_download_url(file_id),
                    )
                else:
                    self.task_manager.update_task(
                        task_id, status="failed", error="No output file produced"
                    )

            except asyncio.TimeoutError:
                self.task_manager.update_task(
                    task_id, status="failed", error="Download timed out (10 min)"
                )
            except Exception as e:
                # Log full detail server-side; expose only a fixed, caller-safe
                # message via the task status (raw yt-dlp errors can contain
                # URLs / paths). safe_download_error maps known error classes
                # to actionable fixed strings — e.g. expired cookies, the #1
                # recurring failure, must be distinguishable from fatal errors.
                log.warning("download failed for task %s: %s", task_id, e)
                self.task_manager.update_task(
                    task_id, status="failed", error=safe_download_error(e)
                )
            finally:
                if cookie_path:
                    try:
                        os.unlink(cookie_path)
                    except FileNotFoundError:
                        pass

    def _do_download(self, opts: dict, url: str) -> Optional[str]:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            if info and info.get("entries") is not None:
                # Generic pages with several videos come back as a playlist;
                # opts limit it to the first item (one task = one file).
                info = next((e for e in info["entries"] if e), None)
            if info:
                downloads = info.get("requested_downloads") or []
                if downloads and downloads[0].get("filepath"):
                    return downloads[0]["filepath"]
                return ydl.prepare_filename(info)
        return None

    async def extract_info(self, url: str) -> Optional[dict]:
        opts = self._base_opts()
        loop = asyncio.get_event_loop()
        return await asyncio.wait_for(
            loop.run_in_executor(None, self._do_extract_info, opts, url),
            timeout=30,
        )

    GENERIC_TITLES = {"影片", "video", "reel", "reels", "watch", "短片", "视频"}

    # Suffixes to strip from titles (order matters — longest first)
    TITLE_STRIP_SUFFIXES = [
        " - 現場錄影",
        "- 現場錄影",
        " - 錄影",
        " - 直播",
    ]

    @classmethod
    def clean_title(cls, raw_title: str, uploader: str = "") -> str:
        title = raw_title.strip()

        # If title contains "|", take the part after the last "|"
        # e.g. "「系列名」（會員限定）日期 | 《課程名》描述 - 現場錄影"
        #   → "《課程名》描述 - 現場錄影"
        if "|" in title:
            title = title.rsplit("|", 1)[-1].strip()

        # Strip known suffixes
        for suffix in cls.TITLE_STRIP_SUFFIXES:
            if title.endswith(suffix):
                title = title[: -len(suffix)].strip()
                break
            # Also handle truncated suffixes (e.g. "...現場錄影�...")
            idx = title.rfind(suffix.lstrip(" -"))
            if idx > 0:
                title = title[:idx].strip().rstrip("-").strip()
                break

        # If still generic after cleaning, prepend uploader
        if title.lower() in cls.GENERIC_TITLES and uploader:
            title = f"{uploader} - {title}"

        return title

    def _do_extract_info(self, opts: dict, url: str) -> Optional[dict]:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if info:
                raw_title = info.get("title") or "video"
                uploader = (info.get("uploader") or "").strip()
                title = self.clean_title(raw_title, uploader)

                return {
                    "title": title,
                    "duration": info.get("duration"),
                    "thumbnail": info.get("thumbnail"),
                }
        return None
