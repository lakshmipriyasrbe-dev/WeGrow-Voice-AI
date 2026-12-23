from abc import ABC, abstractmethod
from datetime import datetime
from typing import Any, Mapping

from app.schemas.telephony import (
    NormalizedTelephonyEvent,
    OutboundDialCommand,
    OutboundDialResult,
    ProviderCallStatusResponse,
    TelephonyEvent,
)


class BaseTelephonyAdapter(ABC):
    """Provider-agnostic interface isolating call control from vendor SDKs."""

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Stable adapter identifier (e.g., 'simulated_local_adapter', 'exotel', 'plivo')."""

    @property
    @abstractmethod
    def mode(self) -> str:
        """Execution mode identifier (strictly 'simulated' while live flags remain False)."""

    @property
    @abstractmethod
    def engine_process_instance_id(self) -> str:
        """Unique identifier for this running engine/adapter process instance."""

    @property
    @abstractmethod
    def engine_started_at(self) -> datetime:
        """UTC startup timestamp for restart vs unknown-call diagnostics."""

    @abstractmethod
    async def check_health(self) -> dict[str, Any]:
        """Verify adapter readiness without making external network calls."""

    @abstractmethod
    async def outbound_dial(self, command: OutboundDialCommand) -> OutboundDialResult:
        """Initiate an outbound call through the configured telephony adapter."""

    @abstractmethod
    async def terminate_call(
        self,
        provider_call_id: str,
        *,
        reason: str = "completed",
    ) -> TelephonyEvent:
        """Terminate or complete an active call leg."""

    @abstractmethod
    async def fetch_call_status(self, provider_call_id: str) -> ProviderCallStatusResponse:
        """Query current provider call status using providerCallId."""

    @abstractmethod
    async def fetch_call_status_by_session(
        self, call_session_id: str
    ) -> ProviderCallStatusResponse:
        """Query current provider call status using Node callSessionId."""

    @abstractmethod
    async def verify_and_parse_webhook(
        self,
        *,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes,
        is_loopback: bool = False,
    ) -> NormalizedTelephonyEvent:
        """Verify raw webhook authenticity/replay protection and normalize payload."""
