from typing import Any

from app.utils.exceptions import AiEngineError


class SpeechError(AiEngineError):
    """Base structured exception for Step 6A Speech & STT foundation."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 400,
        code: str = "SPEECH_ERROR",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)


class InvalidAudioError(SpeechError):
    """Raised when audio payload bytes or container structure are invalid."""

    def __init__(
        self,
        message: str = "Audio payload is invalid.",
        *,
        status_code: int = 400,
        code: str = "INVALID_AUDIO",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)


class EmptyAudioError(InvalidAudioError):
    """Raised when an audio payload is empty."""

    def __init__(
        self,
        message: str = "Audio payload must not be empty.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=400, code="EMPTY_AUDIO", details=details)


class UnsupportedAudioFormatError(InvalidAudioError):
    """Raised when an audio format is outside the conservative allowlist."""

    def __init__(
        self,
        message: str = "Audio format is unsupported.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=415,
            code="UNSUPPORTED_AUDIO_FORMAT",
            details=details,
        )


class AudioTooLargeError(InvalidAudioError):
    """Raised when an audio payload exceeds the maximum permitted byte limit."""

    def __init__(
        self,
        message: str = "Audio payload exceeds maximum allowed size.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=413,
            code="AUDIO_TOO_LARGE",
            details=details,
        )


class AudioDurationExceededError(InvalidAudioError):
    """Raised when an uncompressed WAV or PCM16 audio payload exceeds the max duration limit."""

    def __init__(
        self,
        message: str = "Audio duration exceeds maximum permitted limit.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=422,
            code="AUDIO_DURATION_EXCEEDED",
            details=details,
        )


class InvalidAudioMetadataError(InvalidAudioError):
    """Raised when sample rate, channel count, or container metadata is invalid or mismatched."""

    def __init__(
        self,
        message: str = "Audio metadata is invalid or inconsistent with the payload.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=400,
            code="INVALID_AUDIO_METADATA",
            details=details,
        )


class SttProviderError(SpeechError):
    """Raised when an STT adapter encounters an execution failure."""

    def __init__(
        self,
        message: str = "Speech-to-text provider failed to process the request.",
        *,
        status_code: int = 502,
        code: str = "STT_PROVIDER_ERROR",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)


class SttTimeoutError(SttProviderError):
    """Raised when an STT adapter times out waiting for recognition."""

    def __init__(
        self,
        message: str = "Speech-to-text provider timed out.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=504,
            code="STT_TIMEOUT",
            details=details,
        )


class NoSpeechDetectedError(SpeechError):
    """Raised when no recognizable speech is detected in an audio payload."""

    def __init__(
        self,
        message: str = "No recognizable speech was detected in the audio payload.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=422,
            code="NO_SPEECH_DETECTED",
            details=details,
        )



class InvalidTtsInputError(SpeechError):
    """Raised when text-to-speech request parameters are invalid."""

    def __init__(
        self,
        message: str = "Text-to-speech synthesis input is invalid.",
        *,
        status_code: int = 400,
        code: str = "INVALID_TTS_INPUT",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)


class UnsupportedVoiceError(InvalidTtsInputError):
    """Raised when a requested voice identifier is unsupported by the TTS adapter."""

    def __init__(
        self,
        message: str = "Requested voice identifier is not supported by this TTS provider.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=400,
            code="UNSUPPORTED_VOICE",
            details=details,
        )


class TtsProviderError(SpeechError):
    """Raised when a TTS adapter encounters a synthesis or output validation failure."""

    def __init__(
        self,
        message: str = "Text-to-speech provider failed to synthesize audio.",
        *,
        status_code: int = 502,
        code: str = "TTS_PROVIDER_ERROR",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)


class TtsTimeoutError(TtsProviderError):
    """Raised when a TTS adapter times out waiting for synthesis completion."""

    def __init__(
        self,
        message: str = "Text-to-speech provider timed out.",
        *,
        details: Any = None,
    ) -> None:
        super().__init__(
            message,
            status_code=504,
            code="TTS_TIMEOUT",
            details=details,
        )


class TranscriptValidationError(SpeechError):
    """
    Raised when an STT transcript is empty or exceeds the Step 5 conversation length cap.

    Security & Privacy:
    - Never includes raw transcript excerpts in messages or error details.
    """

    def __init__(
        self,
        message: str = "Recognized transcript failed Step 6C validation.",
        *,
        status_code: int = 422,
        code: str = "TRANSCRIPT_VALIDATION_ERROR",
        details: Any = None,
    ) -> None:
        super().__init__(message, status_code=status_code, code=code, details=details)
