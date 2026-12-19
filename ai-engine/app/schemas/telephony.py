from datetime import datetime
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

from app.schemas.common import CallLanguage


TelephonyMode = Literal["simulated"]
CallLifecycleState = Literal[
    "initiated",
    "ringing",
    "answered",
    "in_progress",
    "completed",
    "failed",
    "terminated",
]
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
    startedAt: datetime
    endedAt: datetime | None = None

