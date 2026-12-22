from datetime import datetime
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

from app.schemas.common import CallLanguage


TelephonyMode = Literal["simulated"]
DispatchMode = Literal["sync_legacy", "async_webhook"]

CANONICAL_TELEPHONY_STATES: tuple[str, ...] = (
    "not_applicable",
    "initiating",
    "initiated",
    "ringing",
    "answered",
    "in_progress",
    "handover",
    "opted_out",
    "completed",
    "busy",
    "no_answer",
    "rejected",
    "failed",
    "cancelled",
    "interrupted",
)

TelephonyState = Literal[
    "not_applicable",
    "initiating",
    "initiated",
    "ringing",
    "answered",
    "in_progress",
    "handover",
    "opted_out",
    "completed",
    "busy",
    "no_answer",
    "rejected",
    "failed",
    "cancelled",
    "interrupted",
]

# Legacy Step 3 compatibility: allows "terminated" alongside all 15 canonical states.
CallLifecycleState = Literal[
    "not_applicable",
    "initiating",
    "initiated",
    "ringing",
    "answered",
    "in_progress",
    "handover",
    "opted_out",
    "completed",
    "busy",
    "no_answer",
    "rejected",
    "failed",
    "cancelled",
    "interrupted",
    "terminated",
]

TERMINAL_TELEPHONY_STATES: frozenset[str] = frozenset(
    {
        "opted_out",
        "completed",
        "busy",
        "no_answer",
        "rejected",
        "failed",
        "cancelled",
        "interrupted",
        "terminated",
    }
)

ALLOWED_TELEPHONY_TRANSITIONS: dict[str, frozenset[str]] = {
    "not_applicable": frozenset(),
    "initiating": frozenset({"initiated", "failed", "cancelled", "interrupted"}),
    "initiated": frozenset(
        {
            "ringing",
            "answered",
            "busy",
            "no_answer",
            "rejected",
            "failed",
            "cancelled",
            "interrupted",
        }
    ),
    "ringing": frozenset(
        {
            "answered",
            "busy",
            "no_answer",
            "rejected",
            "failed",
            "cancelled",
            "interrupted",
        }
    ),
    "answered": frozenset(
        {
            "in_progress",
            "handover",
            "opted_out",
            "completed",
            "failed",
            "cancelled",
            "interrupted",
        }
    ),
    "in_progress": frozenset(
        {
            "handover",
            "opted_out",
            "completed",
            "failed",
            "cancelled",
            "interrupted",
        }
    ),
    # Once handover is required, conversation leg cannot revert to answered/in_progress;
    # only hangup/cancel/failure termination states are permitted.
    "handover": frozenset({"completed", "cancelled", "failed", "interrupted"}),
    "opted_out": frozenset(),
    "completed": frozenset(),
    "busy": frozenset(),
    "no_answer": frozenset(),
    "rejected": frozenset(),
    "failed": frozenset(),
    "cancelled": frozenset(),
    "interrupted": frozenset(),
    "terminated": frozenset(),
}

SimulatedFailureMode = Literal[
    "none",
    "busy",
    "no_answer",
    "rejected",
    "invalid_number",
    "network_error",
    "provider_timeout",
    "mid_call_disconnect",
]

# Canonical Module 7 failure mapping:
# - network_error -> failed / SIMULATED_NETWORK_ERROR
# - provider_timeout -> interrupted / SIMULATED_PROVIDER_TIMEOUT
# - mid_call_disconnect -> interrupted / SIMULATED_MID_CALL_DISCONNECT
FAILURE_OUTCOME_MAPPING: dict[str, tuple[TelephonyState, str, str]] = {
    "busy": ("busy", "SIMULATED_LINE_BUSY", "Simulated target line was busy."),
    "no_answer": ("no_answer", "SIMULATED_NO_ANSWER", "Simulated call rang without answer."),
    "rejected": ("rejected", "SIMULATED_CALL_REJECTED", "Simulated call was declined before answer."),
    "invalid_number": (
        "failed",
        "SIMULATED_INVALID_NUMBER",
        "Simulated destination route rejected invalid number.",
    ),
    "network_error": (
        "failed",
        "SIMULATED_NETWORK_ERROR",
        "Simulated carrier transport failure before connection.",
    ),
    "provider_timeout": (
        "interrupted",
        "SIMULATED_PROVIDER_TIMEOUT",
        "Simulated provider acknowledgement timed out.",
    ),
    "mid_call_disconnect": (
        "interrupted",
        "SIMULATED_MID_CALL_DISCONNECT",
        "Simulated mid-call disconnect triggered.",
    ),
}


def is_valid_state_transition(current_state: str, target_state: str) -> bool:
    allowed = ALLOWED_TELEPHONY_TRANSITIONS.get(current_state, frozenset())
    return target_state in allowed


def validate_state_transition(current_state: str, target_state: str) -> None:
    if not is_valid_state_transition(current_state, target_state):
        from app.utils.exceptions import AiEngineError

        raise AiEngineError(
            f"Invalid telephony state transition from '{current_state}' to '{target_state}'.",
            status_code=409,
            code="INVALID_CALL_STATE_TRANSITION",
        )


class TelephonyEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    eventId: str
    sequenceNumber: int = Field(..., ge=1)
    providerName: str
    mode: TelephonyMode = "simulated"
    providerCallId: str
    callSessionId: str
    eventType: str
    lifecycleState: CallLifecycleState
    failureCode: str | None = None
    failureReason: str | None = None
    timestamp: datetime


class TelephonyCallRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    providerName: str
    mode: TelephonyMode = "simulated"
    providerCallId: str
    callSessionId: str
    attemptNumber: int = Field(..., ge=1)
    language: CallLanguage
    lifecycleState: CallLifecycleState
    isSimulated: Literal[True] = True
    realCallPlaced: Literal[False] = False
    recordingEnabled: Literal[False] = False
    events: list[TelephonyEvent] = Field(default_factory=list)
    failureCode: str | None = None
    failureReason: str | None = None
    durationSeconds: int | None = Field(default=None, ge=0)
    hangupCause: str | None = None
    engineProcessInstanceId: str = ""
    engineStartedAt: datetime | None = None
    startedAt: datetime
    endedAt: datetime | None = None

    @property
    def last_sequence_number(self) -> int:
        return self.events[-1].sequenceNumber if self.events else 0


class OutboundDialCommand(BaseModel):
    model_config = ConfigDict(extra="forbid")

    callSessionId: str = Field(..., min_length=4, max_length=100)
    callQueueId: str = Field(..., min_length=4, max_length=100)
    campaignId: str = Field(..., min_length=4, max_length=100)
    leadId: str = Field(..., min_length=4, max_length=100)
    attemptNumber: int = Field(..., ge=1, le=5)
    language: CallLanguage
    maskedMobile: str = Field(..., min_length=4, max_length=32)
    correlationId: str = Field(..., min_length=4, max_length=128)
    idempotencyKey: str = Field(..., min_length=8, max_length=160)
    simulationFailureMode: SimulatedFailureMode = "none"
    autoConnect: bool = True
    dispatchMode: DispatchMode = "sync_legacy"
    callbackUrl: str | None = Field(default=None, max_length=500)


class OutboundDialResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    providerName: str
    mode: TelephonyMode = "simulated"
    providerCallId: str
    callSessionId: str
    lifecycleState: CallLifecycleState
    sequenceNumber: int = Field(..., ge=1)
    engineProcessInstanceId: str
    engineStartedAt: datetime
    isSimulated: Literal[True] = True
    realCallPlaced: Literal[False] = False
    recordingEnabled: Literal[False] = False
    events: list[TelephonyEvent] = Field(default_factory=list)
    failureCode: str | None = None
    failureReason: str | None = None
    startedAt: datetime
    endedAt: datetime | None = None


class ProviderWebhookPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    providerEventId: str = Field(..., min_length=2, max_length=160)
    providerCallId: str = Field(..., min_length=2, max_length=128)
    callSessionId: str = Field(..., min_length=4, max_length=100)
    eventType: str = Field(..., min_length=2, max_length=80)
    sequenceNumber: int = Field(..., ge=1)
    eventTimestamp: datetime
    durationSeconds: int | None = Field(default=None, ge=0)
    hangupCause: str | None = Field(default=None, max_length=120)
    failureCode: str | None = Field(default=None, max_length=80)
    failureReason: str | None = Field(default=None, max_length=300)


class NormalizedTelephonyEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    providerName: str
    providerEventId: str
    providerCallId: str
    callSessionId: str
    correlationId: str = ""
    engineProcessInstanceId: str
    engineStartedAt: datetime
    executionMode: TelephonyMode = "simulated"
    isSimulated: Literal[True] = True
    liveCallingEnabled: Literal[False] = False
    recordingEnabled: Literal[False] = False
    eventType: str
    telephonyState: TelephonyState
    sequenceNumber: int = Field(..., ge=1)
    eventTimestamp: datetime
    durationSeconds: int | None = Field(default=None, ge=0)
    hangupCause: str | None = None
    failureCode: str | None = None
    failureReason: str | None = None


class ProviderCallStatusResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    providerName: str
    providerCallId: str
    callSessionId: str
    engineProcessInstanceId: str
    engineStartedAt: datetime
    mode: TelephonyMode = "simulated"
    lifecycleState: CallLifecycleState
    lastSequenceNumber: int = Field(..., ge=1)
    failureCode: str | None = None
    failureReason: str | None = None
    durationSeconds: int | None = Field(default=None, ge=0)
    hangupCause: str | None = None
    startedAt: datetime
    endedAt: datetime | None = None


class DispatchStatusCallbackRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    correlationId: str = Field(..., min_length=4, max_length=128)
    providerCallId: str | None = Field(default=None, max_length=128)
    callbackUrl: str | None = Field(default=None, max_length=500)
    eventType: str | None = Field(default=None, max_length=80)
    sequenceNumber: int | None = Field(default=None, ge=1)
