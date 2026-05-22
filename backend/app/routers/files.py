from pathlib import Path

from fastapi import APIRouter, Depends
from fastapi.responses import FileResponse

from app.auth import verify_api_key
from app.config import settings
from app.errors import http_error

router = APIRouter(prefix="/files", tags=["files"])


@router.get("/{file_id}")
async def serve_file(
    file_id: str,
    _: str = Depends(verify_api_key),
):
    # API key is accepted ONLY via the X-API-Key header (see verify_api_key).
    # A query-string key would leak into access logs, browser history, and the
    # Referer header.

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

    return FileResponse(
        path=str(file_path),
        filename=safe_name,
        media_type="application/octet-stream",
    )
