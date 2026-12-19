import math
import pytest
from pydantic import ValidationError

from app.speech import (
    MAX_AUDIO_BYTES,
    MAX_TTS_TEXT_LENGTH,
    SpeechSynthesisRequest,
    SpeechSynthesisResult,
    build_minimal_wav_bytes,
)


@pytest.mark.parametrize(
    "lang,sample_text",
    [
        ("ta", "வணக்கம், வெக்ரோ பயிற்சி மையத்திற்கு வரவேற்கிறோம்."),
        ("en", "Welcome to WeGrow admissions support."),
        ("ta-en", "Course fees evvalavu nu sollunga."),
        ("mixed", "Hello sir, Full Stack course கட்டணம் பற்றி சொல்லுங்கள்."),
    ],
)
def test_valid_multilingual_tts_requests_and_results(lang: str, sample_text: str):
    req = SpeechSynthesisRequest(
        request_id=f"req_tts_schema_{lang}",
        text=sample_text,
        language=lang,  # type: ignore[arg-type]
        voice_id="default",
        audio_format="wav",
        sample_rate=16000,
        channels=1,
        speaking_rate=1.0,
    )
    assert req.language == lang
    assert "textLength" in req.to_safe_log_dict()
    assert sample_text not in str(req.to_safe_log_dict())
    assert sample_text not in repr(req)

    wav = build_minimal_wav_bytes(sample_rate=16000, channels=1)
    res = SpeechSynthesisResult(
        request_id=req.request_id,
        audio_data=wav,
        audio_format="wav",
        sample_rate=16000,
        channels=1,
        duration_ms=400,
        language=req.language,
        voice_id=req.voice_id,
        provider="mock_tts",
    )
    assert res.language == lang
    assert "RIFF" not in repr(res)
    assert res.to_safe_log_dict()["payloadBytes"] == len(wav)


def test_tts_request_validation_bounds_and_forbidden_inputs():
    for bad_text in ("", "   ", "\n\t", "x" * (MAX_TTS_TEXT_LENGTH + 1)):
        with pytest.raises(ValidationError):
            SpeechSynthesisRequest(
                request_id="req_bad_text",
                text=bad_text,
                language="en",
            )

    with pytest.raises(ValidationError):
        SpeechSynthesisRequest(
            request_id="req_bad_lang",
            text="Valid text",
            language="unknown",  # type: ignore[arg-type]
        )

    for bad_rate in (0.49, 2.01, True, math.nan, math.inf, "fast"):
        with pytest.raises(ValidationError):
            SpeechSynthesisRequest(
                request_id="req_bad_rate",
                text="Valid text",
                language="en",
                speaking_rate=bad_rate,  # type: ignore[arg-type]
            )

    for bad_voice in ("", "a", "../bad", "bad voice spaces"):
        with pytest.raises(ValidationError):
            SpeechSynthesisRequest(
                request_id="req_bad_voice",
                text="Valid text",
                language="en",
                voice_id=bad_voice,
            )

    with pytest.raises(ValidationError):
        SpeechSynthesisRequest(
            request_id="req_bad_meta",
            text="Valid text",
            language="en",
            metadata={"api_key": "secret-token"},
        )


def test_tts_result_validation_bounds_and_metadata_safety():
    with pytest.raises(ValidationError):
        SpeechSynthesisResult(
            request_id="req_empty_audio",
            audio_data=b"",
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            duration_ms=100,
            language="en",
            voice_id="default",
            provider="mock_tts",
        )

    with pytest.raises(ValidationError):
        SpeechSynthesisResult(
            request_id="req_big_audio",
            audio_data=b"\x00" * (MAX_AUDIO_BYTES + 1),
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
            duration_ms=100,
            language="en",
            voice_id="default",
            provider="mock_tts",
        )

    with pytest.raises(ValidationError):
        SpeechSynthesisResult(
            request_id="req_bool_dur",
            audio_data=b"\x00\x01" * 20,
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
            duration_ms=True,  # type: ignore[arg-type]
            language="en",
            voice_id="default",
            provider="mock_tts",
        )
