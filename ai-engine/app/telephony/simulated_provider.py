import asyncio
import json
import uuid
from datetime import datetime, timezone
from typing import Any, Mapping

from pydantic import ValidationError

from app.config.settings import PERMITTED_SIMULATION_ENVS, Settings
from app.schemas.common import CallLanguage
from app.schemas.telephony import (
    FAILURE_OUTCOME_MAPPING,
    TERMINAL_TELEPHONY_STATES,
    CallLifecycleState,
    NormalizedTelephonyEvent,
    OutboundDialCommand,
    OutboundDialResult,
    ProviderCallStatusResponse,
    ProviderWebhookPayload,
    SimulatedFailureMode,
    TelephonyCallRecord,
    TelephonyEvent,
    TelephonyState,
    validate_state_transition,
)
from app.telephony.base import BaseTelephonyAdapter
from app.utils.exceptions import AiEngineError
from app.utils.internal_auth import (
    TELEPHONY_WEBHOOK_NONCE_SCOPE,
    ReplayNonceStore,
    verify_hmac_request_parts,
)
from app.utils.privacy import redact_pii_from_text

WEBHOOK_EVENT_STATE_MAP: dict[str, TelephonyState] = {
    "call.initiated": "initiated",
    "call.initiated.simulated": "initiated",
    "call.ringing": "ringing",
    "call.ringing.simulated": "ringing",
    "call.answered": "answered",
    "call.answered.simulated": "answered",
    "call.in_progress": "in_progress",
    "call.handover": "handover",
    "call.opted_out": "opted_out",
    "call.completed": "completed",
    "call.completed.simulated": "completed",
    "call.busy": "busy",
    "call.failed.busy.simulated": "busy",
    "call.no_answer": "no_answer",
    "call.failed.no_answer.simulated": "no_answer",
    "call.rejected": "rejected",
    "call.failed.rejected.simulated": "rejected",
    "call.cancelled": "cancelled",
    "call.failed": "failed",
    "call.failed.invalid_number.simulated": "failed",
    "call.failed.network_error.simulated": "failed",
    "call.interrupted": "interrupted",
    "call.failed.provider_timeout.simulated": "interrupted",
    "call.failed.mid_call_disconnect.simulated": "interrupted",
}


class SimulatedTelephonyProvider(BaseTelephonyAdapter):
    """
    Deterministic, zero-network telephony simulator for Module 6 Step 3 and Module 7 Stage 1B.
    Stores call state strictly in process memory (single-instance local simulation boundary),
    produces monotonic per-call sequence numbers, never imports telecom SDKs, never places
    outbound carrier calls, and never accesses MongoDB.
    """

    def __init__(
        self,
        *,
        settings: Settings | None = None,
        nonce_store: ReplayNonceStore | None = None,
        engine_process_instance_id: str = "",
        engine_started_at: datetime | None = None,
    ) -> None:
        self._lock = asyncio.Lock()
        self._calls: dict[str, TelephonyCallRecord] = {}
        self._session_to_call_id: dict[str, str] = {}
        self._settings = settings or Settings(_env_file=None)
        self._nonce_store = nonce_store or ReplayNonceStore(
            max_entries=self._settings.internal_replay_nonce_max_entries
        )
        self._engine_process_instance_id = (
            engine_process_instance_id or f"py_eng_{uuid.uuid4().hex[:16]}"
        )
        self._engine_started_at = engine_started_at or datetime.now(timezone.utc)

    @property
    def provider_name(self) -> str:
        return "simulated_local_adapter"

    @property
    def mode(self) -> str:
        return "simulated"

    @property
    def engine_process_instance_id(self) -> str:
        return self._engine_process_instance_id

    @property
    def engine_started_at(self) -> datetime:
        return self._engine_started_at

    async def check_health(self) -> dict[str, Any]:
        return {
            "provider": self.provider_name,
            "mode": self.mode,
            "engineProcessInstanceId": self._engine_process_instance_id,
            "engineStartedAt": self._engine_started_at.isoformat(),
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

    def _resolve_failure_outcome(
        self,
        failure_mode: SimulatedFailureMode,
        *,
        legacy_failure_state: bool = False,
    ) -> tuple[CallLifecycleState, str, str]:
        if failure_mode == "none" or failure_mode not in FAILURE_OUTCOME_MAPPING:
            raise AiEngineError(
                f"Unsupported simulated failure mode '{failure_mode}'.",
                status_code=400,
                code="INVALID_SIMULATED_FAILURE_MODE",
            )
        canonical_state, code, default_msg = FAILURE_OUTCOME_MAPPING[failure_mode]
        effective_state: CallLifecycleState = "failed" if legacy_failure_state else canonical_state
        return effective_state, code, default_msg

    async def outbound_dial(self, command: OutboundDialCommand) -> OutboundDialResult:
        """
        Provider-agnostic Module 7 outbound dial entrypoint.
        Supports both `async_webhook` (initiates call cleanly at `initiated`, `seq=1`,
        or immediate transport failure) and `sync_legacy` deterministic full lifecycle.
        """
        record = await self.initiate_call(
            call_session_id=command.callSessionId,
            attempt_number=command.attemptNumber,
            language=command.language,
            simulation_failure=command.simulationFailureMode,
            legacy_failure_state=False,
        )

        if command.dispatchMode == "sync_legacy" and record.lifecycleState == "initiated":
            if command.simulationFailureMode in ("busy", "no_answer", "rejected"):
                await self.simulate_ringing(record.providerCallId)
                await self.simulate_failure(
                    record.providerCallId,
                    failure_mode=command.simulationFailureMode,
                    legacy_failure_state=False,
                )
            elif command.autoConnect:
                await self.simulate_ringing(record.providerCallId)
                await self.simulate_answer(record.providerCallId)
                if command.simulationFailureMode == "mid_call_disconnect":
                    await self.simulate_failure(
                        record.providerCallId,
                        failure_mode="mid_call_disconnect",
                        legacy_failure_state=False,
                    )
            record = await self.get_call_record(record.providerCallId)

        return OutboundDialResult(
            providerName=self.provider_name,
            mode="simulated",
            providerCallId=record.providerCallId,
            callSessionId=record.callSessionId,
            lifecycleState=record.lifecycleState,
            sequenceNumber=max(1, record.last_sequence_number),
            engineProcessInstanceId=self._engine_process_instance_id,
            engineStartedAt=self._engine_started_at,
            events=record.events,
            failureCode=record.failureCode,
            failureReason=record.failureReason,
            startedAt=record.startedAt,
            endedAt=record.endedAt,
        )

    async def initiate_call(
        self,
        *,
        call_session_id: str,
        attempt_number: int,
        language: CallLanguage,
        simulation_failure: SimulatedFailureMode = "none",
        legacy_failure_state: bool = False,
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
                engineProcessInstanceId=self._engine_process_instance_id,
                engineStartedAt=self._engine_started_at,
                startedAt=now,
            )

            init_evt = self._build_event(
                record,
                event_type="call.initiated.simulated",
                lifecycle_state="initiated",
            )
            record.events.append(init_evt)

            if simulation_failure in ("network_error", "provider_timeout", "invalid_number"):
                target_state, code, default_msg = self._resolve_failure_outcome(
                    simulation_failure, legacy_failure_state=legacy_failure_state
                )
                fail_evt = self._build_event(
                    record,
                    event_type=f"call.failed.{simulation_failure}.simulated",
                    lifecycle_state=target_state,
                    failure_code=code,
                    failure_reason=default_msg,
                )
                record.events.append(fail_evt)
                record.lifecycleState = target_state
                record.failureCode = code
                record.failureReason = default_msg
                record.endedAt = datetime.now(timezone.utc)

            self._calls[provider_call_id] = record
            self._session_to_call_id[call_session_id] = provider_call_id
            return record.model_copy(deep=True)

    async def transition_state(
        self,
        provider_call_id: str,
        *,
        target_state: TelephonyState,
        event_type: str | None = None,
        failure_code: str | None = None,
        failure_reason: str | None = None,
        duration_seconds: int | None = None,
        hangup_cause: str | None = None,
    ) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            validate_state_transition(record.lifecycleState, target_state)

            cleaned_reason = redact_pii_from_text(failure_reason).strip() if failure_reason else None
            evt = self._build_event(
                record,
                event_type=event_type or f"call.{target_state}",
                lifecycle_state=target_state,
                failure_code=failure_code,
                failure_reason=cleaned_reason,
            )
            record.events.append(evt)
            record.lifecycleState = target_state
            if failure_code is not None:
                record.failureCode = failure_code
            if cleaned_reason is not None:
                record.failureReason = cleaned_reason
            if duration_seconds is not None:
                record.durationSeconds = duration_seconds
            if hangup_cause is not None:
                record.hangupCause = redact_pii_from_text(hangup_cause).strip()
            if target_state in TERMINAL_TELEPHONY_STATES:
                record.endedAt = evt.timestamp
            return evt

    async def simulate_ringing(self, provider_call_id: str) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            validate_state_transition(record.lifecycleState, "ringing")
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
            validate_state_transition(record.lifecycleState, "answered")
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
        legacy_failure_state: bool = False,
    ) -> TelephonyEvent:
        target_state, code, default_msg = self._resolve_failure_outcome(
            failure_mode, legacy_failure_state=legacy_failure_state
        )

        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState in TERMINAL_TELEPHONY_STATES:
                raise AiEngineError(
                    f"Call '{provider_call_id}' is already in terminal state '{record.lifecycleState}'.",
                    status_code=409,
                    code="CALL_ALREADY_TERMINATED",
                )
            validate_state_transition(record.lifecycleState, target_state)
            final_reason = redact_pii_from_text(reason).strip() or default_msg
            evt = self._build_event(
                record,
                event_type=f"call.failed.{failure_mode}.simulated",
                lifecycle_state=target_state,
                failure_code=code,
                failure_reason=final_reason,
            )
            record.events.append(evt)
            record.lifecycleState = target_state
            record.failureCode = code
            record.failureReason = final_reason
            record.endedAt = evt.timestamp
            return evt

    async def terminate_call(
        self,
        provider_call_id: str,
        *,
        reason: str = "completed",
    ) -> TelephonyEvent:
        async with self._lock:
            record = self._require_call(provider_call_id)
            if record.lifecycleState in TERMINAL_TELEPHONY_STATES:
                return record.events[-1]

            if reason in ("completed", "simulation_completed"):
                next_state: TelephonyState = "completed"
            elif reason in ("opted_out", "lead_opt_out"):
                next_state = "opted_out"
            elif reason in ("handover", "human_handover"):
                next_state = "handover"
            else:
                next_state = "cancelled"

            validate_state_transition(record.lifecycleState, next_state)
            evt = self._build_event(
                record,
                event_type=f"call.{next_state}.simulated",
                lifecycle_state=next_state,
            )
            record.events.append(evt)
            record.lifecycleState = next_state
            record.hangupCause = redact_pii_from_text(reason).strip()[:120]
            if next_state in TERMINAL_TELEPHONY_STATES:
                record.endedAt = evt.timestamp
            return evt

    async def fetch_call_status(self, provider_call_id: str) -> ProviderCallStatusResponse:
        async with self._lock:
            record = self._require_call(provider_call_id)
            return self._to_status_response(record)

    async def fetch_call_status_by_session(
        self, call_session_id: str
    ) -> ProviderCallStatusResponse:
        async with self._lock:
            provider_call_id = self._session_to_call_id.get(call_session_id)
            if not provider_call_id or provider_call_id not in self._calls:
                raise AiEngineError(
                    f"Simulated call for session '{call_session_id}' not found.",
                    status_code=404,
                    code="SIMULATED_CALL_NOT_FOUND",
                    details={
                        "callSessionId": call_session_id,
                        "engineProcessInstanceId": self._engine_process_instance_id,
                        "engineStartedAt": self._engine_started_at.isoformat(),
                    },
                )
            return self._to_status_response(self._calls[provider_call_id])

    async def verify_and_parse_webhook(
        self,
        *,
        method: str,
        path: str,
        headers: Mapping[str, str],
        raw_body: bytes,
        is_loopback: bool = False,
    ) -> NormalizedTelephonyEvent:
        if self._settings.app_env not in PERMITTED_SIMULATION_ENVS or not is_loopback:
            raise AiEngineError(
                "Simulated telephony webhooks are restricted to permitted loopback test/development environments.",
                status_code=403,
                code="SIMULATION_ACCESS_FORBIDDEN",
            )

        valid_secrets = self._settings.get_valid_telephony_webhook_secrets()
        if not valid_secrets:
            raise AiEngineError(
                "Telephony webhook authentication secret is not configured.",
                status_code=503,
                code="INTERNAL_AUTH_NOT_CONFIGURED",
            )

        lower_headers = {str(k).lower(): v for k, v in (headers or {}).items()}
        correlation_id = str(lower_headers.get("x-correlation-id") or "").strip()[:128]

        # Raw-body HMAC verification, current/previous rotation, clock skew, and atomic
        # scoped (scope='telephony_webhook', nonce) replay protection execute BEFORE JSON parsing.
        await verify_hmac_request_parts(
            method=method,
            path=path,
            raw_body=raw_body,
            timestamp_header=lower_headers.get("x-sim-timestamp"),
            nonce_header=lower_headers.get("x-sim-nonce"),
            signature_header=lower_headers.get("x-sim-signature"),
            valid_secrets=valid_secrets,
            max_skew_seconds=self._settings.telephony_webhook_max_skew_seconds,
            nonce_store=self._nonce_store,
            scope=TELEPHONY_WEBHOOK_NONCE_SCOPE,
        )

        try:
            parsed_json = json.loads((raw_body or b"").decode("utf-8"))
            payload = ProviderWebhookPayload.model_validate(parsed_json)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AiEngineError(
                "Webhook body must be valid UTF-8 JSON.",
                status_code=400,
                code="INVALID_JSON",
            ) from exc
        except ValidationError as exc:
            raise AiEngineError(
                "Webhook payload failed schema validation.",
                status_code=422,
                code="VALIDATION_ERROR",
                details=exc.errors(),
            ) from exc

        mapped_state = WEBHOOK_EVENT_STATE_MAP.get(payload.eventType)
        if mapped_state is None:
            raise AiEngineError(
                f"Unsupported webhook eventType '{payload.eventType}'.",
                status_code=422,
                code="INVALID_WEBHOOK_EVENT_TYPE",
            )

        return NormalizedTelephonyEvent(
            providerName=self.provider_name,
            providerEventId=payload.providerEventId,
            providerCallId=payload.providerCallId,
            callSessionId=payload.callSessionId,
            correlationId=correlation_id,
            engineProcessInstanceId=self._engine_process_instance_id,
            engineStartedAt=self._engine_started_at,
            executionMode="simulated",
            isSimulated=True,
            liveCallingEnabled=False,
            recordingEnabled=False,
            eventType=payload.eventType,
            telephonyState=mapped_state,
            sequenceNumber=payload.sequenceNumber,
            eventTimestamp=payload.eventTimestamp,
            durationSeconds=payload.durationSeconds,
            hangupCause=(
                redact_pii_from_text(payload.hangupCause).strip()
                if payload.hangupCause
                else None
            ),
            failureCode=payload.failureCode,
            failureReason=(
                redact_pii_from_text(payload.failureReason).strip()
                if payload.failureReason
                else None
            ),
        )

    async def apply_normalized_webhook_event(
        self, normalized: NormalizedTelephonyEvent
    ) -> TelephonyCallRecord:
        """Applies an authenticated webhook transition monotonically when the simulated call exists."""
        async with self._lock:
            record = self._require_call(normalized.providerCallId)
            if (
                normalized.sequenceNumber <= record.last_sequence_number
                or record.lifecycleState in TERMINAL_TELEPHONY_STATES
            ):
                return record.model_copy(deep=True)

            validate_state_transition(record.lifecycleState, normalized.telephonyState)
            evt = TelephonyEvent(
                eventId=normalized.providerEventId,
                sequenceNumber=normalized.sequenceNumber,
                providerName=self.provider_name,
                mode="simulated",
                providerCallId=record.providerCallId,
                callSessionId=record.callSessionId,
                eventType=normalized.eventType,
                lifecycleState=normalized.telephonyState,
                failureCode=normalized.failureCode,
                failureReason=normalized.failureReason,
                timestamp=normalized.eventTimestamp,
            )
            record.events.append(evt)
            record.lifecycleState = normalized.telephonyState
            if normalized.failureCode is not None:
                record.failureCode = normalized.failureCode
            if normalized.failureReason is not None:
                record.failureReason = normalized.failureReason
            if normalized.durationSeconds is not None:
                record.durationSeconds = normalized.durationSeconds
            if normalized.hangupCause is not None:
                record.hangupCause = normalized.hangupCause
            if normalized.telephonyState in TERMINAL_TELEPHONY_STATES:
                record.endedAt = normalized.eventTimestamp
            return record.model_copy(deep=True)

    async def get_call_record(self, provider_call_id: str) -> TelephonyCallRecord:
        async with self._lock:
            return self._require_call(provider_call_id).model_copy(deep=True)

    def _to_status_response(self, record: TelephonyCallRecord) -> ProviderCallStatusResponse:
        return ProviderCallStatusResponse(
            providerName=record.providerName,
            providerCallId=record.providerCallId,
            callSessionId=record.callSessionId,
            engineProcessInstanceId=self._engine_process_instance_id,
            engineStartedAt=self._engine_started_at,
            mode="simulated",
            lifecycleState=record.lifecycleState,
            lastSequenceNumber=max(1, record.last_sequence_number),
            failureCode=record.failureCode,
            failureReason=record.failureReason,
            durationSeconds=record.durationSeconds,
            hangupCause=record.hangupCause,
            startedAt=record.startedAt,
            endedAt=record.endedAt,
        )

    def _require_call(self, provider_call_id: str) -> TelephonyCallRecord:
        record = self._calls.get(provider_call_id)
        if not record:
            raise AiEngineError(
                f"Simulated call '{provider_call_id}' not found.",
                status_code=404,
                code="SIMULATED_CALL_NOT_FOUND",
                details={
                    "providerCallId": provider_call_id,
                    "engineProcessInstanceId": self._engine_process_instance_id,
                    "engineStartedAt": self._engine_started_at.isoformat(),
                },
            )
        return record
