from dataclasses import dataclass
from typing import Literal

from app.speech.audio_validation import validate_speech_recognition_request
from app.speech.exceptions import InvalidAudioError, SttProviderError, SttTimeoutError
from app.speech.schemas import (
    SpeechRecognitionRequest,
    SpeechRecognitionResult,
    SttDetectedLanguage,
    SttResultStatus,
)
from app.speech.stt.base import BaseSpeechToTextProvider
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.speech.mock_stt")

MockOutcomeType = Literal[
    "result",
    "no_speech",
    "low_confidence",
    "timeout",
    "provider_error",
    "invalid_input",
]


@dataclass(frozen=True)
class MockSttFixture:
    """Explicit test-controlled fixture definition for deterministic MockSTTProvider results."""

    transcript: str = ""
    detected_language: SttDetectedLanguage = "unknown"
    confidence: float | None = None
    is_final: bool = True
    status: SttResultStatus = "success"
    outcome: MockOutcomeType = "result"
    error_message: str = ""


DEFAULT_MOCK_STT_SCENARIOS: dict[str, MockSttFixture] = {
    "tamil": MockSttFixture(
        transcript="[TEST_FIXTURE_TA] வணக்கம், பயிற்சி கட்டணம் மற்றும் வகுப்பு நேரம் என்ன?",
        detected_language="ta",
        confidence=0.91,
        status="success",
        outcome="result",
    ),
    "english": MockSttFixture(
        transcript="[TEST_FIXTURE_EN] What are the fees and weekend batch timings?",
        detected_language="en",
        confidence=0.94,
        status="success",
        outcome="result",
    ),
    "tanglish": MockSttFixture(
        transcript="[TEST_FIXTURE_TANGLISH] Course fees evvalavu sir? Weekend batch irukka?",
        detected_language="ta-en",
        confidence=0.88,
        status="success",
        outcome="result",
    ),
    "tamil_fees": MockSttFixture(
        transcript="பயிற்சி கட்டணம் மற்றும் வகுப்பு நேரம் என்ன?",
        detected_language="ta",
        confidence=0.92,
        status="success",
        outcome="result",
    ),
    "english_fees": MockSttFixture(
        transcript="What are the course fees and weekend batch timings?",
        detected_language="en",
        confidence=0.95,
        status="success",
        outcome="result",
    ),
    "tanglish_fees": MockSttFixture(
        transcript="Course fees evvalavu sir? Weekend batch irukka?",
        detected_language="ta-en",
        confidence=0.89,
        status="success",
        outcome="result",
    ),
    "opt_out_en": MockSttFixture(
        transcript="Please stop calling me permanently.",
        detected_language="en",
        confidence=0.96,
        status="success",
        outcome="result",
    ),
    "opt_out_ta": MockSttFixture(
        transcript="இனிமேல் அழைக்க வேண்டாம்.",
        detected_language="ta",
        confidence=0.93,
        status="success",
        outcome="result",
    ),
    "opt_out_tanglish": MockSttFixture(
        transcript="Enakku ini call pannadhinga.",
        detected_language="ta-en",
        confidence=0.91,
        status="success",
        outcome="result",
    ),
    "ambiguous_refusal_en": MockSttFixture(
        transcript="I am busy right now, call me later.",
        detected_language="en",
        confidence=0.90,
        status="success",
        outcome="result",
    ),
    "ambiguous_refusal_ta": MockSttFixture(
        transcript="இப்போது வேண்டாம், பிறகு பார்க்கலாம்.",
        detected_language="ta",
        confidence=0.89,
        status="success",
        outcome="result",
    ),
    "ambiguous_refusal_tanglish": MockSttFixture(
        transcript="Ippothaikku venam, konjam busy-aa irukken.",
        detected_language="ta-en",
        confidence=0.87,
        status="success",
        outcome="result",
    ),
    "handover_en": MockSttFixture(
        transcript="Please connect me to a human counsellor for callback.",
        detected_language="en",
        confidence=0.94,
        status="success",
        outcome="result",
    ),
    "handover_ta": MockSttFixture(
        transcript="எனக்கு மனித ஆலோசகர் உதவி வேண்டும்.",
        detected_language="ta",
        confidence=0.91,
        status="success",
        outcome="result",
    ),
    "handover_tanglish": MockSttFixture(
        transcript="Enakku human counsellor callback venum.",
        detected_language="ta-en",
        confidence=0.90,
        status="success",
        outcome="result",
    ),
    "mixed": MockSttFixture(
        transcript="[TEST_FIXTURE_MIXED] Hello sir, Full Stack course கட்டணம் எவ்வளவு?",
        detected_language="mixed",
        confidence=0.85,
        status="success",
        outcome="result",
    ),
    "silence": MockSttFixture(
        transcript="",
        detected_language="unknown",
        confidence=0.0,
        status="no_speech",
        outcome="no_speech",
    ),
    "no_speech": MockSttFixture(
        transcript="",
        detected_language="unknown",
        confidence=0.0,
        status="no_speech",
        outcome="no_speech",
    ),
    "low_confidence": MockSttFixture(
        transcript="[TEST_FIXTURE_LOW_CONF] Can you clarify course fee details?",
        detected_language="en",
        confidence=0.31,
        status="low_confidence",
        outcome="low_confidence",
    ),
    "timeout": MockSttFixture(
        outcome="timeout",
        error_message="Simulated mock STT timeout.",
    ),
    "provider_error": MockSttFixture(
        outcome="provider_error",
        error_message="Simulated mock STT provider failure.",
    ),
    "invalid_input": MockSttFixture(
        outcome="invalid_input",
        error_message="Audio input rejected as invalid or unsupported by mock STT fixture.",
    ),
}


class MockSTTProvider(BaseSpeechToTextProvider):
    """
    Deterministic offline MockSTTProvider for Step 6A testing only.

    Guarantees:
    - Makes zero network requests and requires no API keys or external SDKs.
    - Performs no real speech recognition or random transcript synthesis.
    - Never logs raw audio bytes or full transcript content.
    - Returns deterministic responses for repeated identical request inputs (stateless lookup; does not enforce persistent idempotency across conflicting payloads).
    """

    def __init__(
        self,
        *,
        fixtures: dict[str, MockSttFixture] | None = None,
        scenarios: dict[str, MockSttFixture] | None = None,
    ) -> None:
        self._request_fixtures: dict[str, MockSttFixture] = dict(fixtures or {})
        self._scenarios: dict[str, MockSttFixture] = {
            **DEFAULT_MOCK_STT_SCENARIOS,
            **(scenarios or {}),
        }

    @property
    def provider_name(self) -> str:
        return "mock_stt"

    def _select_fixture(self, request: SpeechRecognitionRequest) -> MockSttFixture:
        if request.request_id in self._request_fixtures:
            return self._request_fixtures[request.request_id]

        scenario_key = str(request.metadata.get("mock_scenario", "")).strip().lower()
        if scenario_key:
            if scenario_key not in self._scenarios:
                raise InvalidAudioError(
                    f"Unknown mock STT scenario '{scenario_key}'.",
                    details={"requestId": request.request_id},
                )
            return self._scenarios[scenario_key]

        hint_to_scenario = {
            "ta": "tamil",
            "en": "english",
            "ta-en": "tanglish",
            "mixed": "mixed",
            "unknown": "no_speech",
        }
        mapped = hint_to_scenario.get(request.language_hint or "", "")
        if mapped and mapped in self._scenarios:
            return self._scenarios[mapped]

        raise SttProviderError(
            "MockSTTProvider requires an injected fixture or explicit 'mock_scenario' metadata.",
            details={"requestId": request.request_id},
        )

    async def transcribe(self, request: SpeechRecognitionRequest) -> SpeechRecognitionResult:
        validation = validate_speech_recognition_request(request)
        fixture = self._select_fixture(request)

        if fixture.outcome == "timeout":
            logger.warning(
                "Mock STT simulated timeout",
                extra={
                    "details": {
                        "requestId": request.request_id,
                        "provider": self.provider_name,
                        "validationOutcome": "passed",
                        "status": "timeout",
                    }
                },
            )
            raise SttTimeoutError(
                fixture.error_message or "Simulated mock STT provider timeout.",
                details={"requestId": request.request_id, "provider": self.provider_name},
            )

        if fixture.outcome == "provider_error":
            raise SttProviderError(
                fixture.error_message or "Simulated mock STT provider failure.",
                details={"requestId": request.request_id, "provider": self.provider_name},
            )

        if fixture.outcome == "invalid_input":
            raise InvalidAudioError(
                fixture.error_message or "Audio input rejected by mock STT fixture.",
                details={"requestId": request.request_id},
            )

        result = SpeechRecognitionResult(
            request_id=request.request_id,
            transcript=fixture.transcript if fixture.outcome != "no_speech" else "",
            detected_language=fixture.detected_language,
            confidence=fixture.confidence,
            is_final=fixture.is_final,
            provider=self.provider_name,
            status=fixture.status,
            metadata={
                "simulated": True,
                "mockFixture": True,
                "confidenceComparableAcrossProviders": False,
                "validatedBytes": validation.payload_bytes,
            },
        )

        logger.info(
            "Mock STT transcription completed",
            extra={
                "details": {
                    **result.to_safe_log_dict(),
                    "validationOutcome": "passed",
                }
            },
        )
        return result
