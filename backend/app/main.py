import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.routers import download, files, recording
from app.services.obs_service import ObsService
from app.services.task_manager import TaskManager
from app.services.ytdlp_service import YtDlpService

task_manager = TaskManager(ttl_minutes=settings.file_ttl_minutes)
ytdlp_service = YtDlpService(settings.download_dir, task_manager)
obs_service = ObsService()


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Initialize router singletons
    download.init(task_manager, ytdlp_service)
    recording.init(obs_service)

    # Start periodic cleanup
    cleanup_task = asyncio.create_task(periodic_cleanup())
    yield
    cleanup_task.cancel()


async def periodic_cleanup():
    while True:
        await asyncio.sleep(300)  # every 5 minutes
        await task_manager.cleanup_expired()


app = FastAPI(title="Grabbit API", version="0.1.0", lifespan=lifespan)

# CORS is restricted to the page origins the extension content scripts run on
# (plus any chrome-extension://<id> origins added via GRABBIT_CORS_ORIGINS).
# A wildcard "*" is never used — the API authenticates with a static key, so an
# open CORS policy would let any website drive downloads on the user's machine.
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_cors_origins,
    allow_methods=["GET", "POST"],
    allow_headers=["X-API-Key", "Content-Type"],
)

app.include_router(download.router)
app.include_router(files.router)
app.include_router(recording.router)


@app.get("/health")
async def health():
    return {"status": "ok"}
