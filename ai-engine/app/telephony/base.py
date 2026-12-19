from abc import ABC, abstractmethod
from typing import Any

from app.schemas.common import CallLanguage
from app.schemas.telephony import SimulatedFailureMode, TelephonyCallRecord, TelephonyEvent


class BaseTelephonyAdapter(ABC):
    """Provider-agnostic interface isolating call control from vendor SDKs."""

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Human-readable adapter identifier (e.g., 'simulated_local_adapter')."""

    @property
    @abstractmethod
    def mode(self) -> str:
        """Execution mode identifier (strictly 'simulated' in Step 3)."""

    @abstractmethod
    async def check_health(self) -> dict[str, Any]:
        """Verify adapter readiness without making external network calls."""

    @abstractmethod
    async def initiate_call(
        self,
        *,
        call_session_id: str,
        attempt_number: int,
        language: CallLanguage,
        simulation_failure: SimulatedFailureMode = "none",
    ) -> TelephonyCallRecord:
        """Initiate a call lifecycle transition."""

    @abstractmethod
    async def simulate_ringing(self, provider_call_id: str) -> TelephonyEvent:
        """Emit ringing transition for a previously initiated call."""

    @abstractmethod
    async def simulate_answer(self, provider_call_id: str) -> TelephonyEvent:
        """Emit answered transition when a simulated call connects."""

    @abstractmethod
    async def simulate_failure(
        self,
        provider_call_id: str,
        *,
        failure_mode: SimulatedFailureMode,
        reason: str = "",
    ) -> TelephonyEvent:
        """Transition a call into a deterministic failure outcome."""

    @abstractmethod
    async def terminate_call(
        self,
        provider_call_id: str,
        *,
        reason: str = "completed",
    ) -> TelephonyEvent:
        """Terminate or complete an active simulated call."""

