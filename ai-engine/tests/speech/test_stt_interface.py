import pytest

from app.speech import (
    BaseSpeechProcessor,
    BaseSpeechToTextProvider,
    DisabledSpeechPlaceholder,
    InvalidAudioError,
    MockSTTProvider,
    MockSttFixture,
    SpeechCapabilities,
    SpeechRecognitionRequest,
    SpeechRecognitionResult,
    build_minimal_wav_bytes,
    validate_speech_recognition_request,
)


def test_abstract_speech_interfaces_cannot_be_instantiated():
    with pytest.raises(TypeError):
        BaseSpeechProcessor()  # type: ignore[abstract]

    with pytest.raises(TypeError):
        BaseSpeechToTextProvider()  # type: ignore[abstract]


def test_disabled_speech_placeholder_preserves_disabled_contract():
    placeholder = DisabledSpeechPlaceholder()
    assert placeholder.stt_enabled is False
    assert placeholder.tts_enabled is False
    assert placeholder.provider_name == "disabled"
    caps = placeholder.capabilities()
    assert isinstance(caps, SpeechCapabilities)
    assert caps.stt_supported is False
    assert caps.tts_supported is False
    assert caps.streaming_supported is False


@pytest.mark.asyncio
async def test_mock_stt_provider_implements_interface_and_returns_result_schema():
    provider = MockSTTProvider(
        fixtures={
            "req_iface_001": MockSttFixture(
                transcript="[TEST_FIXTURE_IFACE] Fee details check.",
                detected_language="en",
                confidence=0.92,
            )
        }
    )
    assert isinstance(provider, BaseSpeechToTextProvider)
    assert provider.provider_name == "mock_stt"
    assert "ta" in provider.supported_languages
    assert "en" in provider.supported_languages
    assert "ta-en" in provider.supported_languages
    assert provider.supports_streaming is False

    req = SpeechRecognitionRequest(
        request_id="req_iface_001",
        audio_data=build_minimal_wav_bytes(),
        audio_format="wav",
        sample_rate=16000,
        channels=1,
        language_hint="en",
    )
    res = await provider.transcribe(req)
    assert isinstance(res, SpeechRecognitionResult)
    assert res.request_id == "req_iface_001"
    assert res.transcript == "[TEST_FIXTURE_IFACE] Fee details check."
    assert res.detected_language == "en"
    assert res.is_final is True
    assert res.status == "success"


@pytest.mark.asyncio
async def test_invalid_request_types_are_rejected():
    provider = MockSTTProvider()

    with pytest.raises(InvalidAudioError) as exc_info:
        await provider.transcribe({"request_id": "raw_dict"})  # type: ignore[arg-type]
    assert exc_info.value.code == "INVALID_AUDIO"

    with pytest.raises(InvalidAudioError):
        validate_speech_recognition_request(None)  # type: ignore[arg-type]
