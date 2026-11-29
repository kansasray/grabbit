"""Tests for YtDlpService option building and download-URL encoding.

Covers two regressions found in review:
  * restrictfilenames force-ASCIIfied CJK titles to '_ [id].mp4' — the
    options must preserve Unicode titles while still sanitising genuinely
    problematic characters.
  * download_url was built without percent-encoding, so a '#' in a filename
    (e.g. YouTube '#shorts' titles via a filename hint) truncated the
    extension's fetch at the URL fragment -> 404.
"""

from pathlib import Path

import yt_dlp

from app.config import settings
from app.services.task_manager import TaskManager
from app.services.ytdlp_service import YtDlpService, make_download_url


def _service() -> YtDlpService:
    return YtDlpService(settings.download_dir, TaskManager())


# ── make_download_url ────────────────────────────────────────────────────

def test_make_download_url_encodes_hash():
    url = make_download_url("Chan_#shorts_best.mp4")
    assert url == "/files/Chan_%23shorts_best.mp4"


def test_make_download_url_encodes_path_separators():
    # basename should never contain '/', but the URL builder must not trust it.
    assert "/" not in make_download_url("a/b.mp4").removeprefix("/files/")


def test_make_download_url_plain_name_roundtrips():
    assert make_download_url("recording_x.mp3") == "/files/recording_x.mp3"


# ── option building ──────────────────────────────────────────────────────

def test_download_opts_preserve_cjk_titles(tmp_path):
    """A Chinese title must survive into the output filename (the old
    restrictfilenames option collapsed it to underscores)."""
    svc = _service()
    outtmpl = str(tmp_path / "%(title)s [%(id)s].%(ext)s")
    opts = svc._download_opts("best", outtmpl, "task-1")

    assert "restrictfilenames" not in opts

    with yt_dlp.YoutubeDL(opts) as ydl:
        fname = ydl.prepare_filename(
            {"title": "測試影片標題", "id": "abc123", "ext": "mp4"}
        )
    assert Path(fname).name == "測試影片標題 [abc123].mp4"


def test_download_opts_sanitise_windows_illegal_chars(tmp_path):
    """windowsfilenames still strips genuinely problematic characters."""
    svc = _service()
    outtmpl = str(tmp_path / "%(title)s [%(id)s].%(ext)s")
    opts = svc._download_opts("best", outtmpl, "task-1")

    with yt_dlp.YoutubeDL(opts) as ydl:
        fname = ydl.prepare_filename(
            {"title": 'a<b>c:d"e|f?g*h', "id": "x", "ext": "mp4"}
        )
    for ch in '<>:"|?*':
        assert ch not in Path(fname).name


def test_download_and_info_share_base_opts():
    """extractor_args / cookiefile must come from one source of truth —
    drift between download() and extract_info() made /api/info silently
    fail signature solving while downloads worked."""
    svc = _service()
    base = svc._base_opts()
    dl = svc._download_opts("best", "x.%(ext)s", "task-1")

    assert dl["extractor_args"] == base["extractor_args"]
    assert ("cookiefile" in dl) == ("cookiefile" in base)
