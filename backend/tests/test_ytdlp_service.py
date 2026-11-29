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



def test_cookie_file_is_private_scoped_and_deleted(monkeypatch, tmp_path):
    """Login cookies: 0600 Netscape file, domain-scoped, removed afterwards."""
    import asyncio
    import os
    import stat

    from app.models.schemas import CookieItem
    from app.services.task_manager import TaskManager
    from app.services.ytdlp_service import YtDlpService

    svc = YtDlpService(tmp_path, TaskManager())
    seen = {}

    def fake_do_download(opts, url):
        p = opts["cookiefile"]
        seen["path"] = p
        seen["mode"] = stat.S_IMODE(os.stat(p).st_mode)
        seen["lines"] = open(p, encoding="utf-8").read().splitlines()
        raise RuntimeError("boom")  # cleanup must happen on failure too

    monkeypatch.setattr(svc, "_do_download", fake_do_download)
    task = svc.task_manager.create_task("https://member.example/v", "best")
    cookies = [
        CookieItem(domain="member.example", name="a", value="1", hostOnly=True, secure=True,
                   expirationDate=1893456000.9),
        CookieItem(domain=".member.example", name="b", value="2"),
        CookieItem(domain="cdn.member.example", name="c", value="3", hostOnly=False),
    ]
    asyncio.run(svc.download(task.id, "https://member.example/v", "best", None, cookies=cookies))

    assert seen["mode"] == 0o600
    assert seen["lines"][0] == "# Netscape HTTP Cookie File"
    assert seen["lines"][1:] == [
        "member.example\tFALSE\t/\tTRUE\t1893456000\ta\t1",
        ".member.example\tTRUE\t/\tFALSE\t0\tb\t2",
        ".cdn.member.example\tTRUE\t/\tFALSE\t0\tc\t3",
    ]
    assert not os.path.exists(seen["path"])
    assert svc.task_manager.get_task(task.id).status == "failed"


def test_cookie_file_overrides_global_cookiefile_only_when_given(monkeypatch, tmp_path):
    import asyncio

    from app.services.task_manager import TaskManager
    from app.services.ytdlp_service import YtDlpService

    svc = YtDlpService(tmp_path, TaskManager())
    seen = {}
    monkeypatch.setattr(svc, "_do_download", lambda opts, url: seen.update(opts) or None)
    task = svc.task_manager.create_task("https://x.example/v", "best")
    asyncio.run(svc.download(task.id, "https://x.example/v", "best", None))
    assert "grabbit-cookies-" not in str(seen.get("cookiefile", ""))
