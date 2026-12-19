import io
import logging
import socket
import pytest

from app.utils.logging import JsonRedactingFormatter

from app.config.settings import Settings
from app.speech.exceptions import (
    InvalidAudioError,
    NoSpeechDetectedError,
    SpeechError,
    SttProviderError,
    SttTimeoutError,
)
from app.speech.schemas import SpeechRecognitionRequest, SpeechRecognitionResult
from app.speech.stt import MockSTTProvider, MockSttFixture
from app.speech.audio_validation import build_minimal_wav_bytes


@pytest.mark.asyncio
async def test_mock_stt_tamil_english_tanglish_and_mixed_fixtures():
    provider = MockSTTProvider()
    audio = build_minimal_wav_bytes(sample_rate=16000, channels=1)

    ta_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_ta_01",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            language_hint="ta",
            metadata={"mock_scenario": "tamil"},
        )
    )
    assert ta_res.detected_language == "ta"
    assert "[TEST_FIXTURE_TA]" in ta_res.transcript
    assert ta_res.status == "success"

    en_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_en_01",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            language_hint="en",
            metadata={"mock_scenario": "english"},
        )
    )
    assert en_res.detected_language == "en"
    assert "[TEST_FIXTURE_EN]" in en_res.transcript
    assert en_res.status == "success"

    tanglish_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_tanglish_01",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            language_hint="ta-en",
            metadata={"mock_scenario": "tanglish"},
        )
    )
    assert tanglish_res.detected_language == "ta-en"
    assert "[TEST_FIXTURE_TANGLISH]" in tanglish_res.transcript
    assert tanglish_res.status == "success"

    mixed_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_mixed_01",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            language_hint="mixed",
            metadata={"mock_scenario": "mixed"},
        )
    )
    assert mixed_res.detected_language == "mixed"
    assert "[TEST_FIXTURE_MIXED]" in mixed_res.transcript
    assert mixed_res.status == "success"


@pytest.mark.asyncio
async def test_mock_stt_silence_low_confidence_timeout_and_errors():
    provider = MockSTTProvider(
        fixtures={
            "req_custom_low": MockSttFixture(
                transcript="[TEST_FIXTURE_LOW] Confirm timing",
                detected_language="en",
                confidence=0.29,
                status="low_confidence",
            )
        }
    )
    audio = build_minimal_wav_bytes(sample_rate=16000, channels=1)

    silence_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_silence_01",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            metadata={"mock_scenario": "silence"},
        )
    )
    assert isinstance(silence_res, SpeechRecognitionResult)
    assert silence_res.status == "no_speech"
    assert silence_res.transcript == ""
    assert silence_res.detected_language == "unknown"

    low_res = await provider.transcribe(
        SpeechRecognitionRequest(
            request_id="req_custom_low",
            audio_data=audio,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
        )
    )
    assert low_res.status == "low_confidence"
    assert low_res.confidence == 0.29
    assert low_res.metadata["confidenceComparableAcrossProviders"] is False

    with pytest.raises(SttTimeoutError) as timeout_exc:
        await provider.transcribe(
            SpeechRecognitionRequest(
                request_id="req_timeout_01",
                audio_data=audio,
                audio_format="wav",
                sample_rate=16000,
                channels=1,
                metadata={"mock_scenario": "timeout"},
            )
        )
    assert timeout_exc.value.code == "STT_TIMEOUT"
    assert timeout_exc.value.status_code == 504

    with pytest.raises(SttProviderError) as err_exc:
        await provider.transcribe(
            SpeechRecognitionRequest(
                request_id="req_err_01",
                audio_data=audio,
                audio_format="wav",
                sample_rate=16000,
                channels=1,
                metadata={"mock_scenario": "provider_error"},
            )
        )
    assert err_exc.value.code == "STT_PROVIDER_ERROR"

    with pytest.raises(InvalidAudioError) as inv_exc:
        await provider.transcribe(
            SpeechRecognitionRequest(
                request_id="req_inv_01",
                audio_data=audio,
                audio_format="wav",
                sample_rate=16000,
                channels=1,
                metadata={"mock_scenario": "invalid_input"},
            )
        )
    assert inv_exc.value.code == "INVALID_AUDIO"

    no_speech_err = NoSpeechDetectedError()
    assert isinstance(no_speech_err, SpeechError)
    assert no_speech_err.code == "NO_SPEECH_DETECTED"
    assert no_speech_err.status_code == 422


@pytest.mark.asyncio
async def test_duplicate_request_ids_zero_network_calls_safe_logging_and_flags_disabled(
    monkeypatch,
):
    def forbid_socket(*_args, **_kwargs):
        raise AssertionError("MockSTTProvider MUST NOT open any network socket.")

    monkeypatch.setattr(socket, "create_connection", forbid_socket)

    log_stream = io.StringIO()
    speech_logger = logging.getLogger("wegrow.ai_engine.speech.mock_stt")
    capture_handler = logging.StreamHandler(log_stream)
    capture_handler.setFormatter(JsonRedactingFormatter())
    speech_logger.addHandler(capture_handler)

    try:
        provider = MockSTTProvider()
        raw_marker = b"RAW_AUDIO_NEVER_LOGGED_123456"
        req = SpeechRecognitionRequest(
            request_id="req_dup_idempotent_01",
            audio_data=build_minimal_wav_bytes(
                pcm_samples=raw_marker * 4, sample_rate=16000, channels=1
            ),
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            language_hint="en",
            metadata={"mock_scenario": "english"},
        )

        first = await provider.transcribe(req)
        second = await provider.transcribe(req)

        assert first == second
        assert first.transcript == "[TEST_FIXTURE_EN] What are the fees and weekend batch timings?"

        logged_text = log_stream.getvalue()
        assert "RAW_AUDIO_NEVER_LOGGED" not in logged_text
        assert "What are the fees and weekend batch timings?" not in logged_text
        assert "req_dup_idempotent_01" in logged_text
        assert "mock_stt" in logged_text
    finally:
        speech_logger.removeHandler(capture_handler)

    # Confirm all 9 master safety flags default to False
    settings = Settings(_env_file=None)
    assert settings.live_calling_enabled is False
    assert settings.recording_enabled is False
    assert settings.stt_enabled is False
    assert settings.tts_enabled is False
    assert settings.llm_enabled is False
    assert settings.openai_enabled is False
    assert settings.sarvam_enabled is False
    assert settings.direct_db_access_enabled is False
    assert settings.run_openai_manual_test is False
