from pathlib import Path
from pydantic import field_validator
from pydantic_settings import BaseSettings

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
    max_concurrent_downloads: int = 3
    allowed_domains: list[str] = [
        "instagram.com", "www.instagram.com",
        "youtube.com", "www.youtube.com", "youtu.be",
        "facebook.com", "www.facebook.com", "m.facebook.com",
        "web.facebook.com",
    ]
    cookies_file: str = ""

    obs_ws_host: str = "localhost"
    obs_ws_port: int = 4455
    obs_ws_password: str = ""

    # CORS: the extension's content scripts run on these page origins; the
    # service worker runs on chrome-extension://<id>. Set GRABBIT_CORS_ORIGINS
    # (comma-separated) to add the exact chrome-extension://<your-id> origin.
    # An empty/"*" entry is intentionally NOT honoured — see allowed_cors_origins.
    cors_origins: list[str] = [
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

    @field_validator("api_key")
    @classmethod
    def _reject_insecure_api_key(cls, v: str) -> str:
        if v.strip().lower() in _INSECURE_API_KEYS:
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
