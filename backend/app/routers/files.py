from pathlib import Path

from fastapi import APIRouter, Depends
from fastapi import Response
from fastapi.responses import FileResponse

from app.auth import verify_api_key
from app.config import settings
from app.errors import http_error

router = APIRouter(prefix="/files", tags=["files"])


def _resolve_file(file_id: str) -> Path:
    """Map a /files/{file_id} to a real file inside download_dir, or 404."""
    # Sanitize to prevent path traversal — keep only the final path component.
    safe_name = Path(file_id).name
    if not safe_name or safe_name in (".", ".."):
        raise http_error(404, "File not found")

    file_path = (settings.download_dir / safe_name).resolve()

    # Defence in depth: ensure the resolved path stays inside download_dir.
    download_root = settings.download_dir.resolve()
    if download_root not in file_path.parents:
        raise http_error(404, "File not found")

    if not file_path.exists() or not file_path.is_file():
        raise http_error(404, "File not found")
    return file_path


# HEAD too: the extension preflights with HEAD before handing the URL to
# chrome.downloads (service-worker.js downloadBackendFile). GET-only made that
# preflight 405 and failed every backend download.
@router.api_route("/{file_id}", methods=["GET", "HEAD"])
async def serve_file(
    file_id: str,
    _: str = Depends(verify_api_key),
):
    # API key is accepted ONLY via the X-API-Key header (see verify_api_key).
    # A query-string key would leak into access logs, browser history, and the
    # Referer header.
    file_path = _resolve_file(file_id)
    return FileResponse(
        path=str(file_path),
        filename=file_path.name,
        media_type="application/octet-stream",
    )


@router.delete("/{file_id}", status_code=204)
async def delete_file(
    file_id: str,
    _: str = Depends(verify_api_key),
):
    """Remove the staging copy once the extension has saved its own copy.

    Called by the extension only after chrome.downloads reports the download
    'complete' — so the user always keeps exactly one copy.
    """
    file_path = _resolve_file(file_id)
    try:
        file_path.unlink(missing_ok=True)
    except PermissionError:
        # macOS TCC: files another app created in ~/Downloads (e.g. OBS
        # recordings) may not be deletable by the launchd backend. Keep it.
        raise http_error(409, "Staging file could not be deleted (permission)")
    return Response(status_code=204)
