import io
import logging
import socket
import pytest

from app.config.settings import Settings
from app.speech import (
    DEFAULT_MOCK_TTS_VOICES,
    InvalidTtsInputError,
    MockTTSProvider,
    MockTtsFixture,
    SpeechSynthesisRequest,
    SpeechSynthesisResult,
    TtsProviderError,
    TtsTimeoutError,
    UnsupportedVoiceError,
    validate_audio_input,
)
from app.utils.logging import JsonRedactingFormatter


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "lang,voice_id,audio_format,sample_rate,channels,text",
    [
        ("ta", "wegrow_ta_female_mock", "wav", 16000, 1, "வணக்கம், வெக்ரோ பயிற்சி மையம்."),
        ("en", "wegrow_en_neutral_mock", "wav", 24000, 1, "Welcome to WeGrow admissions."),
        ("ta-en", "default", "pcm16", 16000, 2, "Batch timings sollunga sir."),
        ("mixed", "wegrow_ta_female_mock", "ogg", 16000, 1, "Hello sir, fees எவ்வளவு?"),
    ],
)
async def test_mock_tts_multilingual_voices_and_formats_pass_validation(
    lang: str,
    voice_id: str,
    audio_format: str,
    sample_rate: int,
    channels: int,
    text: str,
):
    provider = MockTTSProvider()
    req = SpeechSynthesisRequest(
        request_id=f"req_tts_{lang}_{audio_format}",
        text=text,
        language=lang,  # type: ignore[arg-type]
        voice_id=voice_id,
        audio_format=audio_format,  # type: ignore[arg-type]
        sample_rate=sample_rate,
        channels=channels,
    )
    res = await provider.synthesize(req)
    assert isinstance(res, SpeechSynthesisResult)
    assert res.audio_format == audio_format
    assert res.sample_rate == sample_rate
    assert res.channels == channels
    assert res.voice_id == voice_id
    assert res.metadata["syntheticMockAudio"] is True
    assert res.metadata["headerValidationOnly"] is True

    if audio_format == "ogg":
        assert res.metadata["oggHeaderDoesNotGuaranteeCodecDecodable"] is True
    else:
        assert res.metadata["oggHeaderDoesNotGuaranteeCodecDecodable"] is False

    # Re-validate output using Step 6A audio preflight utility
    validated = validate_audio_input(
        audio_data=res.audio_data,
        audio_format=res.audio_format,
        sample_rate=res.sample_rate,
        channels=res.channels,
    )
    assert validated.payload_bytes == len(res.audio_data)


@pytest.mark.asyncio
async def test_mock_tts_speaking_rate_deterministic_repeats_and_zero_network(monkeypatch):
    def forbid_socket(*_args, **_kwargs):
        raise AssertionError("MockTTSProvider MUST NOT open any network socket.")

    monkeypatch.setattr(socket, "create_connection", forbid_socket)

    provider = MockTTSProvider()
    base_kwargs = {
        "text": "Full Stack Web Development admission details.",
        "language": "en",
        "voice_id": "default",
        "audio_format": "wav",
        "sample_rate": 16000,
        "channels": 1,
    }
    req_normal_a = SpeechSynthesisRequest(request_id="req_det_01", speaking_rate=1.0, **base_kwargs)
    req_normal_b = SpeechSynthesisRequest(request_id="req_det_01", speaking_rate=1.0, **base_kwargs)
    req_fast = SpeechSynthesisRequest(request_id="req_fast_01", speaking_rate=2.0, **base_kwargs)
    req_slow = SpeechSynthesisRequest(request_id="req_slow_01", speaking_rate=0.5, **base_kwargs)

    out_a = await provider.synthesize(req_normal_a)
    out_b = await provider.synthesize(req_normal_b)
    out_fast = await provider.synthesize(req_fast)
    out_slow = await provider.synthesize(req_slow)

    assert out_a == out_b
    assert out_a.audio_data == out_b.audio_data
    assert out_fast.duration_ms < out_a.duration_ms < out_slow.duration_ms
    assert len(out_fast.audio_data) < len(out_a.audio_data) < len(out_slow.audio_data)


@pytest.mark.asyncio
async def test_mock_tts_unsupported_voice_timeout_provider_error_and_invalid_output():
    provider = MockTTSProvider(
        fixtures={
            "req_custom_corrupt": MockTtsFixture(
                outcome="invalid_output",
                override_audio_bytes=b"NOT_A_VALID_RIFF_WAV_HEADER",
            )
        }
    )

    with pytest.raises(UnsupportedVoiceError) as voice_exc:
        await provider.synthesize(
            SpeechSynthesisRequest(
                request_id="req_bad_voice_01",
                text="Hello",
                language="en",
                voice_id="unknown_vendor_voice",
            )
        )
    assert voice_exc.value.code == "UNSUPPORTED_VOICE"
    assert voice_exc.value.status_code == 400
    assert list(DEFAULT_MOCK_TTS_VOICES) == voice_exc.value.details["supportedVoices"]

    with pytest.raises(TtsTimeoutError) as timeout_exc:
        await provider.synthesize(
            SpeechSynthesisRequest(
                request_id="req_tts_timeout_01",
                text="Hello",
                language="en",
                metadata={"mock_scenario": "timeout"},
            )
        )
    assert timeout_exc.value.code == "TTS_TIMEOUT"
    assert timeout_exc.value.status_code == 504

    with pytest.raises(TtsProviderError) as err_exc:
        await provider.synthesize(
            SpeechSynthesisRequest(
                request_id="req_tts_err_01",
                text="Hello",
                language="en",
                metadata={"mock_scenario": "provider_error"},
            )
        )
    assert err_exc.value.code == "TTS_PROVIDER_ERROR"
    assert err_exc.value.status_code == 502

    # Inject corrupt output -> Step 6A audio validator MUST fail closed instead of returning invalid audio
    with pytest.raises(TtsProviderError) as corrupt_exc:
        await provider.synthesize(
            SpeechSynthesisRequest(
                request_id="req_custom_corrupt",
                text="Hello",
                language="en",
                audio_format="wav",
            )
        )
    assert corrupt_exc.value.code == "TTS_PROVIDER_ERROR"
    assert corrupt_exc.value.details["validationErrorCode"] == "INVALID_AUDIO"

    with pytest.raises(InvalidTtsInputError):
        await provider.synthesize(
            SpeechSynthesisRequest(
                request_id="req_unknown_scen",
                text="Hello",
                language="en",
                metadata={"mock_scenario": "does_not_exist"},
            )
        )


@pytest.mark.asyncio
async def test_mock_tts_logging_privacy_and_safety_flags_disabled():
    log_stream = io.StringIO()
    tts_logger = logging.getLogger("wegrow.ai_engine.speech.mock_tts")
    capture_handler = logging.StreamHandler(log_stream)
    capture_handler.setFormatter(JsonRedactingFormatter())
    tts_logger.addHandler(capture_handler)

    try:
        provider = MockTTSProvider()
        secret_text = "PRIVATE_STUDENT_SCRIPT_DO_NOT_LOG +919876543210"
        req = SpeechSynthesisRequest(
            request_id="req_tts_priv_01",
            text=secret_text,
            language="en",
            voice_id="default",
            audio_format="wav",
            sample_rate=16000,
            channels=1,
        )
        res = await provider.synthesize(req)
        assert res.request_id == "req_tts_priv_01"

        logged_text = log_stream.getvalue()
        assert "PRIVATE_STUDENT_SCRIPT_DO_NOT_LOG" not in logged_text
        assert "9876543210" not in logged_text
        assert "RIFF" not in logged_text
        assert "req_tts_priv_01" in logged_text
        assert "mock_tts" in logged_text
    finally:
        tts_logger.removeHandler(capture_handler)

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



@pytest.mark.asyncio
@pytest.mark.parametrize(
    "audio_format,sample_rate,channels,text,speaking_rate",
    [
        ("wav", 8000, 1, "Short", 1.0),
        ("pcm16", 16000, 2, "Short check", 1.5),
        ("wav", 22050, 1, "Medium sentence for rounding consistency.", 1.2),
        ("wav", 48000, 2, "A" * 2000, 0.5),
        ("pcm16", 48000, 2, "B" * 2000, 0.5),
        ("wav", 44100, 2, "C" * 2000, 1.0),
    ],
)
async def test_mock_tts_duration_consistency_across_short_long_rates_channels_and_max_cap(
    audio_format: str,
    sample_rate: int,
    channels: int,
    text: str,
    speaking_rate: float,
):
    from app.speech import MAX_AUDIO_BYTES

    provider = MockTTSProvider()
    req = SpeechSynthesisRequest(
        request_id="req_dur_consistency_01",
        text=text,
        language="en",
        voice_id="default",
        audio_format=audio_format,  # type: ignore[arg-type]
        sample_rate=sample_rate,
        channels=channels,
        speaking_rate=speaking_rate,
    )
    res = await provider.synthesize(req)

    assert len(res.audio_data) <= MAX_AUDIO_BYTES
    assert res.metadata["durationIsSyntheticEstimateOnly"] is False

    pcm_payload_bytes = len(res.audio_data) - (44 if audio_format == "wav" else 0)
    frame_size = 2 * channels
    assert pcm_payload_bytes % frame_size == 0
    actual_samples = pcm_payload_bytes // frame_size
    expected_duration_ms = max(1, int(round((actual_samples * 1000) / sample_rate)))

    assert res.duration_ms == expected_duration_ms


@pytest.mark.asyncio
async def test_mock_tts_ogg_fixture_explicitly_marks_synthetic_duration_estimate():
    from app.speech import MAX_AUDIO_BYTES

    provider = MockTTSProvider()
    res = await provider.synthesize(
        SpeechSynthesisRequest(
            request_id="req_ogg_est_01",
            text="Synthetic OGG structural test.",
            language="en",
            voice_id="default",
            audio_format="ogg",
            sample_rate=16000,
            channels=1,
        )
    )
    assert len(res.audio_data) <= MAX_AUDIO_BYTES
    assert res.metadata["oggHeaderDoesNotGuaranteeCodecDecodable"] is True
    assert res.metadata["durationIsSyntheticEstimateOnly"] is True
