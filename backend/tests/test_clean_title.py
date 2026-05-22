"""Tests for YtDlpService.clean_title — the title normalisation logic.

This is pure, self-contained core logic with no current test coverage. It
drives the filename a downloaded file ends up with, so its edge cases matter.
"""

from app.services.ytdlp_service import YtDlpService


clean = YtDlpService.clean_title


def test_plain_title_passes_through():
    assert clean("Hello World") == "Hello World"


def test_whitespace_is_trimmed():
    assert clean("  spaced  ") == "spaced"


def test_pipe_keeps_only_text_after_last_pipe():
    assert clean("A | B | C") == "C"


def test_pipe_with_course_name_real_world_case():
    raw = "「系列名」（會員限定）日期 | 《課程名》描述 - 現場錄影"
    assert clean(raw) == "《課程名》描述"


def test_known_suffix_recording_stripped():
    assert clean("My Video - 錄影") == "My Video"


def test_known_suffix_livestream_stripped():
    assert clean("Some Title - 直播") == "Some Title"


def test_truncated_suffix_with_garbage_tail_stripped():
    # A truncated/corrupted suffix tail is still detected and removed.
    assert clean("課程內容…現場錄影殘字") == "課程內容…"


def test_generic_title_gets_uploader_prepended():
    assert clean("影片", "ChannelName") == "ChannelName - 影片"


def test_generic_title_without_uploader_unchanged():
    # No uploader to fall back on -> generic title is left as-is.
    assert clean("影片", "") == "影片"


def test_generic_english_title_with_uploader():
    assert clean("Reel", "cooluser") == "cooluser - Reel"


def test_generic_match_is_case_insensitive():
    # GENERIC_TITLES contains lowercase "video"; an uppercase variant still matches.
    assert clean("VIDEO", "chan") == "chan - VIDEO"
