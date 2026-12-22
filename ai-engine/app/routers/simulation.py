import ipaddress
from fastapi import APIRouter, Depends, Request, status

from app.config.settings import PERMITTED_SIMULATION_ENVS, Settings
from app.schemas.execution import (
    InitializeSimulatedSessionRequest,
    SimulatedConversationEventRequest,
    SimulatedExecutionSessionResponse,
    TerminateSimulatedSessionRequest,
)
from app.services.call_execution_service import CallExecutionService
from app.utils.exceptions import AiEngineError
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.simulation_guard")


def _is_loopback_peer(request: Request) -> bool:
    """
    Strictly validates the direct TCP peer IP from request.client.host.
    Does NOT inspect X-Forwarded-For or other untrusted proxy headers.
    """
    client = getattr(request, "client", None)
    host = getattr(client, "host", None) if client else None
    if not host or not isinstance(host, str):
        return False

    cleaned = host.strip()
    if "%" in cleaned:
        cleaned = cleaned.split("%", 1)[0]

    try:
        ip_obj = ipaddress.ip_address(cleaned)
    except ValueError:
        return False

    if isinstance(ip_obj, ipaddress.IPv4Address):
        return ip_obj == ipaddress.IPv4Address("127.0.0.1")

    if isinstance(ip_obj, ipaddress.IPv6Address):
        if ip_obj == ipaddress.IPv6Address("::1"):
            return True
        if ip_obj.ipv4_mapped is not None:
            return ip_obj.ipv4_mapped == ipaddress.IPv4Address("127.0.0.1")

    return False


def _deny_simulation_access(request: Request, *, reason_code: str, environment: str) -> None:
    logger.warning(
        "Blocked request to local-only simulation endpoint",
        extra={
            "details": {
                "path": request.url.path,
                "environment": environment,
                "reasonCode": reason_code,
            }
        },
    )
    raise AiEngineError(
        "Simulation endpoints are restricted to explicitly enabled local-development loopback requests.",
        status_code=status.HTTP_403_FORBIDDEN,
        code="SIMULATION_ACCESS_FORBIDDEN",
    )


async def require_local_simulation_guard(request: Request) -> None:
    """
    Fail-closed guard for local-development simulation endpoints (/simulation/v1/*):
    1. Rejects missing/invalid Settings configuration.
    2. Rejects production, staging, unconfigured, or unknown environments even if enabled.
    3. Rejects requests unless SIMULATION_ENDPOINTS_ENABLED is strictly True.
    4. Rejects non-simulated telephony providers.
    5. Rejects non-loopback peer addresses (127.0.0.1 / ::1 only) and ignores X-Forwarded-For.
    """
    settings = getattr(request.app.state, "settings", None)
    if not isinstance(settings, Settings):
        _deny_simulation_access(
            request,
            reason_code="INVALID_OR_MISSING_SETTINGS",
            environment="unknown",
        )

    app_env = getattr(settings, "app_env", "unconfigured")
    if app_env not in PERMITTED_SIMULATION_ENVS:
        _deny_simulation_access(
            request,
            reason_code="ENVIRONMENT_NOT_PERMITTED",
            environment=str(app_env),
        )

    if getattr(settings, "simulation_endpoints_enabled", False) is not True:
        _deny_simulation_access(
            request,
            reason_code="SIMULATION_ENDPOINTS_DISABLED",
            environment=str(app_env),
        )

    if getattr(settings, "telephony_provider", "") != "simulated":
        _deny_simulation_access(
            request,
            reason_code="NON_SIMULATED_PROVIDER",
            environment=str(app_env),
        )

    if not _is_loopback_peer(request):
        _deny_simulation_access(
            request,
            reason_code="NON_LOOPBACK_CLIENT",
            environment=str(app_env),
        )


router = APIRouter(
    prefix="/simulation/v1",
    tags=["Local Simulation Only (Step 3)"],
    dependencies=[Depends(require_local_simulation_guard)],
)


def _get_execution_service(request: Request) -> CallExecutionService:
    return request.app.state.call_execution_service


@router.post(
    "/sessions",
    response_model=SimulatedExecutionSessionResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Initialize a local simulated call session (loopback local-dev only)",
)
async def initialize_simulated_session(
    payload: InitializeSimulatedSessionRequest,
    request: Request,
) -> SimulatedExecutionSessionResponse:
    service = _get_execution_service(request)
    return await service.initialize_session(payload, legacy_failure_state=True)


@router.post(
    "/sessions/{call_session_id}/events",
    response_model=SimulatedExecutionSessionResponse,
    summary="Process a deterministic placeholder conversation event (no LLM/STT/TTS)",
)
async def process_simulated_event(
    call_session_id: str,
    payload: SimulatedConversationEventRequest,
    request: Request,
) -> SimulatedExecutionSessionResponse:
    service = _get_execution_service(request)
    return await service.process_conversation_event(call_session_id, payload)


@router.post(
    "/sessions/{call_session_id}/terminate",
    response_model=SimulatedExecutionSessionResponse,
    summary="Terminate a simulated call session cleanly",
)
async def terminate_simulated_session(
    call_session_id: str,
    payload: TerminateSimulatedSessionRequest,
    request: Request,
) -> SimulatedExecutionSessionResponse:
    service = _get_execution_service(request)
    return await service.terminate_session(
        call_session_id, payload, legacy_failure_state=True
    )


@router.get(
    "/sessions/{call_session_id}",
    response_model=SimulatedExecutionSessionResponse,
    summary="Inspect simulated session lifecycle and placeholder events",
)
async def get_simulated_session(
    call_session_id: str,
    request: Request,
) -> SimulatedExecutionSessionResponse:
    service = _get_execution_service(request)
    return await service.get_session(call_session_id)
