from dataclasses import dataclass
import hashlib
import struct
from typing import Literal

from app.speech.audio_validation import build_minimal_wav_bytes, validate_audio_input
from app.speech.exceptions import (
    InvalidAudioError,
    InvalidTtsInputError,
    TtsProviderError,
    TtsTimeoutError,
    UnsupportedVoiceError,
)
from app.speech.schemas import (
    MAX_AUDIO_BYTES,
    MAX_TTS_DURATION_MS,
    SpeechSynthesisRequest,
    SpeechSynthesisResult,
    TtsResultStatus,
)
from app.speech.tts.base import BaseTextToSpeechProvider
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.speech.mock_tts")

DEFAULT_MOCK_TTS_VOICES: tuple[str, ...] = (
    "default",
    "wegrow_ta_female_mock",
    "wegrow_en_neutral_mock",
)

MockTtsOutcomeType = Literal[
    "result",
    "timeout",
    "provider_error",
    "invalid_output",
]


@dataclass(frozen=True)
class MockTtsFixture:
    """Explicit test-controlled fixture definition for deterministic MockTTSProvider results."""

    outcome: MockTtsOutcomeType = "result"
    status: TtsResultStatus = "success"
    is_final: bool = True
    error_message: str = ""
    override_audio_bytes: bytes | None = None


DEFAULT_MOCK_TTS_SCENARIOS: dict[str, MockTtsFixture] = {
    "default": MockTtsFixture(outcome="result", status="success"),
    "timeout": MockTtsFixture(
        outcome="timeout",
        error_message="Simulated mock TTS synthesis timeout.",
    ),
    "provider_error": MockTtsFixture(
        outcome="provider_error",
        error_message="Simulated mock TTS provider synthesis failure.",
    ),
    "invalid_output": MockTtsFixture(
        outcome="invalid_output",
        override_audio_bytes=b"CORRUPT_NOT_VALID_AUDIO_OUTPUT",
        error_message="Simulated mock TTS produced corrupt audio output.",
    ),
}


def _compute_duration_ms_from_sample_count(
    *,
    sample_count: int,
    sample_rate: int,
) -> int:
    """Computes rounded millisecond duration matching exact generated PCM sample frames."""
    return max(1, min(MAX_TTS_DURATION_MS, int(round((sample_count * 1000) / sample_rate))))


def _build_deterministic_pcm16_samples(
    *,
    request: SpeechSynthesisRequest,
    target_duration_ms: int,
    container_overhead_bytes: int,
) -> tuple[bytes, int]:
    """
    Generates deterministic synthetic 16-bit PCM byte frames (NOT actual speech audio)
    capped strictly within MAX_AUDIO_BYTES and returns `(pcm_bytes, actual_sample_count)`.
    """
    frame_size = 2 * request.channels
    max_samples = max(160, (MAX_AUDIO_BYTES - container_overhead_bytes) // frame_size)
    desired_samples = max(
        160,
        int(round((request.sample_rate * target_duration_ms) / 1000)),
    )
    actual_sample_count = min(desired_samples, max_samples)

    seed_digest = hashlib.sha256(
        f"{request.language}|{request.voice_id}|{request.text}".encode("utf-8")
    ).digest()
    amplitude = 100 + (seed_digest[0] % 200)
    pair = struct.pack("<h", amplitude) * request.channels
    return pair * actual_sample_count, actual_sample_count


def _build_structural_ogg_fixture_bytes(
    *,
    payload_hint: bytes,
    sample_rate: int,
    channels: int,
) -> bytes:
    """
    Builds a structural OGG ('OggS' page magic) test fixture buffer only.
    NOTE: Passing structural 'OggS' magic-header validation does NOT guarantee a decodable
    Ogg/Vorbis or Ogg/Opus bitstream, and reported duration_ms for OGG mock fixtures is only
    a synthetic estimate rather than a decoded container length.
    """
    header = struct.pack("<4sBBqIIIB", b"OggS", 0, 0x02, 0, 1, 0, 0, 1)
    seg_body = struct.pack("<8sBII", b"OpusHead", 1, channels, sample_rate)
    marker = hashlib.sha256(payload_hint).digest()[:16]
    body_bytes = seg_body + marker
    segment_table = bytes([min(255, len(body_bytes))])
    return header + segment_table + body_bytes


class MockTTSProvider(BaseTextToSpeechProvider):
    """
    Deterministic offline MockTTSProvider for Step 6B testing only.

    Guarantees:
    - Generates synthetic test byte fixtures only, NOT actual human speech audio.
    - Makes zero network requests and requires no API keys or external SDKs.
    - Never persists audio to disk or enables recording.
    - Never logs input prompt text or raw audio bytes.
    - Returns deterministic responses for repeated identical request inputs (stateless synthesis;
      does not claim enforced idempotency across conflicting payloads).
    """

    def __init__(
        self,
        *,
        supported_voices: tuple[str, ...] = DEFAULT_MOCK_TTS_VOICES,
        fixtures: dict[str, MockTtsFixture] | None = None,
        scenarios: dict[str, MockTtsFixture] | None = None,
    ) -> None:
        self._supported_voices = tuple(supported_voices)
        self._request_fixtures: dict[str, MockTtsFixture] = dict(fixtures or {})
        self._scenarios: dict[str, MockTtsFixture] = {
            **DEFAULT_MOCK_TTS_SCENARIOS,
            **(scenarios or {}),
        }

    @property
    def provider_name(self) -> str:
        return "mock_tts"

    @property
    def supported_voices(self) -> tuple[str, ...]:
        return self._supported_voices

    def _select_fixture(self, request: SpeechSynthesisRequest) -> MockTtsFixture:
        if request.request_id in self._request_fixtures:
            return self._request_fixtures[request.request_id]

        scenario_key = str(request.metadata.get("mock_scenario", "")).strip().lower()
        if scenario_key:
            if scenario_key not in self._scenarios:
                raise InvalidTtsInputError(
                    f"Unknown mock TTS scenario '{scenario_key}'.",
                    details={"requestId": request.request_id},
                )
            return self._scenarios[scenario_key]

        return self._scenarios["default"]

    def _estimate_target_duration_ms(self, request: SpeechSynthesisRequest) -> int:
        # Synthetic target duration estimate derived from text length and speaking rate.
        # For WAV/PCM16, final duration_ms is computed from the exact capped sample count.
        # For OGG structural fixtures (non-decodable), this value serves only as a synthetic estimate.
        base_ms = max(250, min(10000, len(request.text.strip()) * 45))
        scaled_ms = int(round(base_ms / request.speaking_rate))
        return max(100, min(MAX_TTS_DURATION_MS, scaled_ms))

    def _synthesize_synthetic_bytes(
        self,
        *,
        request: SpeechSynthesisRequest,
        target_duration_ms: int,
        fixture: MockTtsFixture,
    ) -> tuple[bytes, int, bool]:
        """Returns `(audio_bytes, reported_duration_ms, is_synthetic_duration_estimate)`."""
        if fixture.override_audio_bytes is not None:
            return fixture.override_audio_bytes, target_duration_ms, True

        container_overhead = 44 if request.audio_format == "wav" else 0
        pcm_samples, actual_sample_count = _build_deterministic_pcm16_samples(
            request=request,
            target_duration_ms=target_duration_ms,
            container_overhead_bytes=container_overhead,
        )

        if request.audio_format == "wav":
            wav_bytes = build_minimal_wav_bytes(
                pcm_samples=pcm_samples,
                sample_rate=request.sample_rate,
                channels=request.channels,
                bits_per_sample=16,
            )
            exact_duration_ms = _compute_duration_ms_from_sample_count(
                sample_count=actual_sample_count,
                sample_rate=request.sample_rate,
            )
            return wav_bytes, exact_duration_ms, False

        if request.audio_format == "pcm16":
            exact_duration_ms = _compute_duration_ms_from_sample_count(
                sample_count=actual_sample_count,
                sample_rate=request.sample_rate,
            )
            return pcm_samples, exact_duration_ms, False

        if request.audio_format == "ogg":
            ogg_bytes = _build_structural_ogg_fixture_bytes(
                payload_hint=pcm_samples[:64],
                sample_rate=request.sample_rate,
                channels=request.channels,
            )
            return ogg_bytes, target_duration_ms, True

        raise InvalidTtsInputError(
            f"Unsupported TTS audio format '{request.audio_format}'.",
            details={"requestId": request.request_id},
        )

    async def synthesize(self, request: SpeechSynthesisRequest) -> SpeechSynthesisResult:
        if not isinstance(request, SpeechSynthesisRequest):
            raise InvalidTtsInputError(
                "Expected a validated SpeechSynthesisRequest instance."
            )

        if request.voice_id not in self._supported_voices:
            raise UnsupportedVoiceError(
                f"Voice '{request.voice_id}' is not supported by provider '{self.provider_name}'.",
                details={
                    "requestId": request.request_id,
                    "voiceId": request.voice_id,
                    "supportedVoices": list(self._supported_voices),
                },
            )

        fixture = self._select_fixture(request)

        if fixture.outcome == "timeout":
            logger.warning(
                "Mock TTS simulated timeout",
                extra={
                    "details": {
                        "requestId": request.request_id,
                        "provider": self.provider_name,
                        "status": "timeout",
                    }
                },
            )
            raise TtsTimeoutError(
                fixture.error_message or "Simulated mock TTS synthesis timeout.",
                details={"requestId": request.request_id, "provider": self.provider_name},
            )

        if fixture.outcome == "provider_error":
            raise TtsProviderError(
                fixture.error_message or "Simulated mock TTS provider failure.",
                details={"requestId": request.request_id, "provider": self.provider_name},
            )

        target_duration_ms = self._estimate_target_duration_ms(request)
        audio_bytes, reported_duration_ms, is_synthetic_duration = self._synthesize_synthetic_bytes(
            request=request,
            target_duration_ms=target_duration_ms,
            fixture=fixture,
        )

        # Reuse Step 6A audio validator to enforce structural validity of synthesized output bytes.
        try:
            validated_meta = validate_audio_input(
                audio_data=audio_bytes,
                audio_format=request.audio_format,
                sample_rate=request.sample_rate,
                channels=request.channels,
            )
        except InvalidAudioError as exc:
            raise TtsProviderError(
                f"Synthesized audio output failed validation ({exc.code}).",
                details={
                    "requestId": request.request_id,
                    "provider": self.provider_name,
                    "validationErrorCode": exc.code,
                },
            ) from exc

        result = SpeechSynthesisResult(
            request_id=request.request_id,
            audio_data=audio_bytes,
            audio_format=request.audio_format,
            sample_rate=request.sample_rate,
            channels=request.channels,
            duration_ms=reported_duration_ms,
            language=request.language,
            voice_id=request.voice_id,
            is_final=fixture.is_final,
            provider=self.provider_name,
            status=fixture.status,
            metadata={
                "simulated": True,
                "syntheticMockAudio": True,
                "headerValidationOnly": True,
                "oggHeaderDoesNotGuaranteeCodecDecodable": request.audio_format == "ogg",
                "durationIsSyntheticEstimateOnly": is_synthetic_duration,
                "validatedBytes": validated_meta.payload_bytes,
            },
        )

        logger.info(
            "Mock TTS synthesis completed",
            extra={
                "details": {
                    **result.to_safe_log_dict(),
                    "validationOutcome": "passed",
                }
            },
        )
        return result
