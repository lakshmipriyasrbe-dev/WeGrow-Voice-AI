from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass(frozen=True)
class SpeechCapabilities:
    """Common provider-independent speech capability contract."""

    provider_name: str
    stt_supported: bool
    tts_supported: bool
    supported_languages: tuple[str, ...]
    streaming_supported: bool = False


class BaseSpeechProcessor(ABC):
    """Provider-agnostic speech processor boundary for WeGrow Voice AI."""

    @property
    @abstractmethod
    def stt_enabled(self) -> bool:
        """Whether speech recognition is active."""

    @property
    @abstractmethod
    def tts_enabled(self) -> bool:
        """Whether speech synthesis is active."""

    @property
    def provider_name(self) -> str:
        """Human/audit-safe identifier for the speech adapter."""
        return "disabled"

    def capabilities(self) -> SpeechCapabilities:
        """Returns structured capability metadata without exposing secrets or network config."""
        return SpeechCapabilities(
            provider_name=self.provider_name,
            stt_supported=self.stt_enabled,
            tts_supported=self.tts_enabled,
            supported_languages=(),
            streaming_supported=False,
        )


class DisabledSpeechPlaceholder(BaseSpeechProcessor):
    """Explicit safety placeholder keeping STT and TTS disabled at runtime."""

    @property
    def stt_enabled(self) -> bool:
        return False

    @property
    def tts_enabled(self) -> bool:
        return False

    @property
    def provider_name(self) -> str:
        return "disabled"
