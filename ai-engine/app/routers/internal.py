import asyncio
import json
from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from app.ai.grounded_engine import KnowledgeGroundedConversationEngine
from app.config.settings import Settings
from app.schemas.conversation import (
    InternalConversationTurnRequest,
    InternalConversationTurnResponse,
)
from app.schemas.execution import (
    InternalExecuteCallRequest,
    InternalExecutionResultResponse,
    InternalTerminateCallRequest,
)
from app.schemas.speech_bridge import InternalSpeechTurnRequest, InternalSpeechTurnResponse
from app.schemas.telephony import (
    DispatchStatusCallbackRequest,
    ProviderCallStatusResponse,
)
from app.services.call_execution_service import CallExecutionService
from app.speech.exceptions import SpeechError
from app.speech.pipeline import SpeechConversationPipelineService
from app.utils.exceptions import AiEngineError
from app.utils.internal_auth import ReplayNonceStore, verify_hmac_request_parts
from app.utils.logging import get_logger
from app.utils.privacy import sanitize_log_payload

logger = get_logger("wegrow.ai_engine.internal_auth")


async def require_internal_hmac_auth(request: Request, response: Response) -> None:
    """
    Authenticates Node.js -> FastAPI internal requests using HMAC-SHA256.
    Ignores X-Forwarded-For / proxy headers and enforces timestamp + bounded replay nonce.
    """
    settings: Settings = getattr(request.app.state, "settings", None)
    nonce_store: ReplayNonceStore = getattr(request.app.state, "replay_nonce_store", None)

    if not isinstance(settings, Settings) or nonce_store is None:
        raise AiEngineError(
            "Internal service authentication is not initialized.",
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="INTERNAL_AUTH_NOT_CONFIGURED",
        )

    correlation_id = (request.headers.get("x-correlation-id") or "").strip()[:128]
    if correlation_id:
        response.headers["X-Correlation-Id"] = correlation_id

    raw_body = await request.body()
    canonical_path = request.url.path + (f"?{request.url.query}" if request.url.query else "")

    try:
        verified = await verify_hmac_request_parts(
            method=request.method,
            path=canonical_path,
            raw_body=raw_body,
            timestamp_header=request.headers.get("x-internal-timestamp"),
            nonce_header=request.headers.get("x-internal-nonce"),
            signature_header=request.headers.get("x-internal-signature"),
            valid_secrets=settings.get_valid_internal_secrets(),
            max_skew_seconds=settings.internal_auth_max_skew_seconds,
            nonce_store=nonce_store,
        )
        request.state.internal_auth = verified
        request.state.correlation_id = correlation_id
    except AiEngineError as exc:
        logger.warning(
            "Rejected unauthenticated internal request",
            extra={
                "correlation_id": correlation_id or None,
                "details": {
                    "method": request.method,
                    "path": request.url.path,
                    "reasonCode": exc.code,
                },
            },
        )
        raise


router = APIRouter(
    prefix="/internal/v1",
    tags=["Internal Node.js Bridge (HMAC Authenticated)"],
    dependencies=[Depends(require_internal_hmac_auth)],
)


def _get_execution_service(request: Request) -> CallExecutionService:
    return request.app.state.call_execution_service


def _get_grounded_engine(request: Request) -> KnowledgeGroundedConversationEngine:
    return request.app.state.grounded_conversation_engine


def _get_speech_pipeline(request: Request) -> SpeechConversationPipelineService:
    return request.app.state.simulated_speech_pipeline


def _assert_simulated_speech_safety_locks(settings: Settings) -> None:
    if (
        settings.live_calling_enabled
        or settings.recording_enabled
        or settings.stt_enabled
        or settings.tts_enabled
        or settings.llm_enabled
        or settings.openai_enabled
        or settings.sarvam_enabled
        or settings.direct_db_access_enabled
        or settings.run_openai_manual_test
    ):
        raise AiEngineError(
            "Speech turn endpoint is locked in simulated-only mode while live/vendor flags are prohibited.",
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="SAFETY_LOCK_VIOLATION",
        )


@router.get("/health", summary="Authenticated HMAC internal health check")
async def get_internal_health(request: Request) -> dict[str, object]:
    settings: Settings = request.app.state.settings
    adapter = request.app.state.telephony_adapter
    return {
        "status": "ok",
        "service": settings.service_name,
        "mode": "simulated",
        "authenticated": True,
        "engineProcessInstanceId": adapter.engine_process_instance_id,
        "engineStartedAt": adapter.engine_started_at.isoformat(),
        "correlationId": getattr(request.state, "correlation_id", "") or None,
        "featureFlags": settings.feature_flags_summary(),
    }


@router.post(
    "/calls/execute",
    response_model=InternalExecutionResultResponse,
    status_code=status.HTTP_200_OK,
    summary="Execute a simulated call workflow dispatched by Node.js control plane",
)
async def execute_internal_call(
    payload: InternalExecuteCallRequest,
    request: Request,
    response: Response,
) -> InternalExecutionResultResponse:
    if payload.correlationId:
        response.headers["X-Correlation-Id"] = payload.correlationId
    service = _get_execution_service(request)
    return await service.execute_internal_call(payload)


@router.get(
    "/calls/by-session/{call_session_id}/status",
    response_model=ProviderCallStatusResponse,
    status_code=status.HTTP_200_OK,
    summary="Lookup simulated call status by Node callSessionId (restart & uncertain dispatch reconciliation)",
)
async def get_internal_call_status_by_session(
    call_session_id: str,
    request: Request,
) -> ProviderCallStatusResponse:
    service = _get_execution_service(request)
    return await service.fetch_call_status_by_session(call_session_id)


@router.get(
    "/calls/{provider_call_id}/status",
    response_model=ProviderCallStatusResponse,
    status_code=status.HTTP_200_OK,
    summary="Lookup simulated call status by providerCallId",
)
async def get_internal_call_status(
    provider_call_id: str,
    request: Request,
) -> ProviderCallStatusResponse:
    service = _get_execution_service(request)
    return await service.fetch_call_status(provider_call_id)


@router.post(
    "/calls/{call_session_id}/callback",
    status_code=status.HTTP_200_OK,
    summary="Deliver an authenticated normalized status callback for a call session to Node.js",
)
async def dispatch_internal_call_callback(
    call_session_id: str,
    payload: DispatchStatusCallbackRequest,
    request: Request,
    response: Response,
) -> dict[str, object]:
    if payload.correlationId:
        response.headers["X-Correlation-Id"] = payload.correlationId
    service = _get_execution_service(request)
    return await service.dispatch_status_callback(call_session_id, payload)


@router.post(
    "/calls/{call_session_id}/terminate",
    response_model=InternalExecutionResultResponse,
    status_code=status.HTTP_200_OK,
    summary="Terminate a simulated internal call session",
)
async def terminate_internal_call(
    call_session_id: str,
    payload: InternalTerminateCallRequest,
    request: Request,
    response: Response,
) -> InternalExecutionResultResponse:
    if payload.correlationId:
        response.headers["X-Correlation-Id"] = payload.correlationId
    service = _get_execution_service(request)
    return await service.terminate_internal_call(call_session_id, payload)


@router.post(
    "/calls/{call_session_id}/turns",
    response_model=InternalConversationTurnResponse,
    status_code=status.HTTP_200_OK,
    summary="Execute one simulated knowledge-grounded conversation turn via Node.js control plane",
)
async def process_internal_conversation_turn(
    call_session_id: str,
    payload: InternalConversationTurnRequest,
    request: Request,
    response: Response,
) -> InternalConversationTurnResponse:
    if payload.callSessionId != call_session_id:
        raise AiEngineError(
            "Path callSessionId does not match request body callSessionId.",
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SESSION_ID_MISMATCH",
        )
    if payload.correlationId:
        response.headers["X-Correlation-Id"] = payload.correlationId

    engine = _get_grounded_engine(request)
    turn_response = await engine.generate_grounded_turn(payload.to_turn_context())
    return InternalConversationTurnResponse.from_turn_response(
        correlation_id=payload.correlationId,
        call_session_id=call_session_id,
        llm_enabled=engine.is_llm_enabled,
        turn_response=turn_response,
    )


@router.post(
    "/calls/{call_session_id}/speech-turns",
    response_model=InternalSpeechTurnResponse,
    status_code=status.HTTP_200_OK,
    summary="Execute one simulated offline speech turn (STT -> Step 5 -> TTS) via Node.js control plane",
)
async def process_internal_speech_turn(
    call_session_id: str,
    request: Request,
    response: Response,
) -> InternalSpeechTurnResponse | JSONResponse:
    settings: Settings = request.app.state.settings
    _assert_simulated_speech_safety_locks(settings)

    raw_body = await request.body()
    if len(raw_body) > settings.speech_internal_max_json_bytes:
        raise SpeechError(
            f"Internal speech request exceeds maximum permitted JSON size of {settings.speech_internal_max_json_bytes} bytes.",
            status_code=413,
            code="SPEECH_PAYLOAD_TOO_LARGE",
            details={"maxBytes": settings.speech_internal_max_json_bytes},
        )

    try:
        parsed_json = json.loads(raw_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AiEngineError(
            "Request body must be valid UTF-8 JSON.",
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_JSON",
        ) from exc

    try:
        payload = InternalSpeechTurnRequest.model_validate(parsed_json)
    except ValidationError as exc:
        sanitized_issues = [
            {
                "loc": list(issue.get("loc", ())),
                "msg": sanitize_log_payload(issue.get("msg", "Invalid field.")),
                "type": issue.get("type", "value_error"),
            }
            for issue in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "VALIDATION_ERROR",
                    "message": "Request validation failed.",
                    "details": sanitized_issues,
                }
            },
        )

    if payload.callSessionId != call_session_id:
        raise AiEngineError(
            "Path callSessionId does not match request body callSessionId.",
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SESSION_ID_MISMATCH",
        )

    if payload.correlationId:
        response.headers["X-Correlation-Id"] = payload.correlationId

    pipeline_request, input_audio_sha256 = payload.decode_and_build_pipeline_request()
    pipeline_service = _get_speech_pipeline(request)
    engine = _get_grounded_engine(request)

    try:
        pipeline_result = await asyncio.wait_for(
            pipeline_service.process_simulated_speech_turn(pipeline_request),
            timeout=settings.speech_turn_timeout_seconds,
        )
    except asyncio.TimeoutError as exc:
        logger.warning(
            "Step 6D simulated speech turn timed out",
            extra={
                "correlation_id": payload.correlationId,
                "details": {
                    "callSessionId": call_session_id,
                    "turnId": payload.turnId,
                    "requestId": payload.requestId,
                    "timeoutSeconds": settings.speech_turn_timeout_seconds,
                },
            },
        )
        raise SpeechError(
            f"Simulated speech turn timed out after {settings.speech_turn_timeout_seconds}s.",
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            code="SPEECH_PIPELINE_TIMEOUT",
            details={
                "requestId": payload.requestId,
                "timeoutSeconds": settings.speech_turn_timeout_seconds,
            },
        ) from exc

    speech_response = InternalSpeechTurnResponse.from_pipeline_result(
        correlation_id=payload.correlationId,
        call_session_id=call_session_id,
        llm_enabled=engine.is_llm_enabled,
        input_audio_sha256=input_audio_sha256,
        result=pipeline_result,
    )

    encoded_response = speech_response.model_dump_json().encode("utf-8")
    if len(encoded_response) > settings.speech_internal_max_json_bytes:
        raise SpeechError(
            "Generated speech turn response exceeds maximum internal JSON payload limit.",
            status_code=status.HTTP_502_BAD_GATEWAY,
            code="SPEECH_RESPONSE_TOO_LARGE",
            details={"maxBytes": settings.speech_internal_max_json_bytes},
        )

    logger.info(
        "Step 6D internal simulated speech turn processed",
        extra={
            "correlation_id": payload.correlationId,
            "details": speech_response.to_safe_log_dict(),
        },
    )
    return speech_response
