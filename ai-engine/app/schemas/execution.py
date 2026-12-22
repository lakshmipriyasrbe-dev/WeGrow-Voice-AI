from datetime import datetime
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field

from app.schemas.common import (
    AgentConfigInput,
    ApprovedKnowledgeSnapshotItem,
    CallLanguage,
    ComplianceReadOnlyMetadata,
)
from app.schemas.telephony import (
    CallLifecycleState,
    DispatchMode,
    SimulatedFailureMode,
    TelephonyEvent,
)


class InitializeSimulatedSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    callSessionId: str = Field(..., min_length=4, max_length=100)
    callQueueId: str = Field(..., min_length=4, max_length=100)
    campaignId: str = Field(..., min_length=4, max_length=100)
    leadId: str = Field(..., min_length=4, max_length=100)
    attemptNumber: int = Field(default=1, ge=1, le=5)
    language: CallLanguage
    agentConfig: AgentConfigInput
    approvedKnowledge: list[ApprovedKnowledgeSnapshotItem] = Field(..., min_length=1)
    complianceContext: ComplianceReadOnlyMetadata
    simulationFailureMode: SimulatedFailureMode = "none"
    autoConnect: bool = True


class SimulatedConversationEventRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    eventType: Literal["opening_greeting", "knowledge_lookup_check", "closing_prompt"] = (
        "opening_greeting"
    )
    simulatedInputTag: str = Field(
        default="placeholder_simulation_step", min_length=1, max_length=120
    )


class TerminateSimulatedSessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    reason: str = Field(default="simulation_completed", min_length=2, max_length=120)
    failureMode: SimulatedFailureMode = "none"


class PlaceholderConversationTurn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    turnIndex: int = Field(..., ge=1)
    eventType: str
    language: CallLanguage
    isSimulated: Literal[True] = True
    placeholderConversation: Literal[True] = True
    llmUsed: Literal[False] = False
    sttUsed: Literal[False] = False
    ttsUsed: Literal[False] = False
    referencedKnowledgeIds: list[str]
    placeholderOutput: str
    timestamp: datetime


class SimulatedExecutionSessionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    callSessionId: str
    callQueueId: str
    campaignId: str
    leadId: str
    agentId: str
    agentVersion: int
    language: CallLanguage
    mode: Literal["simulated"] = "simulated"
    isSimulated: Literal[True] = True
    placeholderConversation: Literal[True] = True
    liveCallingEnabled: Literal[False] = False
    recordingEnabled: Literal[False] = False
    llmUsed: Literal[False] = False
    sttUsed: Literal[False] = False
    ttsUsed: Literal[False] = False
    providerCallId: str
    lifecycleState: CallLifecycleState
    maskedMobile: str
    approvedKnowledgeCount: int
    telephonyEvents: list[TelephonyEvent]
    conversationTurns: list[PlaceholderConversationTurn]
    failureCode: str | None = None
    failureReason: str | None = None
    createdAt: datetime
    endedAt: datetime | None = None


class InternalExecuteCallRequest(BaseModel):
    """Strict Step 4 Node.js -> FastAPI call execution dispatch payload (simulation only)."""

    model_config = ConfigDict(extra="forbid")

    idempotencyKey: str = Field(..., min_length=8, max_length=160)
    correlationId: str = Field(..., min_length=4, max_length=128)
    callSessionId: str = Field(..., min_length=4, max_length=100)
    callQueueId: str = Field(..., min_length=4, max_length=100)
    campaignId: str = Field(..., min_length=4, max_length=100)
    leadId: str = Field(..., min_length=4, max_length=100)
    attemptNumber: int = Field(default=1, ge=1, le=5)
    language: CallLanguage
    agentSnapshotHash: str = Field(..., min_length=32, max_length=128)
    agentConfig: AgentConfigInput
    approvedKnowledge: list[ApprovedKnowledgeSnapshotItem] = Field(..., min_length=1)
    complianceMetadata: ComplianceReadOnlyMetadata
    executionMode: Literal["simulated"] = "simulated"
    dispatchMode: DispatchMode = "sync_legacy"
    callbackUrl: str | None = Field(default=None, max_length=500)
    simulationFailureMode: SimulatedFailureMode = "none"
    autoConnect: bool = True
    terminateAfterSimulatedGreeting: bool = True


class InternalTerminateCallRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    correlationId: str = Field(..., min_length=4, max_length=128)
    reason: str = Field(default="simulation_completed", min_length=2, max_length=120)
    failureMode: SimulatedFailureMode = "none"


class InternalExecutionResultResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    idempotencyKey: str
    idempotentReplay: bool = False
    existingCallReused: bool = False
    callbackDelivered: bool | None = None
    correlationId: str
    callSessionId: str
    callQueueId: str
    campaignId: str
    leadId: str
    agentId: str
    agentVersion: int
    language: CallLanguage
    mode: Literal["simulated"] = "simulated"
    dispatchMode: DispatchMode = "sync_legacy"
    engineProcessInstanceId: str = ""
    engineStartedAt: datetime | None = None
    sequenceNumber: int = Field(default=1, ge=1)
    isSimulated: Literal[True] = True
    placeholderConversation: Literal[True] = True
    liveCallingEnabled: Literal[False] = False
    recordingEnabled: Literal[False] = False
    llmUsed: Literal[False] = False
    sttUsed: Literal[False] = False
    ttsUsed: Literal[False] = False
    providerCallId: str
    lifecycleState: CallLifecycleState
    maskedMobile: str
    approvedKnowledgeCount: int
    telephonyEvents: list[TelephonyEvent]
    conversationTurns: list[PlaceholderConversationTurn]
    failureCode: str | None = None
    failureReason: str | None = None
    createdAt: datetime
    endedAt: datetime | None = None


