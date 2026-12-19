import base64
import binascii
import hashlib
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem, CallLanguage
from app.schemas.conversation import (
    ConversationHistoryTurn,
    ConversationOutcomeSummary,
    ConversationStage,
    DetectedLanguage,
    OptOutConfidence,
    ProviderMeta,
    TokenUsage,
)
from app.speech.exceptions import AudioTooLargeError, EmptyAudioError, InvalidAudioError
from app.speech.pipeline_schemas import (
    MAX_PIPELINE_STUDENT_MESSAGE_LENGTH,
    SimulatedMediaInput,
    SimulatedSpeechTurnRequest,
    SimulatedSpeechTurnResult,
    SpeechPipelineMetadata,
    TrustedConversationContext,
    _validate_pipeline_metadata_dict,
)
from app.speech.schemas import (
    ALLOWED_CHANNELS,
    ALLOWED_SAMPLE_RATES,
    MAX_AUDIO_BYTES,
    MAX_TTS_DURATION_MS,
    MAX_TTS_SPEAKING_RATE,
    MIN_TTS_SPEAKING_RATE,
    REQUEST_ID_PATTERN,
    VOICE_ID_PATTERN,
    AudioFormat,
    SttDetectedLanguage,
    SttLanguageHint,
    SttResultStatus,
    TtsLanguage,
    TtsResultStatus,
)

# Exact Base64 character ceiling for MAX_AUDIO_BYTES = 1 MiB (1,048,576 bytes): ceil(1048576 / 3) * 4
MAX_AUDIO_BASE64_LENGTH: int = ((MAX_AUDIO_BYTES + 2) // 3) * 4


class InternalSpeechTurnRequest(BaseModel):
    """
    Step 6D Stage 1 HMAC-authenticated Node.js -> FastAPI speech-turn request schema.

    Security & Trust Boundary:
    - Enforces `executionMode == 'simulated'` and `extra='forbid'`.
    - Carries `audioDataBase64` bounded before Base64 decoding (`MAX_AUDIO_BASE64_LENGTH`)
      and strictly maps into Step 6C's separated `SimulatedMediaInput` and
      `TrustedConversationContext`.
    - Never accepted from public/external callers; requires `require_internal_hmac_auth`.
    """

    model_config = ConfigDict(extra="forbid")

    correlationId: str = Field(..., min_length=4, max_length=128)
    executionMode: Literal["simulated"] = "simulated"
    callSessionId: str = Field(..., min_length=4, max_length=100)
    turnId: str = Field(..., min_length=4, max_length=120)
    turnIndex: int = Field(..., ge=1, le=50)
    requestId: str = Field(..., min_length=3, max_length=80)

    # Media fields
    audioDataBase64: str = Field(
        ..., min_length=4, max_length=MAX_AUDIO_BASE64_LENGTH, repr=False
    )
    audioFormat: AudioFormat
    sampleRate: int = Field(..., ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    languageHint: SttLanguageHint | None = None
    outputAudioFormat: AudioFormat = "wav"
    outputSampleRate: int = Field(default=16000, ge=8000, le=48000)
    outputChannels: int = Field(default=1, ge=1, le=2)
    voiceId: str = Field(default="default", min_length=2, max_length=64)
    speakingRate: float = Field(
        default=1.0, ge=MIN_TTS_SPEAKING_RATE, le=MAX_TTS_SPEAKING_RATE
    )
    sttMetadata: dict[str, Any] = Field(default_factory=dict)
    ttsMetadata: dict[str, Any] = Field(default_factory=dict)

    # Trusted server context from Node.js control plane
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

    @field_validator("requestId")
    @classmethod
    def validate_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "requestId must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("sampleRate", "outputSampleRate", mode="before")
    @classmethod
    def validate_sample_rates(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("sampleRate must be an integer in allowed PCM rates.")
        if value not in ALLOWED_SAMPLE_RATES:
            raise ValueError(f"sampleRate must be one of {ALLOWED_SAMPLE_RATES}.")
        return value

    @field_validator("channels", "outputChannels", mode="before")
    @classmethod
    def validate_channel_counts(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("channels must be an integer (1 or 2).")
        if value not in ALLOWED_CHANNELS:
            raise ValueError(f"channels must be one of {ALLOWED_CHANNELS}.")
        return value

    @field_validator("voiceId")
    @classmethod
    def validate_voice_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not VOICE_ID_PATTERN.match(cleaned):
            raise ValueError(
                "voiceId must be 2-64 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("sttMetadata", "ttsMetadata")
    @classmethod
    def validate_metadata_dicts(cls, value: dict[str, Any]) -> dict[str, Any]:
        return _validate_pipeline_metadata_dict(value)

    def decode_and_build_pipeline_request(self) -> tuple[SimulatedSpeechTurnRequest, str]:
        """
        Decodes `audioDataBase64` safely in memory without leaking Base64 or raw audio in errors,
        enforces exact `1..MAX_AUDIO_BYTES` ceiling, and constructs `SimulatedSpeechTurnRequest`.
        Returns `(pipeline_request, input_audio_sha256)`.
        """
        cleaned_b64 = "".join(self.audioDataBase64.split())
        if not cleaned_b64:
            raise EmptyAudioError("Decoded audio payload must not be empty.")
        if len(cleaned_b64) > MAX_AUDIO_BASE64_LENGTH:
            raise AudioTooLargeError(
                f"Encoded audio payload exceeds maximum ceiling for {MAX_AUDIO_BYTES} bytes.",
                details={"maxBytes": MAX_AUDIO_BYTES},
            )

        try:
            raw_audio = base64.b64decode(cleaned_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise InvalidAudioError(
                "audioDataBase64 is not valid strict Base64-encoded audio.",
                details={"requestId": self.requestId},
            ) from exc

        if len(raw_audio) == 0:
            raise EmptyAudioError("Decoded audio payload must not be empty.")
        if len(raw_audio) > MAX_AUDIO_BYTES:
            raise AudioTooLargeError(
                f"Decoded audio payload exceeds maximum limit of {MAX_AUDIO_BYTES} bytes.",
                details={"maxBytes": MAX_AUDIO_BYTES},
            )

        input_sha256 = hashlib.sha256(raw_audio).hexdigest()
        media = SimulatedMediaInput(
            request_id=self.requestId,
            audio_data=raw_audio,
            audio_format=self.audioFormat,
            sample_rate=self.sampleRate,
            channels=self.channels,
            language_hint=self.languageHint,
            output_audio_format=self.outputAudioFormat,
            output_sample_rate=self.outputSampleRate,
            output_channels=self.outputChannels,
            voice_id=self.voiceId,
            speaking_rate=self.speakingRate,
            metadata=self.sttMetadata,
            tts_metadata=self.ttsMetadata,
        )
        trusted = TrustedConversationContext(
            callSessionId=self.callSessionId,
            turnId=self.turnId,
            turnIndex=self.turnIndex,
            language=self.language,
            conversationStage=self.conversationStage,
            studentFirstName=self.studentFirstName,
            qualificationHint=self.qualificationHint,
            recentHistory=self.recentHistory,
            agentConfig=self.agentConfig,
            approvedKnowledge=self.approvedKnowledge,
        )
        return SimulatedSpeechTurnRequest(media=media, trusted_context=trusted), input_sha256


class InternalSpeechSttSummaryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    requestId: str
    provider: str
    status: SttResultStatus
    detectedLanguage: SttDetectedLanguage
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    transcript: str = Field(..., min_length=1, max_length=MAX_PIPELINE_STUDENT_MESSAGE_LENGTH, repr=False)
    transcriptLength: int = Field(..., ge=1, le=MAX_PIPELINE_STUDENT_MESSAGE_LENGTH)
    inputAudioBytes: int = Field(..., ge=1, le=MAX_AUDIO_BYTES)
    inputAudioSha256: str = Field(..., min_length=64, max_length=64)
    inputDurationMs: int | None = Field(default=None, ge=0)
    durationValidated: bool
    isFinal: bool = True


class InternalSpeechTtsResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    requestId: str
    provider: str
    language: TtsLanguage
    voiceId: str
    audioFormat: AudioFormat
    sampleRate: int
    channels: int
    durationMs: int = Field(..., ge=0, le=MAX_TTS_DURATION_MS)
    outputAudioBytes: int = Field(..., ge=1, le=MAX_AUDIO_BYTES)
    outputAudioBase64: str = Field(..., min_length=4, max_length=MAX_AUDIO_BASE64_LENGTH, repr=False)
    status: TtsResultStatus
    isFinal: bool = True
    metadata: dict[str, Any] = Field(default_factory=dict)


class InternalSpeechTurnResponse(BaseModel):
    """Step 6D Stage 1 response contract returned from FastAPI to Node.js control plane."""

    model_config = ConfigDict(extra="forbid")

    correlationId: str
    callSessionId: str
    executionMode: Literal["simulated"] = "simulated"
    isSimulated: Literal[True] = True
    liveCallingEnabled: Literal[False] = False
    recordingEnabled: Literal[False] = False
    sttEnabled: Literal[False] = False
    ttsEnabled: Literal[False] = False
    llmEnabled: bool = False
    turnId: str
    turnIndex: int = Field(..., ge=1)

    stt: InternalSpeechSttSummaryResponse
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
    tts: InternalSpeechTtsResponse
    pipelineMeta: SpeechPipelineMetadata

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Excludes transcripts, assistant text, and Base64 audio bytes from logs."""
        return {
            "correlationId": self.correlationId,
            "callSessionId": self.callSessionId,
            "turnId": self.turnId,
            "turnIndex": self.turnIndex,
            "sttProvider": self.stt.provider,
            "inputAudioBytes": self.stt.inputAudioBytes,
            "durationValidated": self.stt.durationValidated,
            "conversationStage": self.conversationStage,
            "optOutDetected": self.optOutDetected,
            "requiresHumanHandover": self.requiresHumanHandover,
            "ttsProvider": self.tts.provider,
            "outputAudioBytes": self.tts.outputAudioBytes,
            "outputAudioSha256": self.pipelineMeta.output_audio_sha256,
        }

    @classmethod
    def from_pipeline_result(
        cls,
        *,
        correlation_id: str,
        call_session_id: str,
        llm_enabled: bool,
        input_audio_sha256: str,
        result: SimulatedSpeechTurnResult,
    ) -> "InternalSpeechTurnResponse":
        conv = result.conversation
        stt = result.stt
        tts = result.tts
        encoded_tts = base64.b64encode(tts.audio_data).decode("ascii")
        return cls(
            correlationId=correlation_id,
            callSessionId=call_session_id,
            llmEnabled=llm_enabled,
            turnId=result.turnId,
            turnIndex=result.turnIndex,
            stt=InternalSpeechSttSummaryResponse(
                requestId=stt.request_id,
                provider=stt.provider,
                status=stt.status,
                detectedLanguage=stt.detected_language,
                confidence=stt.confidence,
                transcript=stt.transcript,
                transcriptLength=stt.transcript_length,
                inputAudioBytes=stt.input_audio_bytes,
                inputAudioSha256=input_audio_sha256,
                inputDurationMs=stt.input_duration_ms,
                durationValidated=stt.duration_validated,
                isFinal=stt.is_final,
            ),
            assistantMessage=conv.assistantMessage,
            detectedLanguage=conv.detectedLanguage,
            conversationStage=conv.conversationStage,
            citedKnowledgeIds=list(conv.citedKnowledgeIds),
            optOutDetected=conv.optOutDetected,
            optOutConfidence=conv.optOutConfidence,
            optOutReason=conv.optOutReason,
            ambiguousRefusal=conv.ambiguousRefusal,
            requiresHumanHandover=conv.requiresHumanHandover,
            handoverReason=conv.handoverReason,
            safetyFlags=list(conv.safetyFlags),
            outcomeSummary=conv.outcomeSummary,
            tokenUsage=conv.tokenUsage,
            providerMeta=conv.providerMeta,
            tts=InternalSpeechTtsResponse(
                requestId=tts.request_id,
                provider=tts.provider,
                language=tts.language,
                voiceId=tts.voice_id,
                audioFormat=tts.audio_format,
                sampleRate=tts.sample_rate,
                channels=tts.channels,
                durationMs=tts.duration_ms,
                outputAudioBytes=len(tts.audio_data),
                outputAudioBase64=encoded_tts,
                status=tts.status,
                isFinal=tts.is_final,
                metadata=dict(tts.metadata),
            ),
            pipelineMeta=result.pipeline_meta,
        )
