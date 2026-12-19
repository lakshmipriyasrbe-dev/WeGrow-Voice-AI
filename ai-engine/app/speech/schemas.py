import math
import re
from typing import Any, Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.utils.privacy import sanitize_log_payload

AudioFormat = Literal["wav", "pcm16", "ogg"]
SttLanguageHint = Literal["ta", "en", "ta-en", "mixed", "unknown"]
SttDetectedLanguage = Literal["ta", "en", "ta-en", "mixed", "unknown"]
SttResultStatus = Literal["success", "no_speech", "low_confidence", "partial"]

ALLOWED_AUDIO_FORMATS: tuple[str, ...] = ("wav", "pcm16", "ogg")
ALLOWED_SAMPLE_RATES: tuple[int, ...] = (8000, 16000, 22050, 24000, 44100, 48000)
ALLOWED_CHANNELS: tuple[int, ...] = (1, 2)
MAX_AUDIO_BYTES: int = 1024 * 1024  # 1 MiB conservative cap for Step 6A mock-first synchronous payloads

REQUEST_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{2,79}$")
PROVIDER_NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_.-]{1,63}$")
FORBIDDEN_METADATA_KEY_PATTERN = re.compile(
    r"(raw_?audio|audio_?bytes|payload_?bytes_?raw|api_?key|secret|token|password|mobile|phone)",
    re.IGNORECASE,
)


class SpeechRecognitionRequest(BaseModel):
    """
    Provider-independent speech-to-text recognition input contract.

    Security & Privacy:
    - `audio_data` uses `repr=False` so standard repr/trace formatting never prints raw bytes.
    - No persistent audio-storage URI or recording path is permitted in Step 6A.
    - `language_hint` is strictly a caller hint and must never be treated as verified output.
    """

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    audio_data: bytes = Field(..., repr=False)
    audio_format: AudioFormat
    sample_rate: int = Field(..., ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    language_hint: SttLanguageHint | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("request_id")
    @classmethod
    def validate_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "request_id must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("sample_rate", mode="before")
    @classmethod
    def validate_sample_rate(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("sample_rate must be an integer in allowed PCM rates.")
        if value not in ALLOWED_SAMPLE_RATES:
            raise ValueError(f"sample_rate must be one of {ALLOWED_SAMPLE_RATES}.")
        return value

    @field_validator("channels", mode="before")
    @classmethod
    def validate_channels(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("channels must be an integer (1 or 2).")
        if value not in ALLOWED_CHANNELS:
            raise ValueError(f"channels must be one of {ALLOWED_CHANNELS}.")
        return value

    @field_validator("audio_data")
    @classmethod
    def validate_audio_data_bounds(cls, value: bytes) -> bytes:
        if not isinstance(value, (bytes, bytearray)):
            raise ValueError("audio_data must be raw bytes.")
        raw = bytes(value)
        if len(raw) == 0:
            raise ValueError("audio_data must not be empty.")
        if len(raw) > MAX_AUDIO_BYTES:
            raise ValueError(f"audio_data exceeds maximum size of {MAX_AUDIO_BYTES} bytes.")
        return raw

    @field_validator("metadata")
    @classmethod
    def validate_metadata(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(value) > 20:
            raise ValueError("metadata supports at most 20 keys.")
        for key in value.keys():
            if FORBIDDEN_METADATA_KEY_PATTERN.search(str(key)):
                raise ValueError(f"Forbidden metadata key '{key}' is not permitted.")
        return sanitize_log_payload(value)

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe operational logging metadata without raw audio or transcripts."""
        return {
            "requestId": self.request_id,
            "audioFormat": self.audio_format,
            "sampleRate": self.sample_rate,
            "channels": self.channels,
            "payloadBytes": len(self.audio_data),
            "languageHint": self.language_hint,
        }


class SpeechRecognitionResult(BaseModel):
    """
    Provider-independent speech-to-text recognition result contract.

    Notes:
    - `detected_language` reflects the STT provider output (including `'unknown'` or `'mixed'`),
      distinct from any caller-supplied `language_hint`.
    - `confidence` (0.0..1.0) is an optional provider-specific heuristic and is NOT comparable
      across different STT providers.
    - `is_final` and optional `sequence_number` keep the schema extensible for streaming STT.
    """

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    transcript: str = Field(default="", max_length=5000)
    detected_language: SttDetectedLanguage
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    is_final: bool = True
    provider: str = Field(..., min_length=2, max_length=64)
    status: SttResultStatus = "success"
    sequence_number: int | None = Field(default=None, ge=0)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("request_id")
    @classmethod
    def validate_result_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "request_id must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("provider")
    @classmethod
    def validate_provider_name(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not PROVIDER_NAME_PATTERN.match(cleaned):
            raise ValueError("provider must match ^[a-z0-9][a-z0-9_.-]{1,63}$.")
        return cleaned

    @field_validator("confidence")
    @classmethod
    def validate_confidence_finite(cls, value: float | None) -> float | None:
        if value is not None and not math.isfinite(value):
            raise ValueError("confidence must be a finite number between 0.0 and 1.0.")
        return value

    @field_validator("metadata")
    @classmethod
    def validate_result_metadata(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(value) > 20:
            raise ValueError("metadata supports at most 20 keys.")
        return sanitize_log_payload(value)

    @model_validator(mode="after")
    def validate_status_consistency(self) -> "SpeechRecognitionResult":
        if self.status == "no_speech" and self.transcript.strip() != "":
            raise ValueError("transcript must be empty when status is 'no_speech'.")
        if self.status == "success" and self.is_final and self.transcript.strip() == "":
            raise ValueError("Final 'success' result requires a non-empty transcript.")
        return self

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe operational logging metadata without exposing transcript text."""
        return {
            "requestId": self.request_id,
            "provider": self.provider,
            "status": self.status,
            "detectedLanguage": self.detected_language,
            "isFinal": self.is_final,
            "hasTranscript": bool(self.transcript.strip()),
            "confidence": self.confidence,
        }



TtsLanguage = Literal["ta", "en", "ta-en", "mixed"]
TtsResultStatus = Literal["success", "partial"]

ALLOWED_TTS_LANGUAGES: tuple[str, ...] = ("ta", "en", "ta-en", "mixed")
MAX_TTS_TEXT_LENGTH: int = 2000
MAX_TTS_DURATION_MS: int = 120000
MIN_TTS_SPEAKING_RATE: float = 0.5
MAX_TTS_SPEAKING_RATE: float = 2.0
VOICE_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$")


class SpeechSynthesisRequest(BaseModel):
    """
    Provider-independent text-to-speech synthesis request contract.

    Privacy & Security:
    - `text` uses `repr=False` and is omitted from `to_safe_log_dict()` so student or admission
      prompts do not appear in ordinary operational logs.
    - No persistent recording path or live vendor credentials are permitted in Step 6B.
    """

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    text: str = Field(..., min_length=1, max_length=MAX_TTS_TEXT_LENGTH, repr=False)
    language: TtsLanguage
    voice_id: str = Field(default="default", min_length=2, max_length=64)
    audio_format: AudioFormat = "wav"
    sample_rate: int = Field(default=16000, ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    speaking_rate: float = Field(
        default=1.0, ge=MIN_TTS_SPEAKING_RATE, le=MAX_TTS_SPEAKING_RATE
    )
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("request_id")
    @classmethod
    def validate_tts_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "request_id must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("text")
    @classmethod
    def validate_synthesis_text(cls, value: str) -> str:
        if not isinstance(value, str):
            raise ValueError("text must be a string.")
        if value.strip() == "":
            raise ValueError("text must contain non-whitespace characters.")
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

    @field_validator("sample_rate", mode="before")
    @classmethod
    def validate_tts_sample_rate(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("sample_rate must be an integer in allowed PCM rates.")
        if value not in ALLOWED_SAMPLE_RATES:
            raise ValueError(f"sample_rate must be one of {ALLOWED_SAMPLE_RATES}.")
        return value

    @field_validator("channels", mode="before")
    @classmethod
    def validate_tts_channels(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("channels must be an integer (1 or 2).")
        if value not in ALLOWED_CHANNELS:
            raise ValueError(f"channels must be one of {ALLOWED_CHANNELS}.")
        return value

    @field_validator("speaking_rate", mode="before")
    @classmethod
    def validate_speaking_rate(cls, value: Any) -> float:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("speaking_rate must be a numeric factor between 0.5 and 2.0.")
        rate = float(value)
        if not math.isfinite(rate) or rate < MIN_TTS_SPEAKING_RATE or rate > MAX_TTS_SPEAKING_RATE:
            raise ValueError("speaking_rate must be finite and within [0.5, 2.0].")
        return rate

    @field_validator("metadata")
    @classmethod
    def validate_tts_request_metadata(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(value) > 20:
            raise ValueError("metadata supports at most 20 keys.")
        for key in value.keys():
            if FORBIDDEN_METADATA_KEY_PATTERN.search(str(key)):
                raise ValueError(f"Forbidden metadata key '{key}' is not permitted.")
        return sanitize_log_payload(value)

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe operational logging metadata without input text or PII."""
        return {
            "requestId": self.request_id,
            "language": self.language,
            "voiceId": self.voice_id,
            "audioFormat": self.audio_format,
            "sampleRate": self.sample_rate,
            "channels": self.channels,
            "speakingRate": self.speaking_rate,
            "textLength": len(self.text),
        }


class SpeechSynthesisResult(BaseModel):
    """
    Provider-independent text-to-speech synthesis result contract.

    Security & Privacy:
    - `audio_data` uses `repr=False` and is bounded by MAX_AUDIO_BYTES.
    - No filesystem audio persistence is performed; buffers are transient in-memory payloads.
    - Extensible for chunked streaming TTS via `is_final` and optional `sequence_number`.
    """

    model_config = ConfigDict(extra="forbid")

    request_id: str = Field(..., min_length=3, max_length=80)
    audio_data: bytes = Field(..., repr=False)
    audio_format: AudioFormat
    sample_rate: int = Field(..., ge=8000, le=48000)
    channels: int = Field(default=1, ge=1, le=2)
    duration_ms: int = Field(..., ge=0, le=MAX_TTS_DURATION_MS)
    language: TtsLanguage
    voice_id: str = Field(..., min_length=2, max_length=64)
    is_final: bool = True
    sequence_number: int | None = Field(default=None, ge=0)
    provider: str = Field(..., min_length=2, max_length=64)
    status: TtsResultStatus = "success"
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("request_id")
    @classmethod
    def validate_tts_result_request_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not REQUEST_ID_PATTERN.match(cleaned):
            raise ValueError(
                "request_id must be 3-80 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("audio_data")
    @classmethod
    def validate_tts_audio_data(cls, value: bytes) -> bytes:
        if not isinstance(value, (bytes, bytearray)):
            raise ValueError("audio_data must be raw bytes.")
        raw = bytes(value)
        if len(raw) == 0:
            raise ValueError("audio_data must not be empty.")
        if len(raw) > MAX_AUDIO_BYTES:
            raise ValueError(f"audio_data exceeds maximum size of {MAX_AUDIO_BYTES} bytes.")
        return raw

    @field_validator("sample_rate", mode="before")
    @classmethod
    def validate_tts_result_sample_rate(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("sample_rate must be an integer in allowed PCM rates.")
        if value not in ALLOWED_SAMPLE_RATES:
            raise ValueError(f"sample_rate must be one of {ALLOWED_SAMPLE_RATES}.")
        return value

    @field_validator("channels", mode="before")
    @classmethod
    def validate_tts_result_channels(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("channels must be an integer (1 or 2).")
        if value not in ALLOWED_CHANNELS:
            raise ValueError(f"channels must be one of {ALLOWED_CHANNELS}.")
        return value

    @field_validator("duration_ms", mode="before")
    @classmethod
    def validate_duration_ms(cls, value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError("duration_ms must be a non-negative integer.")
        return value

    @field_validator("voice_id")
    @classmethod
    def validate_tts_result_voice_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not VOICE_ID_PATTERN.match(cleaned):
            raise ValueError(
                "voice_id must be 2-64 characters of [A-Za-z0-9_.:-] starting with alphanumeric."
            )
        return cleaned

    @field_validator("provider")
    @classmethod
    def validate_tts_provider_name(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if not PROVIDER_NAME_PATTERN.match(cleaned):
            raise ValueError("provider must match ^[a-z0-9][a-z0-9_.-]{1,63}$.")
        return cleaned

    @field_validator("metadata")
    @classmethod
    def validate_tts_result_metadata(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(value) > 20:
            raise ValueError("metadata supports at most 20 keys.")
        for key in value.keys():
            if FORBIDDEN_METADATA_KEY_PATTERN.search(str(key)):
                raise ValueError(f"Forbidden metadata key '{key}' is not permitted.")
        return sanitize_log_payload(value)

    def to_safe_log_dict(self) -> dict[str, Any]:
        """Returns safe operational logging metadata without raw audio bytes."""
        return {
            "requestId": self.request_id,
            "provider": self.provider,
            "language": self.language,
            "voiceId": self.voice_id,
            "audioFormat": self.audio_format,
            "sampleRate": self.sample_rate,
            "channels": self.channels,
            "payloadBytes": len(self.audio_data),
            "durationMs": self.duration_ms,
            "status": self.status,
            "isFinal": self.is_final,
        }
