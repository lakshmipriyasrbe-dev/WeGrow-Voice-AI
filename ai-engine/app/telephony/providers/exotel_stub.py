from datetime import datetime, timezone
from typing import Any, Mapping

from app.schemas.telephony import (
    NormalizedTelephonyEvent,
    OutboundDialCommand,
    OutboundDialResult,
    ProviderCallStatusResponse,
    TelephonyEvent,
)
from app.telephony.base import BaseTelephonyAdapter
from app.utils.exceptions import AiEngineError


class DisabledLiveProviderStub(BaseTelephonyAdapter):
    """
    Shared fail-closed base for disabled external carrier stubs.
    Guarantees zero external SDK imports, zero network sockets, and 503 LIVE_CALLING_DISABLED
    on every operational method until explicit live telephony approval.
    """

    def __init__(
        self,
        *,
        provider: str,
        engine_process_instance_id: str = "",
        engine_started_at: datetime | None = None,
    ) -> None:
        self._provider = provider
        self._engine_process_instance_id = engine_process_instance_id or f"stub_{provider}"
        self._engine_started_at = engine_started_at or datetime.now(timezone.utc)

    @property
    def provider_name(self) -> str:
        return self._provider

    @property
    def mode(self) -> str:
        return "disabled_stub"

    @property
    def engine_process_instance_id(self) -> str:
        return self._engine_process_instance_id

    @property
    def engine_started_at(self) -> datetime:
        return self._engine_started_at

    def _raise_disabled(self, action: str) -> None:
        raise AiEngineError(
            f"Telephony provider '{self._provider}' is disabled for '{action}' while LIVE_CALLING_ENABLED is false.",
            status_code=503,
            code="LIVE_CALLING_DISABLED",
            details={"provider": self._provider, "action": action},
        )

    async def check_health(self) -> dict[str, Any]:
        return {
            "provider": self._provider,
            "mode": self.mode,
            "healthy": False,
            "liveCallingEnabled": False,
            "networkCallsEnabled": False,
            "reasonCode": "LIVE_CALLING_DISABLED",
        }

    async def outbound_dial(self, command: OutboundDialCommand) -> OutboundDialResult:
        self._raise_disabled("outbound_dial")

    async def terminate_call(
        self, provider_call_id: str, *, reason: str = "completed"
    ) -> TelephonyEvent:
        self._raise_disabled("terminate_call")

    async def fetch_call_status(self, provider_call_id: str) -> ProviderCallStatusResponse:
        self._raise_disabled("fetch_call_status")

    async def fetch_call_status_by_session(
        self, call_session_id: str
    ) -> ProviderCallStatusResponse:
        self._raise_disabled("fetch_call_status_by_session")

    async def verify_and_parse_webhook(
        self,
        *,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes,
        is_loopback: bool = False,
    ) -> NormalizedTelephonyEvent:
        self._raise_disabled("verify_and_parse_webhook")


class ExotelAdapterStub(DisabledLiveProviderStub):
    """Fail-closed placeholder adapter for future Exotel telephony integration."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(provider="exotel", **kwargs)
