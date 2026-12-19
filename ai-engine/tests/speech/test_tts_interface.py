import pytest

from app.speech import (
    BaseSpeechProcessor,
    BaseTextToSpeechProvider,
    DEFAULT_MOCK_TTS_VOICES,
    DisabledSpeechPlaceholder,
    InvalidTtsInputError,
    MockTTSProvider,
    SpeechSynthesisRequest,
    SpeechSynthesisResult,
)


def test_abstract_tts_interface_cannot_be_instantiated_and_placeholder_remains_disabled():
    with pytest.raises(TypeError):
        BaseTextToSpeechProvider()  # type: ignore[abstract]

    with pytest.raises(TypeError):
        BaseSpeechProcessor()  # type: ignore[abstract]

    placeholder = DisabledSpeechPlaceholder()
    assert placeholder.stt_enabled is False
    assert placeholder.tts_enabled is False


@pytest.mark.asyncio
async def test_mock_tts_provider_implements_interface_and_contract():
    provider = MockTTSProvider()
    assert isinstance(provider, BaseTextToSpeechProvider)
    assert provider.provider_name == "mock_tts"
    assert provider.supported_languages == ("ta", "en", "ta-en", "mixed")
    assert provider.supported_voices == DEFAULT_MOCK_TTS_VOICES
    assert provider.supports_streaming is False

    req = SpeechSynthesisRequest(
        request_id="req_tts_iface_01",
        text="Welcome to WeGrow Skill Campus.",
        language="en",
        voice_id="wegrow_en_neutral_mock",
        audio_format="wav",
        sample_rate=16000,
        channels=1,
    )
    res = await provider.synthesize(req)
    assert isinstance(res, SpeechSynthesisResult)
    assert res.request_id == "req_tts_iface_01"
    assert res.provider == "mock_tts"
    assert res.is_final is True
    assert res.status == "success"


@pytest.mark.asyncio
async def test_invalid_tts_request_types_are_rejected():
    provider = MockTTSProvider()

    with pytest.raises(InvalidTtsInputError) as exc_info:
        await provider.synthesize({"request_id": "raw_dict"})  # type: ignore[arg-type]
    assert exc_info.value.code == "INVALID_TTS_INPUT"
    assert exc_info.value.status_code == 400
