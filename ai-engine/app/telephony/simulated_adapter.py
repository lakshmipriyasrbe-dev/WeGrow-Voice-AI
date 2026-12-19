import asyncio
import uuid
from datetime import datetime, timezone
from typing import Any

from app.schemas.common import CallLanguage
from app.schemas.telephony import (
    CallLifecycleState,
    SimulatedFailureMode,
    TelephonyCallRecord,
    TelephonyEvent,
)
from app.telephony.base import BaseTelephonyAdapter
from app.utils.exceptions import AiEngineError
from app.utils.privacy import redact_pii_from_text

FAILURE_EVENT_MAP: dict[str, tuple[str, str]] = {
    "busy": ("SIMULATED_LINE_BUSY", "Simulated target line was busy."),
    "no_answer": ("SIMULATED_NO_ANSWER", "Simulated call rang without answer."),
    "rejected": ("SIMULATED_CALL_REJECTED", "Simulated call was declined before answer."),
    "invalid_number": ("SIMULATED_INVALID_NUMBER", "Simulated destination route rejected invalid number."),
    "network_error": ("SIMULATED_NETWORK_ERROR", "Simulated carrier transport failure before connection."),
    "provider_timeout": ("SIMULATED_PROVIDER_TIMEOUT", "Simulated provider acknowledgement timed out."),
    "mid_call_disconnect": ("SIMULATED_MID_CALL_DISCONNECT", "Simulated mid-call disconnect triggered."),
}


class SimulatedTelephonyAdapter(BaseTelephonyAdapter):
    """
    Deterministic, zero-network telephony simulator for Module 6 Step 3.
    Never imports external telecom SDKs, never places outbound network calls,
    and never activates recording.
    """

    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._calls: dict[str, TelephonyCallRecord] = {}

    @property
    def provider_name(self) -> str:
        return "simulated_local_adapter"

    @property
    def mode(self) -> str:
        return "simulated"

    async def check_health(self) -> dict[str, Any]:
        return {
            "provider": self.provider_name,
            "mode": self.mode,
            "networkCallsEnabled": False,
            "realTelephonyEnabled": False,
            "recordingEnabled": False,
            "healthy": True,
        }

    def _build_event(
        self,
        record: TelephonyCallRecord,
        *,
        event_type: str,
        lifecycle_state: CallLifecycleState,
        failure_code: str | None = None,
        failure_reason: str | None = None,
    ) -> TelephonyEvent:
        seq = len(record.events) + 1
        return TelephonyEvent(
            eventId=f"sim_evt_{uuid.uuid4().hex[:12]}",
            sequenceNumber=seq,
            providerName=self.provider_name,
            mode="simulated",
            providerCallId=record.providerCallId,
            callSessionId=record.callSessionId,
            eventType=event_type,
            lifecycleState=lifecycle_state,
            failureCode=failure_code,
            failureReason=redact_pii_from_text(failure_reason) if failure_reason else None,
            timestamp=datetime.now(timezone.utc),
        )

    async def initiate_call(
        self,
        *,
        call_session_id: str,
        attempt_number: int,
        language: CallLanguage,
        simulation_failure: SimulatedFailureMode = "none",
    ) -> TelephonyCallRecord:
        now = datetime.now(timezone.utc)
        provider_call_id = f"sim_call_{uuid.uuid4().hex[:16]}"

        async with self._lock:
            record = TelephonyCallRecord(
                providerName=self.provider_name,
                mode="simulated",
                providerCallId=provider_call_id,
                callSessionId=call_session_id,
                attemptNumber=attempt_number,
                language=language,
                lifecycleState="initiated",
                events=[],
                startedAt=now,
            )

            init_evt = self._build_event(
                record,
                event_type="call.initiated.simulated",
                lifecycle_state="initiated",
            )
            record.events.append(init_evt)

            if simulation_failure in ("network_error", "provider_timeout", "invalid_number"):
                code, default_msg = FAILURE_EVENT_MAP[simulation_failure]
                fail_evt = self._build_event(
                    record,
                    event_type=f"call.failed.{simulation_failure}.simulated",
                    lifecycle_state="failed",
                    failure_code=code,
                    failure_reason=default_msg,
                )
                record.events.append(fail_evt)
                record.lifecycleState = "failed"
                record.failureCode = code
                record.failureReason = default_msg
                record.endedAt = datetime.now(timezone.utc)

            self._calls[provider_call_id] = record
            return record.model_copy(deep=True)

    async def simulate_ringing(self, provider_call_id: str) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState in ("failed", "completed", "terminated"):
                raise AiEngineError(
                    f"Cannot transition call '{provider_call_id}' to ringing from '{record.lifecycleState}'.",
                    status_code=409,
                    code="INVALID_CALL_STATE_TRANSITION",
                )
            evt = self._build_event(
                record,
                event_type="call.ringing.simulated",
                lifecycle_state="ringing",
            )
            record.events.append(evt)
            record.lifecycleState = "ringing"
            return evt

    async def simulate_answer(self, provider_call_id: str) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState not in ("initiated", "ringing"):
                raise AiEngineError(
                    f"Cannot transition call '{provider_call_id}' to answered from '{record.lifecycleState}'.",
                    status_code=409,
                    code="INVALID_CALL_STATE_TRANSITION",
                )
            evt = self._build_event(
                record,
                event_type="call.answered.simulated",
                lifecycle_state="answered",
            )
            record.events.append(evt)
            record.lifecycleState = "answered"
            return evt

    async def simulate_failure(
        self,
        provider_call_id: str,
        *,
        failure_mode: SimulatedFailureMode,
        reason: str = "",
    ) -> TelephonyEvent:
        if failure_mode == "none" or failure_mode not in FAILURE_EVENT_MAP:
            raise AiEngineError(
                f"Unsupported simulated failure mode '{failure_mode}'.",
                status_code=400,
                code="INVALID_SIMULATED_FAILURE_MODE",
            )

        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState in ("completed", "terminated", "failed"):
                raise AiEngineError(
                    f"Call '{provider_call_id}' is already in terminal state '{record.lifecycleState}'.",
                    status_code=409,
                    code="CALL_ALREADY_TERMINATED",
                )
            code, default_msg = FAILURE_EVENT_MAP[failure_mode]
            final_reason = redact_pii_from_text(reason).strip() or default_msg
            evt = self._build_event(
                record,
                event_type=f"call.failed.{failure_mode}.simulated",
                lifecycle_state="failed",
                failure_code=code,
                failure_reason=final_reason,
            )
            record.events.append(evt)
            record.lifecycleState = "failed"
            record.failureCode = code
            record.failureReason = final_reason
            record.endedAt = datetime.now(timezone.utc)
            return evt

    async def terminate_call(
        self,
        provider_call_id: str,
        *,
        reason: str = "completed",
    ) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState in ("completed", "terminated", "failed"):
                return record.events[-1]

            next_state: CallLifecycleState = (
                "completed" if reason in ("completed", "simulation_completed") else "terminated"
            )
            evt = self._build_event(
                record,
                event_type=f"call.{next_state}.simulated",
                lifecycle_state=next_state,
            )
            record.events.append(evt)
            record.lifecycleState = next_state
            record.endedAt = datetime.now(timezone.utc)
            return evt

    async def get_call_record(self, provider_call_id: str) -> TelephonyCallRecord:
        async with self._lock:
            return self._require_call(provider_call_id).model_copy(deep=True)

    def _require_call(self, provider_call_id: str) -> TelephonyCallRecord:
        record = self._calls.get(provider_call_id)
        if not record:
            raise AiEngineError(
                f"Simulated call '{provider_call_id}' not found.",
                status_code=404,
                code="SIMULATED_CALL_NOT_FOUND",
            )
        return record

