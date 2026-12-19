import math
import pytest
from pydantic import ValidationError

from app.speech.schemas import (
    MAX_AUDIO_BYTES,
    SpeechRecognitionRequest,
    SpeechRecognitionResult,
)


@pytest.mark.parametrize(
    "lang,transcript",
    [
        ("ta", "வணக்கம், பயிற்சி கட்டணம் எவ்வளவு?"),
        ("en", "What is the tuition fee?"),
        ("ta-en", "Course fees evvalavu sir?"),
        ("mixed", "Hello sir, Full Stack கட்டணம் என்ன?"),
    ],
)
def test_valid_multilingual_speech_results(lang: str, transcript: str):
    result = SpeechRecognitionResult(
        request_id=f"req_lang_{lang}",
        transcript=transcript,
        detected_language=lang,  # type: ignore[arg-type]
        confidence=0.87,
        is_final=True,
        provider="mock_stt",
        status="success",
    )
    assert result.detected_language == lang
    assert result.transcript == transcript
    safe_log = result.to_safe_log_dict()
    assert transcript not in str(safe_log)
    assert safe_log["hasTranscript"] is True


def test_unknown_language_and_hint_independence():
    req = SpeechRecognitionRequest(
        request_id="req_hint_diff_01",
        audio_data=b"\x01\x02" * 40,
        audio_format="pcm16",
        sample_rate=16000,
        channels=1,
        language_hint="en",
    )
    res = SpeechRecognitionResult(
        request_id=req.request_id,
        transcript="",
        detected_language="unknown",
        confidence=None,
        is_final=True,
        provider="mock_stt",
        status="no_speech",
    )
    assert req.language_hint == "en"
    assert res.detected_language == "unknown"
    assert res.status == "no_speech"


def test_invalid_language_confidence_missing_fields_and_request_ids():
    with pytest.raises(ValidationError):
        SpeechRecognitionResult(
            request_id="req_bad_lang",
            transcript="Hello",
            detected_language="fr",  # type: ignore[arg-type]
            provider="mock_stt",
        )

    for bad_conf in (-0.01, 1.01, math.nan, math.inf):
        with pytest.raises(ValidationError):
            SpeechRecognitionResult(
                request_id="req_bad_conf",
                transcript="Hello",
                detected_language="en",
                confidence=bad_conf,
                provider="mock_stt",
            )

    with pytest.raises(ValidationError):
        SpeechRecognitionResult(  # type: ignore[call-arg]
            request_id="req_missing_provider",
            transcript="Hello",
            detected_language="en",
        )

    for bad_id in ("", " ", "ab", "../escape", "bad id with spaces"):
        with pytest.raises(ValidationError):
            SpeechRecognitionRequest(
                request_id=bad_id,
                audio_data=b"\x00\x01" * 20,
                audio_format="pcm16",
                sample_rate=16000,
                channels=1,
            )


def test_request_repr_and_log_helpers_never_expose_raw_audio_bytes():
    secret_marker = b"SENSITIVE_AUDIO_MARKER_9876543210"
    req = SpeechRecognitionRequest(
        request_id="req_privacy_01",
        audio_data=secret_marker * 4,
        audio_format="pcm16",
        sample_rate=16000,
        channels=1,
        language_hint="ta-en",
    )
    assert "SENSITIVE_AUDIO_MARKER" not in repr(req)
    assert "SENSITIVE_AUDIO_MARKER" not in str(req.to_safe_log_dict())

    with pytest.raises(ValidationError):
        SpeechRecognitionRequest(
            request_id="req_too_big",
            audio_data=b"\x00" * (MAX_AUDIO_BYTES + 1),
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
        )

    with pytest.raises(ValidationError):
        SpeechRecognitionRequest(
            request_id="req_bad_meta",
            audio_data=b"\x00\x01" * 10,
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
            metadata={"api_key": "sk-test-secret"},
        )
