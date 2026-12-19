from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem, CallLanguage

ConversationStage = Literal[
    "greeting",
    "qualification_discovery",
    "course_guidance",
    "faq_objection_handling",
    "closing",
    "handover",
    "opted_out",
]

DetectedLanguage = Literal["en", "ta", "ta-en", "mixed"]
OptOutConfidence = Literal["none", "explicit", "ambiguous"]
InterestLevel = Literal["high", "medium", "low", "none", "unknown"]
HistoryRole = Literal["student", "assistant"]


class ConversationHistoryTurn(BaseModel):
    """Bounded prior conversation turn forwarded from durable Node.js history (future Step 5C)."""

    model_config = ConfigDict(extra="forbid")

    role: HistoryRole
    turnIndex: int = Field(..., ge=1)
    content: str = Field(..., min_length=1, max_length=2000)


class StudentTurnInputContext(BaseModel):
    """
    Proposed Step 5A turn input schema.
    Privacy rule: extra='forbid' blocks accidental raw mobile, email, or street address fields.
    """

    model_config = ConfigDict(extra="forbid")

    callSessionId: str = Field(..., min_length=4, max_length=100)
    turnId: str = Field(..., min_length=4, max_length=100)
    turnIndex: int = Field(..., ge=1, le=50)
    studentMessage: str = Field(..., min_length=1, max_length=2000)
    language: CallLanguage
    conversationStage: ConversationStage = "greeting"
    studentFirstName: str | None = Field(default=None, max_length=80)
    qualificationHint: str | None = Field(default=None, max_length=160)
    recentHistory: list[ConversationHistoryTurn] = Field(default_factory=list, max_length=10)
    agentConfig: AgentConfigInput
    approvedKnowledge: list[ApprovedKnowledgeSnapshotItem] = Field(..., min_length=1)

    @field_validator("studentMessage")
    @classmethod
    def ensure_non_blank_message(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("studentMessage cannot be blank.")
        return cleaned

    @field_validator("language")
    @classmethod
    def ensure_valid_language(cls, value: CallLanguage) -> CallLanguage:
        return value


class TokenUsage(BaseModel):
    model_config = ConfigDict(extra="forbid")

    inputTokens: int | None = Field(default=0, ge=0)
    cachedInputTokens: int | None = Field(default=0, ge=0)
    outputTokens: int | None = Field(default=0, ge=0)
    totalTokens: int | None = Field(default=None, ge=0)
    usageAvailable: bool = True


class ProviderMeta(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: Literal["mock", "openai"] = "mock"
    model: str = Field(..., min_length=1, max_length=120)
    usedFallback: bool = False
    latencyMs: float | None = Field(default=None, ge=0)
    estimatedCostUsd: float | None = Field(default=None, ge=0)
    estimatedCostInr: float | None = Field(default=None, ge=0)


class ConversationOutcomeSummary(BaseModel):
    """
    Proposed structured admission outcome summary (PII-redacted).
    Semantic separation: citedKnowledgeIds references approved knowledgeBaseId items, whereas
    interestedCourseIds is strictly reserved for canonical Course IDs (empty in Step 5A because
    ApprovedKnowledgeSnapshotItem carries no courseId; deferred until reliable course mapping).
    """

    model_config = ConfigDict(extra="forbid")

    interestLevel: InterestLevel = "unknown"
    interestedCourseIds: list[str] = Field(
        default_factory=list,
        max_length=20,
        description=(
            "Canonical Course IDs only (never knowledgeBaseId or seriesId); "
            "empty in Step 5A until a reliable courseId source contract is integrated."
        ),
    )
    studentQualification: str | None = Field(default=None, max_length=160)
    preferredBatchOrMode: str | None = Field(default=None, max_length=120)
    callbackRequested: bool = False
    optOutDetected: bool = False
    ambiguousRefusal: bool = False
    requiresHumanHandover: bool = False
    summaryNotes: str = Field(default="", max_length=600)


class StructuredProviderTurnPayload(BaseModel):
    """Strict JSON schema expected from BaseLLMProvider implementations."""

    model_config = ConfigDict(extra="forbid")

    assistantMessage: str = Field(..., min_length=1, max_length=2000)
    detectedLanguage: DetectedLanguage
    conversationStage: ConversationStage
    citedKnowledgeIds: list[str] = Field(default_factory=list, max_length=12)
    optOutDetected: bool = False
    optOutConfidence: OptOutConfidence = "none"
    optOutReason: str | None = Field(default=None, max_length=240)
    ambiguousRefusal: bool = False
    requiresHumanHandover: bool = False
    handoverReason: str | None = Field(default=None, max_length=240)
    safetyFlags: list[str] = Field(default_factory=list, max_length=20)
    outcomeSummary: ConversationOutcomeSummary | None = None


class ConversationTurnResponse(BaseModel):
    """
    Proposed Step 5 turn response contract returned to Node.js control plane.
    Signals opt-out, ambiguity, and handover strictly as data; Python never mutates DB state.
    """

    model_config = ConfigDict(extra="forbid")

    turnId: str
    turnIndex: int = Field(..., ge=1)
    assistantMessage: str
    detectedLanguage: DetectedLanguage
    conversationStage: ConversationStage
    citedKnowledgeIds: list[str] = Field(default_factory=list)
    optOutDetected: bool = False
    optOutConfidence: OptOutConfidence = "none"
    optOutReason: str | None = None
    ambiguousRefusal: bool = False
    requiresHumanHandover: bool = False
    handoverReason: str | None = None
    safetyFlags: list[str] = Field(default_factory=list)
    outcomeSummary: ConversationOutcomeSummary | None = None
    tokenUsage: TokenUsage = Field(default_factory=TokenUsage)
    providerMeta: ProviderMeta


class InternalConversationTurnRequest(BaseModel):
    """
    Step 5C signed internal Node.js -> FastAPI conversation turn execution payload.
    Only accepts simulated mode and privacy-minimized bounded turn history.
    """

    model_config = ConfigDict(extra="forbid")

    correlationId: str = Field(..., min_length=4, max_length=128)
    executionMode: Literal["simulated"] = "simulated"
    callSessionId: str = Field(..., min_length=4, max_length=100)
    turnId: str = Field(..., min_length=4, max_length=120)
    turnIndex: int = Field(..., ge=1, le=50)
    studentMessage: str = Field(..., min_length=1, max_length=2000)
    language: CallLanguage
    conversationStage: ConversationStage = "greeting"
    studentFirstName: str | None = Field(default=None, max_length=80)
    qualificationHint: str | None = Field(default=None, max_length=160)
    recentHistory: list[ConversationHistoryTurn] = Field(default_factory=list, max_length=10)
    agentConfig: AgentConfigInput
    approvedKnowledge: list[ApprovedKnowledgeSnapshotItem] = Field(..., min_length=1)

    @field_validator("studentMessage")
    @classmethod
    def ensure_non_blank_internal_message(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("studentMessage cannot be blank.")
        return cleaned

    def to_turn_context(self) -> StudentTurnInputContext:
        return StudentTurnInputContext(
            callSessionId=self.callSessionId,
            turnId=self.turnId,
            turnIndex=self.turnIndex,
            studentMessage=self.studentMessage,
            language=self.language,
            conversationStage=self.conversationStage,
            studentFirstName=self.studentFirstName,
            qualificationHint=self.qualificationHint,
            recentHistory=self.recentHistory,
            agentConfig=self.agentConfig,
            approvedKnowledge=self.approvedKnowledge,
        )


class InternalConversationTurnResponse(BaseModel):
    """Step 5C internal turn execution response returned from FastAPI to Node.js control plane."""

    model_config = ConfigDict(extra="forbid")

    correlationId: str
    callSessionId: str
    executionMode: Literal["simulated"] = "simulated"
    isSimulated: Literal[True] = True
    liveCallingEnabled: Literal[False] = False
    recordingEnabled: Literal[False] = False
    llmEnabled: bool = False
    turnId: str
    turnIndex: int = Field(..., ge=1)
    assistantMessage: str
    detectedLanguage: DetectedLanguage
    conversationStage: ConversationStage
    citedKnowledgeIds: list[str] = Field(default_factory=list)
    optOutDetected: bool = False
    optOutConfidence: OptOutConfidence = "none"
    optOutReason: str | None = None
    ambiguousRefusal: bool = False
    requiresHumanHandover: bool = False
    handoverReason: str | None = None
    safetyFlags: list[str] = Field(default_factory=list)
    outcomeSummary: ConversationOutcomeSummary | None = None
    tokenUsage: TokenUsage = Field(default_factory=TokenUsage)
    providerMeta: ProviderMeta

    @classmethod
    def from_turn_response(
        cls,
        *,
        correlation_id: str,
        call_session_id: str,
        llm_enabled: bool,
        turn_response: ConversationTurnResponse,
    ) -> "InternalConversationTurnResponse":
        return cls(
            correlationId=correlation_id,
            callSessionId=call_session_id,
            llmEnabled=llm_enabled,
            **turn_response.model_dump(),
        )
