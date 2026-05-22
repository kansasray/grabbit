"""Shared pytest fixtures and import-time setup.

``app.config`` instantiates ``Settings()`` at import time and the model now
requires a valid ``GRABBIT_API_KEY``. We set safe test values in the
environment *before* any ``app.*`` module is imported.
"""

import os
import sys
import tempfile
from pathlib import Path

# Test API key — long enough and not in the insecure-placeholder set.
# Not a real secret; the gitleaks pre-commit hook ignores this line.
_TEST_API_KEY = "test-api-key-0123456789abcdef"  # gitleaks:allow
os.environ.setdefault("GRABBIT_API_KEY", _TEST_API_KEY)

# Keep yt-dlp / OBS from reading any real cookie file or OBS password.
os.environ.setdefault("GRABBIT_COOKIES_FILE", "")
os.environ.setdefault("GRABBIT_OBS_WS_PASSWORD", "")

# Route downloads into a throwaway temp dir so YtDlpService.__init__'s mkdir
# and the /files endpoint never touch the real ~/Downloads/grabbit tree.
_TMP_DOWNLOADS = Path(tempfile.gettempdir()) / "grabbit_pytest_downloads"
os.environ.setdefault("GRABBIT_DOWNLOAD_DIR", str(_TMP_DOWNLOADS))

# Make the `backend/` package root importable (so `import app...` works
# regardless of where pytest is invoked from).
_BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(_BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(_BACKEND_ROOT))

import pytest  # noqa: E402

TEST_API_KEY = _TEST_API_KEY


@pytest.fixture
def test_api_key() -> str:
    return TEST_API_KEY
