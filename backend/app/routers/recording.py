from fastapi import APIRouter, Depends, HTTPException

from app.auth import verify_api_key
from app.errors import safe_502
from app.services.obs_service import ObsService, ObsServiceError

router = APIRouter(prefix="/api/record", tags=["recording"])

_obs_service: ObsService | None = None


def init(obs_service: ObsService):
    global _obs_service
    _obs_service = obs_service


# ObsServiceError is the ONLY exception whose message reaches the client —
# its messages are minted exclusively in obs_service.py and contain no
# internals. A bare RuntimeError (e.g. from obsws internals) must NOT be
# trusted: it falls through to the generic safe_502 translator.

@router.post("/start")
def start_recording(_: str = Depends(verify_api_key)):
    try:
        return _obs_service.start()
    except ObsServiceError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        raise safe_502(e, "OBS start")


@router.post("/stop")
def stop_recording(_: str = Depends(verify_api_key)):
    try:
        return _obs_service.stop()
    except ObsServiceError as e:
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        raise safe_502(e, "OBS stop")


@router.get("/status")
def get_recording_status(_: str = Depends(verify_api_key)):
    try:
        return _obs_service.status()
    except ObsServiceError as e:
        # Same controlled-message channel as /start and /stop — without this
        # branch, 'password not configured' surfaced as an opaque 502 here
        # while the identical state gave an actionable 409 on /start.
        raise HTTPException(status_code=409, detail=str(e))
    except Exception as e:
        raise safe_502(e, "OBS status")
