from abc import ABC, abstractmethod

from app.speech.schemas import SpeechRecognitionRequest, SpeechRecognitionResult


class BaseSpeechToTextProvider(ABC):
    """
    Provider-independent asynchronous Speech-to-Text abstraction.

    Implementations (mock in Step 6A, or future vendor adapters in Step 6B+) must accept a
    validated SpeechRecognitionRequest and return a structured SpeechRecognitionResult
    without importing vendor-specific dependencies into this interface.
    """

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Stable identifier for the STT adapter."""

    @property
    def supported_languages(self) -> tuple[str, ...]:
        """Supported language codes reported by this adapter."""
        return ("ta", "en", "ta-en", "mixed", "unknown")

    @property
    def supports_streaming(self) -> bool:
        """Whether incremental non-final streaming chunks are supported."""
        return False

    @abstractmethod
    async def transcribe(self, request: SpeechRecognitionRequest) -> SpeechRecognitionResult:
        """Asynchronously transcribe validated audio bytes into a SpeechRecognitionResult."""
