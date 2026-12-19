from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem, CallLanguage
from app.schemas.conversation import (
    ConversationHistoryTurn,
    ConversationStage,
    ConversationTurnResponse,
)
from app.speech.schemas import (
    ALLOWED_CHANNELS,
    ALLOWED_SAMPLE_RATES,
    FORBIDDEN_METADATA_KEY_PATTERN,
    MAX_AUDIO_BYTES,
    MAX_TTS_SPEAKING_RATE,
    MIN_TTS_SPEAKING_RATE,
    REQUEST_ID_PATTERN,
    VOICE_ID_PATTERN,
    AudioFormat,
    SpeechSynthesisResult,
    SttDetectedLanguage,
    SttLanguageHint,
    SttResultStatus,
)
from app.utils.privacy import sanitize_log_payload

MAX_PIPELINE_STUDENT_MESSAGE_LENGTH: int = 2000


def _validate_pipeline_metadata_dict(value: dict[str, Any]) -> dict[str, Any]:
    if len(value) > 20:
        raise ValueError("metadata supports at most 20 keys.")
    for key in value.keys():
        if FORBIDDEN_METADATA_KEY_PATTERN.search(str(key)):
            raise ValueError(f"Forbidden metadata key '{key}' is not permitted.")
    return sanitize_log_payload(value)


class SimulatedMediaInput(BaseModel):
    """
    Simulated caller/media input section of an internal Step 6C speech-turn request.

    Trust Boundary:
    - Logically separates caller-originated media payload and formatting options from
      trusted server conversation state (`TrustedConversationContext`).
    - `extra='forbid'` prevents agent config, knowledge snapshots, or session IDs from being
      smuggled through media payloads.
    - `audio_data` uses `repr=False` so standard repr output never prints raw audio bytes.
    """

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    audio_data: bytes = Field(..., repr=False)
    audio_format: AudioFormat
    sample_rate: int = Field(..., ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    language_hint: SttLanguageHint | None = None
    output_audio_format: AudioFormat = "wav"
    output_sample_rate: int = Field(default=16000, ge=8000, le=48000)
    output_channels: int = Field(default=1, ge=1, le=2)
    voice_id: str = Field(default="default", min_length=2, max_length=64)
    speaking_rate: float = Field(
        default=1.0, ge=MIN_TTS_SPEAKING_RATE, le=MAX_TTS_SPEAKING_RATE
    )
    metadata: dict[str, Any] = Field(default_factory=dict)
    tts_metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("request_id")
    @classmethod
    def validate_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "request_id must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("audio_data")
    @classmethod
    def validate_audio_data(cls, value: bytes) -> bytes:
        if not isinstance(value, (bytes, bytearray)):
            raise ValueError("audio_data must be raw bytes.")
        raw = bytes(value)
        if len(raw) == 0:
            raise ValueError("audio_data must not be empty.")
        if len(raw) > MAX_AUDIO_BYTES:
            raise ValueError(f"audio_data exceeds maximum size of {MAX_AUDIO_BYTES} bytes.")
        return raw

    @field_validator("sample_rate", "output_sample_rate", mode="before")
    @classmethod
    def validate_sample_rates(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("sample_rate must be an integer in allowed PCM rates.")
        if value not in ALLOWED_SAMPLE_RATES:
            raise ValueError(f"sample_rate must be one of {ALLOWED_SAMPLE_RATES}.")
        return value

    @field_validator("channels", "output_channels", mode="before")
    @classmethod
    def validate_channel_counts(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("channels must be an integer (1 or 2).")
        if value not in ALLOWED_CHANNELS:
            raise ValueError(f"channels must be one of {ALLOWED_CHANNELS}.")
        return value

    @field_validator("voice_id")
    @classmethod
    def validate_voice_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not VOICE_ID_PATTERN.match(cleaned):
            raise ValueError(
                "voice_id must be 2-64 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("metadata", "tts_metadata")
    @classmethod
    def validate_metadata_maps(cls, value: dict[str, Any]) -> dict[str, Any]:
        return _validate_pipeline_metadata_dict(value)

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe media summary without raw bytes or PII."""
        return {
            "requestId": self.request_id,
            "inputFormat": self.audio_format,
            "inputSampleRate": self.sample_rate,
            "inputChannels": self.channels,
            "inputBytes": len(self.audio_data),
            "languageHint": self.language_hint,
            "outputFormat": self.output_audio_format,
            "outputSampleRate": self.output_sample_rate,
            "outputChannels": self.output_channels,
            "voiceId": self.voice_id,
        }


class TrustedConversationContext(BaseModel):
    """
    Authoritative server-side conversation state supplied alongside simulated media.

    Trust Boundary:
    - Internal orchestration/test contract ONLY. Never exposed as a public client model.
    - Controlled Step 6C offline tests construct this locally; in future remote integration,
      Node.js must authenticate callers, verify session/consent ownership, load authoritative
      Agent/Knowledge snapshots from MongoDB, and HMAC-sign requests to Python.
    - This schema separation does NOT itself perform authentication or authorization.
    """

    model_config = ConfigDict(extra="forbid")

    callSessionId: str = Field(..., min_length=4, max_length=100)
    turnId: str = Field(..., min_length=4, max_length=100)
    turnIndex: int = Field(..., ge=1, le=50)
    language: CallLanguage
    conversationStage: ConversationStage = "greeting"
    studentFirstName: str | None = Field(default=None, max_length=80, repr=False)
    qualificationHint: str | None = Field(default=None, max_length=160, repr=False)
    recentHistory: list[ConversationHistoryTurn] = Field(
        default_factory=list, max_length=10, repr=False
    )
    agentConfig: AgentConfigInput
    approvedKnowledge: list[ApprovedKnowledgeSnapshotItem] = Field(
        ..., min_length=1, repr=False
    )


class SimulatedSpeechTurnRequest(BaseModel):
    """
    Internal Step 6C orchestration contract combining simulated media with separate trusted context.

    IMPORTANT:
    - Internal Python service/test contract only — NOT a public API DTO.
    - Untrusted `media` fields and authoritative `trusted_context` fields are kept structurally separate.
    """

    model_config = ConfigDict(extra="forbid")

    media: SimulatedMediaInput
    trusted_context: TrustedConversationContext

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe operational metadata without raw audio, transcripts, names, or KB content."""
        return {
            "callSessionId": self.trusted_context.callSessionId,
            "turnId": self.trusted_context.turnId,
            "turnIndex": self.trusted_context.turnIndex,
            "sessionLanguage": self.trusted_context.language,
            "agentId": self.trusted_context.agentConfig.agentId,
            "agentVersion": self.trusted_context.agentConfig.agentVersion,
            "knowledgeCount": len(self.trusted_context.approvedKnowledge),
            "historyCount": len(self.trusted_context.recentHistory),
            **self.media.to_safe_log_dict(),
        }


class SpeechPipelineSttSummary(BaseModel):
    """Sanitized summary of Step 6A STT output validated for Step 5 execution."""

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    provider: str = Field(..., min_length=2, max_length=64)
    status: SttResultStatus
    detected_language: SttDetectedLanguage
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    transcript_length: int = Field(..., ge=1, le=MAX_PIPELINE_STUDENT_MESSAGE_LENGTH)
    transcript: str = Field(
        ...,
        min_length=1,
        max_length=MAX_PIPELINE_STUDENT_MESSAGE_LENGTH,
        repr=False,
    )
    is_final: bool = True
    input_audio_bytes: int = Field(default=0, ge=0, le=MAX_AUDIO_BYTES)
    input_duration_ms: int | None = Field(default=None, ge=0)
    duration_validated: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Excludes transcript text while preserving diagnostic lengths and flags."""
        return {
            "requestId": self.request_id,
            "provider": self.provider,
            "status": self.status,
            "detectedLanguage": self.detected_language,
            "confidence": self.confidence,
            "transcriptLength": self.transcript_length,
            "inputAudioBytes": self.input_audio_bytes,
            "inputDurationMs": self.input_duration_ms,
            "durationValidated": self.duration_validated,
            "isFinal": self.is_final,
        }


class SpeechPipelineMetadata(BaseModel):
    """Execution telemetry and safety boundary metadata for a completed simulated speech turn."""

    model_config = ConfigDict(extra="forbid")

    execution_mode: Literal["offline_simulated"] = "offline_simulated"
    stt_provider: str = Field(..., min_length=2, max_length=64)
    llm_provider: str = Field(..., min_length=1, max_length=64)
    tts_provider: str = Field(..., min_length=2, max_length=64)
    stt_latency_ms: float = Field(..., ge=0.0)
    conversation_latency_ms: float = Field(..., ge=0.0)
    tts_latency_ms: float = Field(..., ge=0.0)
    total_latency_ms: float = Field(..., ge=0.0)
    output_audio_validated: bool = True
    output_audio_sha256: str = Field(..., min_length=64, max_length=64)
    tts_executed: bool = True


class SimulatedSpeechTurnResult(BaseModel):
    """Structured result emitted by SpeechConversationPipelineService after full STT -> Step 5 -> TTS flow."""

    model_config = ConfigDict(extra="forbid")

    callSessionId: str = Field(..., min_length=4, max_length=100)
    turnId: str = Field(..., min_length=4, max_length=100)
    turnIndex: int = Field(..., ge=1, le=50)
    stt: SpeechPipelineSttSummary
    conversation: ConversationTurnResponse
    tts: SpeechSynthesisResult
    pipeline_meta: SpeechPipelineMetadata

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns operational telemetry without audio bytes, transcripts, assistant replies, or KB content."""
        return {
            "callSessionId": self.callSessionId,
            "turnId": self.turnId,
            "turnIndex": self.turnIndex,
            "stt": self.stt.to_safe_log_dict(),
            "conversationStage": self.conversation.conversationStage,
            "detectedLanguage": self.conversation.detectedLanguage,
            "optOutDetected": self.conversation.optOutDetected,
            "ambiguousRefusal": self.conversation.ambiguousRefusal,
            "requiresHumanHandover": self.conversation.requiresHumanHandover,
            "citedKnowledgeCount": len(self.conversation.citedKnowledgeIds),
            "tts": self.tts.to_safe_log_dict(),
            "pipelineMeta": self.pipeline_meta.model_dump(),
        }
