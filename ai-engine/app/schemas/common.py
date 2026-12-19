from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator


CallLanguage = Literal["ta", "en", "ta-en"]


class AgentComplianceGuardrailsInput(BaseModel):
    model_config = ConfigDict(extra="ignore")

    enforceDoNotCall: Literal[True] = True
    requireConsentVerification: Literal[True] = True
    honorOptOutImmediately: Literal[True] = True
    forbidUnapprovedFeesOrDiscounts: Literal[True] = True
    forbidPlacementGuarantees: Literal[True] = True


class AgentConfigInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    agentId: str = Field(..., min_length=1, max_length=80)
    agentVersion: int = Field(..., ge=1)
    name: str = Field(..., min_length=2, max_length=120)
    identity: str = Field(..., min_length=2, max_length=300)
    roleTitle: str = Field(default="Admissions Counsellor AI", max_length=120)
    personalityStyle: str = Field(default="Warm and clear", max_length=500)
    welcomeGreeting: str = Field(..., min_length=10, max_length=1000)
    primaryLanguage: CallLanguage
    supportedLanguages: list[CallLanguage] = Field(..., min_length=1)
    complianceGuardrails: AgentComplianceGuardrailsInput = Field(
        default_factory=AgentComplianceGuardrailsInput
    )

    @field_validator("supportedLanguages")
    @classmethod
    def ensure_primary_supported(cls, langs: list[CallLanguage], info) -> list[CallLanguage]:
        primary = info.data.get("primaryLanguage")
        if primary and primary not in langs:
            raise ValueError("supportedLanguages must include primaryLanguage.")
        return list(dict.fromkeys(langs))


class ApprovedKnowledgeSnapshotItem(BaseModel):
    """
    Immutable approved KnowledgeBase snapshot passed from Node.js.
    Carries knowledgeBaseId and seriesId only; does not define a canonical Course ID in Step 5A.
    """

    model_config = ConfigDict(extra="forbid")

    knowledgeBaseId: str = Field(..., min_length=1, max_length=80)
    seriesId: str = Field(..., min_length=1, max_length=80)
    version: int = Field(..., ge=1)
    type: Literal["course", "faq", "policy"]
    title: str = Field(..., min_length=2, max_length=160)
    summary: str = Field(default="", max_length=500)
    content: str = Field(..., min_length=5, max_length=10000)
    language: CallLanguage
    status: Literal["approved"] = "approved"


class ComplianceReadOnlyMetadata(BaseModel):
    """Read-only verification summary received from Node.js; Python never verifies consent."""

    model_config = ConfigDict(extra="forbid")

    consentVerifiedByNode: Literal[True] = True
    consentSource: str = Field(..., min_length=1, max_length=120)
    consentEvidenceRef: str = Field(..., min_length=1, max_length=255)
    maskedMobile: str = Field(..., min_length=4, max_length=32)


class HealthResponse(BaseModel):
    status: Literal["ok"]
    service: str
    version: str
    environment: str
    mode: Literal["simulated"]
    featureFlags: dict[str, Any]


class ReadinessResponse(BaseModel):
    ready: bool
    service: str
    adapter: dict[str, Any]
    simulation: dict[str, Any]
    featureFlags: dict[str, Any]
    securityBoundary: str


class ErrorBody(BaseModel):
    code: str
    message: str
    details: Any = None


class ErrorResponse(BaseModel):
    error: ErrorBody

