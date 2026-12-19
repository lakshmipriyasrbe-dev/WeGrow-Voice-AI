from fastapi import APIRouter, Request, status
from fastapi.responses import JSONResponse

from app.config.settings import Settings
from app.schemas.common import HealthResponse, ReadinessResponse

router = APIRouter(tags=["System Health"])


@router.get("/health", response_model=HealthResponse)
async def get_health(request: Request) -> HealthResponse:
    settings: Settings = request.app.state.settings
    return HealthResponse(
        status="ok",
        service=settings.service_name,
        version=settings.service_version,
        environment=settings.app_env,
        mode="simulated",
        featureFlags=settings.feature_flags_summary(),
    )


@router.get("/ready", response_model=ReadinessResponse)
async def get_readiness(request: Request) -> JSONResponse:
    settings: Settings = request.app.state.settings
    adapter = request.app.state.telephony_adapter
    adapter_status = await adapter.check_health()

    safety_locks_valid = (
        settings.telephony_provider == "simulated"
        and settings.live_calling_enabled is False
        and settings.recording_enabled is False
        and settings.stt_enabled is False
        and settings.tts_enabled is False
        and settings.llm_enabled is False
        and settings.openai_enabled is False
        and settings.sarvam_enabled is False
        and settings.direct_db_access_enabled is False
    )

    ready = bool(adapter_status.get("healthy")) and safety_locks_valid
    body = ReadinessResponse(
        ready=ready,
        service=settings.service_name,
        adapter=adapter_status,
        simulation=settings.simulation_config_summary(),
        featureFlags=settings.feature_flags_summary(),
        securityBoundary=(
            "Node.js remains exclusive system of record; simulation endpoints are disabled "
            "by default and restricted strictly to local-development loopback requests; "
            "Step 4 HMAC-SHA256 internal service bridge not yet mounted."
        ),
    )

    return JSONResponse(
        status_code=status.HTTP_200_OK if ready else status.HTTP_503_SERVICE_UNAVAILABLE,
        content=body.model_dump(),
    )

