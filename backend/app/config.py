import json
from pathlib import Path
from typing import Annotated

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, NoDecode

_GRABBIT_HOME = Path.home() / "Downloads" / "grabbit"

# Rejected at startup — these were shipped as placeholders and are public knowledge.
_INSECURE_API_KEYS = {"", "change-me-in-production", "changeme", "test", "secret"}
_MIN_API_KEY_LEN = 16


class Settings(BaseSettings):
    # Required — no default. The backend refuses to start without an explicitly
    # configured GRABBIT_API_KEY (see validator below).
    api_key: str
    download_dir: Path = _GRABBIT_HOME / "audio"
    file_ttl_minutes: int = 30
    # gt=0: 0 would make the download semaphore deadlock silently (every task
    # stuck in 'queued' forever); negative crashes Semaphore() at startup.
    max_concurrent_downloads: int = Field(default=3, gt=0)
    # NoDecode: pydantic-settings would otherwise JSON-parse list[str] env
    # vars, crashing at import on the natural comma-separated form. The
    # _split_list validator below accepts both CSV and a JSON array.
    allowed_domains: Annotated[list[str], NoDecode] = [
        "instagram.com", "www.instagram.com",
        "youtube.com", "www.youtube.com", "youtu.be",
        "facebook.com", "www.facebook.com", "m.facebook.com",
        "web.facebook.com",
    ]
    cookies_file: str = ""

    obs_ws_host: str = "localhost"
    obs_ws_port: int = 4455
    obs_ws_password: str = ""

    # CORS note: all backend fetches come from the extension's service worker /
    # options page, whose origin is chrome-extension://<id>. Localhost setups
    # work without CORS because the manifest's host_permissions exempt
    # extension-context fetches; for any NON-localhost API URL you must set
    # GRABBIT_CORS_ORIGINS (comma-separated, e.g.
    # "chrome-extension://abcdefgh...") so the middleware allows that origin.
    # An empty/"*" entry is intentionally NOT honoured — see allowed_cors_origins.
    cors_origins: Annotated[list[str], NoDecode] = [
        "https://www.instagram.com",
        "https://www.youtube.com",
        "https://www.facebook.com",
        "https://m.facebook.com",
        "https://web.facebook.com",
    ]

    model_config = {"env_prefix": "GRABBIT_", "env_file": ".env"}

    @property
    def allowed_cors_origins(self) -> list[str]:
        """CORS origins with any wildcard / empty entries stripped.

        ``allow_origins=["*"]`` lets any site on the internet call the API;
        because the API uses a static key, that is unsafe. This property
        guarantees the wildcard never reaches the CORS middleware.
        """
        return [o for o in self.cors_origins if o and o != "*"]

    @field_validator("allowed_domains", "cors_origins", mode="before")
    @classmethod
    def _split_list(cls, v):
        """Parse list env vars from either CSV or a JSON array.

        ``GRABBIT_CORS_ORIGINS=chrome-extension://abc,https://x.com`` and
        ``GRABBIT_CORS_ORIGINS=["chrome-extension://abc"]`` both work.
        """
        if isinstance(v, str):
            s = v.strip()
            if s.startswith("["):
                return json.loads(s)
            return [item.strip() for item in s.split(",") if item.strip()]
        return v

    @field_validator("api_key")
    @classmethod
    def _reject_insecure_api_key(cls, v: str) -> str:
        # Strip first: a padded key (trailing whitespace from a key file)
        # would otherwise be stored verbatim and never match the header the
        # browser sends (fetch strips header whitespace) -> blanket 401s.
        v = v.strip()
        if v.lower() in _INSECURE_API_KEYS:
            raise ValueError(
                "GRABBIT_API_KEY is unset or a known-insecure placeholder. "
                "Set GRABBIT_API_KEY to a unique secret before starting the backend."
            )
        if len(v) < _MIN_API_KEY_LEN:
            raise ValueError(
                f"GRABBIT_API_KEY must be at least {_MIN_API_KEY_LEN} characters."
            )
        return v


settings = Settings()


def is_allowed_domain(hostname: str) -> bool:
    """Return True only if ``hostname`` exactly matches an allowed domain or is
    a proper subdomain of one.

    Uses exact / dotted-suffix matching — NOT a bare ``str.endswith`` — so that
    an attacker-registered look-alike such as ``evilinstagram.com`` or
    ``notyoutu.be`` does not pass the whitelist (which would otherwise enable
    SSRF via yt-dlp).
    """
    if not hostname:
        return False
    host = hostname.lower().rstrip(".")
    for d in settings.allowed_domains:
        dom = d.lower().rstrip(".")
        if host == dom or host.endswith("." + dom):
            return True
    return False
