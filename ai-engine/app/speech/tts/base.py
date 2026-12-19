from abc import ABC, abstractmethod

from app.speech.schemas import SpeechSynthesisRequest, SpeechSynthesisResult


class BaseTextToSpeechProvider(ABC):
    """
    Provider-independent asynchronous Text-to-Speech abstraction.

    Implementations (mock in Step 6B, or future vendor adapters in later steps) must accept
    a validated SpeechSynthesisRequest and return a structured SpeechSynthesisResult without
    importing vendor-specific dependencies into this interface.
    """

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Stable identifier for the TTS adapter."""

    @property
    def supported_languages(self) -> tuple[str, ...]:
        """Supported synthesis languages reported by this adapter."""
        return ("ta", "en", "ta-en", "mixed")

    @property
    def supported_voices(self) -> tuple[str, ...]:
        """Supported logical voice identifiers declared by this adapter."""
        return ("default",)

    @property
    def supports_streaming(self) -> bool:
        """Whether chunked streaming audio output is supported."""
        return False

    @abstractmethod
    async def synthesize(self, request: SpeechSynthesisRequest) -> SpeechSynthesisResult:
        """Asynchronously synthesize text into an in-memory SpeechSynthesisResult."""
