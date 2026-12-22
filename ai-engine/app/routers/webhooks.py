from fastapi import APIRouter, Request, status

from app.routers.simulation import _is_loopback_peer
from app.telephony.registry import TelephonyAdapterRegistry
from app.telephony.simulated_provider import SimulatedTelephonyProvider
from app.utils.exceptions import AiEngineError
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.webhooks")

router = APIRouter(
    prefix="/webhooks/telephony",
    tags=["Telephony Webhooks (Simulation-First Foundation)"],
)


@router.post(
    "/{provider}/events",
    status_code=status.HTTP_200_OK,
    summary="Receive raw-body authenticated telephony provider webhook event",
)
async def receive_telephony_webhook_event(provider: str, request: Request) -> dict[str, object]:
    """
    Two-hop webhook ingestion boundary:
    - Real external providers (`exotel`, `plivo`) fail closed with 503 LIVE_CALLING_DISABLED.
    - `simulated` requires local-dev/test loopback + raw-body HMAC verification with current/previous
      TELEPHONY_WEBHOOK_SECRET rotation and atomic (scope='telephony_webhook', nonce) replay check.
    """
    registry: TelephonyAdapterRegistry = request.app.state.telephony_registry
    adapter = registry.get_adapter(provider)
    raw_body = await request.body()
    canonical_path = request.url.path + (f"?{request.url.query}" if request.url.query else "")

    normalized = await adapter.verify_and_parse_webhook(
        method=request.method,
        path=canonical_path,
        headers=request.headers,
        raw_body=raw_body,
        is_loopback=_is_loopback_peer(request),
    )

    updated_state = normalized.telephonyState
    if isinstance(adapter, SimulatedTelephonyProvider):
        try:
            record = await adapter.apply_normalized_webhook_event(normalized)
            updated_state = record.lifecycleState
        except AiEngineError as exc:
            if exc.code != "SIMULATED_CALL_NOT_FOUND":
                raise

    logger.info(
        "Verified and normalized telephony webhook event",
        extra={
            "correlation_id": normalized.correlationId or None,
            "details": {
                "providerName": normalized.providerName,
                "providerEventId": normalized.providerEventId,
                "callSessionId": normalized.callSessionId,
                "telephonyState": normalized.telephonyState,
                "sequenceNumber": normalized.sequenceNumber,
            },
        },
    )

    return {
        "accepted": True,
        "provider": normalized.providerName,
        "currentState": updated_state,
        "normalizedEvent": normalized.model_dump(mode="json"),
    }
