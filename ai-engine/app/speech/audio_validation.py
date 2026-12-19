from dataclasses import dataclass
from io import BytesIO
import struct
from typing import Any, BinaryIO

from app.speech.exceptions import (
    AudioDurationExceededError,
    AudioTooLargeError,
    EmptyAudioError,
    InvalidAudioError,
    InvalidAudioMetadataError,
    UnsupportedAudioFormatError,
)
from app.speech.schemas import (
    ALLOWED_AUDIO_FORMATS,
    ALLOWED_CHANNELS,
    ALLOWED_SAMPLE_RATES,
    MAX_AUDIO_BYTES,
    SpeechRecognitionRequest,
)

MAX_INPUT_AUDIO_DURATION_MS: int = 60_000

FORMAT_EXTENSION_ALLOWLIST: dict[str, tuple[str, ...]] = {
    "wav": (".wav",),
    "pcm16": (".pcm", ".raw", ".l16"),
    "ogg": (".ogg", ".oga", ".opus"),
}

FORMAT_MIME_ALLOWLIST: dict[str, tuple[str, ...]] = {
    "wav": ("audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"),
    "pcm16": ("audio/l16", "audio/pcm"),
    "ogg": ("audio/ogg", "audio/opus", "application/ogg"),
}

SUSPICIOUS_HEADER_PREFIXES: tuple[bytes, ...] = (
    b"ID3",
    b"\xff\xfb",
    b"\x89PNG\r\n\x1a\n",
    b"%PDF-",
    b"MZ",
    b"\x7fELF",
    b"PK\x03\x04",
    b"<svg",
    b"<!DOCTYPE",
    b"<html",
)


@dataclass(frozen=True)
class ValidatedAudioMetadata:
    """Safe structural summary produced after audio preflight validation (no raw audio stored)."""

    audio_format: str
    sample_rate: int
    channels: int
    payload_bytes: int
    header_checked: bool
    duration_ms: int | None = None
    duration_validated: bool = False


def read_bounded_audio_bytes(
    source: bytes | bytearray | memoryview | BinaryIO,
    *,
    max_bytes: int = MAX_AUDIO_BYTES,
) -> bytes:
    """
    Safely reads bytes from raw buffers or streams up to `max_bytes + 1` bytes so oversized
    payloads are rejected immediately without reading unbounded streams into memory.
    """
    if source is None:
        raise EmptyAudioError("Audio payload must not be empty.")

    if isinstance(source, (bytes, bytearray, memoryview)):
        length = len(source)
        if length == 0:
            raise EmptyAudioError("Audio payload must not be empty.")
        if length > max_bytes:
            raise AudioTooLargeError(
                f"Audio payload exceeds maximum permitted limit of {max_bytes} bytes.",
                details={"maxBytes": max_bytes},
            )
        return bytes(source)

    if hasattr(source, "read"):
        chunk = source.read(max_bytes + 1)
        if not isinstance(chunk, (bytes, bytearray)):
            raise InvalidAudioError("Audio stream did not return binary bytes.")
        if len(chunk) == 0:
            raise EmptyAudioError("Audio stream must not be empty.")
        if len(chunk) > max_bytes:
            raise AudioTooLargeError(
                f"Audio payload exceeds maximum permitted limit of {max_bytes} bytes.",
                details={"maxBytes": max_bytes},
            )
        return bytes(chunk)

    raise InvalidAudioError("Audio input must be bytes or a binary stream.")


def _validate_client_declarations(audio_format: str, metadata: dict[str, Any] | None) -> None:
    if metadata is None:
        return
    if not isinstance(metadata, dict):
        raise InvalidAudioMetadataError("Audio metadata must be a mapping.")

    filename = metadata.get("filename")
    if filename is not None:
        if not isinstance(filename, str) or not filename.strip():
            raise InvalidAudioMetadataError("filename metadata must be a non-empty string.")
        cleaned_name = filename.strip()
        if "/" in cleaned_name or "\\" in cleaned_name or ".." in cleaned_name:
            raise InvalidAudioMetadataError("filename contains invalid path characters.")
        dot_index = cleaned_name.rfind(".")
        ext = cleaned_name[dot_index:].lower() if dot_index != -1 else ""
        if ext not in FORMAT_EXTENSION_ALLOWLIST[audio_format]:
            raise InvalidAudioMetadataError(
                f"Filename extension does not match declared audio format '{audio_format}'.",
                details={"audioFormat": audio_format},
            )

    mime_type = metadata.get("mime_type")
    if mime_type is not None:
        if not isinstance(mime_type, str) or not mime_type.strip():
            raise InvalidAudioMetadataError("mime_type metadata must be a non-empty string.")
        normalized_mime = mime_type.split(";", 1)[0].strip().lower()
        if normalized_mime not in FORMAT_MIME_ALLOWLIST[audio_format]:
            raise InvalidAudioMetadataError(
                f"MIME type '{normalized_mime}' does not match declared format '{audio_format}'.",
                details={"audioFormat": audio_format},
            )


def _validate_wav_structure(
    payload: bytes, expected_sample_rate: int, expected_channels: int
) -> int:
    """
    Performs strict structural RIFF/WAVE inspection restricted strictly to PCM16 (tag 1, 16-bit)
    and returns duration in ms calculated from sample rate, channels, and 2 bytes per sample.
    NOTE: Basic header inspection detects spoofed containers and metadata mismatches,
    but does NOT guarantee full codec decodability or file safety.
    """
    total_len = len(payload)
    if total_len < 44:
        raise InvalidAudioError(
            "WAV audio payload is shorter than the minimum 44-byte RIFF/WAVE header."
        )
    if payload[:4] != b"RIFF" or payload[8:12] != b"WAVE":
        raise InvalidAudioError(
            "Audio payload does not contain a valid RIFF/WAVE container header."
        )

    (riff_declared_size,) = struct.unpack_from("<I", payload, 4)
    riff_declared_end = 8 + riff_declared_size
    if riff_declared_size < 36 or riff_declared_end != total_len:
        raise InvalidAudioError(
            "WAV RIFF declared payload size is inconsistent with actual audio byte length.",
            details={
                "declaredRiffEnd": riff_declared_end,
                "actualBytes": total_len,
            },
        )

    offset = 12
    fmt_parsed = False
    found_data = False
    total_data_bytes = 0
    hdr_channels_val = expected_channels
    hdr_rate_val = expected_sample_rate

    while offset < riff_declared_end:
        if offset + 8 > riff_declared_end:
            raise InvalidAudioError(
                "WAV container contains a truncated chunk header before RIFF boundary."
            )
        chunk_id = payload[offset : offset + 4]
        (chunk_size,) = struct.unpack_from("<I", payload, offset + 4)
        data_start = offset + 8
        data_end = data_start + chunk_size
        pad_bytes = chunk_size % 2
        padded_end = data_end + pad_bytes

        if data_end > riff_declared_end or padded_end > riff_declared_end:
            raise InvalidAudioError(
                "WAV chunk size or word-alignment padding exceeds declared RIFF boundary."
            )

        if pad_bytes == 1 and payload[data_end] != 0:
            raise InvalidAudioError(
                "WAV odd-sized chunk contains invalid non-zero padding byte."
            )

        if chunk_id == b"fmt ":
            if fmt_parsed:
                raise InvalidAudioError("WAV container contains duplicate 'fmt ' chunks.")
            if chunk_size < 16:
                raise InvalidAudioError("WAV 'fmt ' chunk is malformed (< 16 bytes).")
            audio_tag, hdr_channels, hdr_rate, byte_rate, block_align, bits_per_sample = (
                struct.unpack_from("<HHIIHH", payload, data_start)
            )
            if audio_tag != 1:
                raise UnsupportedAudioFormatError(
                    "WAV encoding tag is outside approved uncompressed PCM (tag 1) format."
                )
            if bits_per_sample != 16:
                raise UnsupportedAudioFormatError(
                    "WAV sample bit depth is restricted strictly to 16-bit PCM (PCM16)."
                )
            if hdr_channels != expected_channels or hdr_rate != expected_sample_rate:
                raise InvalidAudioMetadataError(
                    "WAV header sample rate or channel count mismatches declared metadata.",
                    details={
                        "declaredSampleRate": expected_sample_rate,
                        "headerSampleRate": hdr_rate,
                        "declaredChannels": expected_channels,
                        "headerChannels": hdr_channels,
                    },
                )

            expected_block_align = hdr_channels * 2
            expected_byte_rate = hdr_rate * expected_block_align
            if block_align != expected_block_align or byte_rate != expected_byte_rate:
                raise InvalidAudioMetadataError(
                    "WAV header block alignment or byte rate mismatches PCM16 metadata.",
                    details={
                        "expectedBlockAlign": expected_block_align,
                        "headerBlockAlign": block_align,
                        "expectedByteRate": expected_byte_rate,
                        "headerByteRate": byte_rate,
                    },
                )

            hdr_channels_val = hdr_channels
            hdr_rate_val = hdr_rate
            fmt_parsed = True
        elif chunk_id == b"data":
            if chunk_size == 0:
                raise EmptyAudioError("WAV 'data' subchunk contains zero audio bytes.")
            total_data_bytes += chunk_size
            found_data = True

        offset = padded_end

    if offset != riff_declared_end or not fmt_parsed or not found_data:
        raise InvalidAudioError("WAV container is missing required 'fmt ' or 'data' chunks.")

    frame_size = hdr_channels_val * 2
    if total_data_bytes % frame_size != 0:
        raise InvalidAudioError("WAV 'data' payload length is not aligned to PCM16 sample frame boundaries.")

    bytes_per_sec = hdr_rate_val * frame_size
    return max(1, int(round((total_data_bytes * 1000) / bytes_per_sec)))


def _validate_ogg_structure(payload: bytes) -> None:
    if len(payload) < 28 or payload[:4] != b"OggS":
        raise InvalidAudioError("OGG audio payload does not start with a valid 'OggS' header.")


def _validate_pcm16_structure(payload: bytes, *, sample_rate: int, channels: int) -> int:
    for magic in SUSPICIOUS_HEADER_PREFIXES + (b"RIFF", b"OggS"):
        if payload.startswith(magic):
            raise InvalidAudioError(
                "Raw PCM16 payload contains an unexpected container or non-audio file signature."
            )
    frame_size = 2 * channels
    if len(payload) % frame_size != 0:
        raise InvalidAudioError(
            "Raw PCM16 payload length is not aligned to 16-bit channel frame boundaries."
        )
    bytes_per_sec = sample_rate * frame_size
    return max(1, int(round((len(payload) * 1000) / bytes_per_sec)))


def validate_audio_input(
    *,
    audio_data: bytes | bytearray | memoryview | BinaryIO,
    audio_format: str,
    sample_rate: int,
    channels: int = 1,
    metadata: dict[str, Any] | None = None,
    max_bytes: int = MAX_AUDIO_BYTES,
    max_duration_ms: int | None = None,
) -> ValidatedAudioMetadata:
    """
    Validates audio payload bytes, bounds, metadata declarations, structural headers,
    and optional WAV/PCM16 duration without writing audio to disk or leaking raw bytes.
    Note: OGG validation performs structural 'OggS' header & size checks only (duration_validated=False).
    """
    payload = read_bounded_audio_bytes(audio_data, max_bytes=max_bytes)

    normalized_format = str(audio_format or "").strip().lower()
    if normalized_format not in ALLOWED_AUDIO_FORMATS:
        raise UnsupportedAudioFormatError(
            f"Audio format '{audio_format}' is unsupported. Allowed formats: {ALLOWED_AUDIO_FORMATS}.",
            details={"allowedFormats": list(ALLOWED_AUDIO_FORMATS)},
        )

    if isinstance(sample_rate, bool) or not isinstance(sample_rate, int) or sample_rate not in ALLOWED_SAMPLE_RATES:
        raise InvalidAudioMetadataError(
            f"Invalid sample rate. Allowed values: {ALLOWED_SAMPLE_RATES}.",
            details={"allowedSampleRates": list(ALLOWED_SAMPLE_RATES)},
        )

    if isinstance(channels, bool) or not isinstance(channels, int) or channels not in ALLOWED_CHANNELS:
        raise InvalidAudioMetadataError(
            f"Invalid channel count. Allowed values: {ALLOWED_CHANNELS}.",
            details={"allowedChannels": list(ALLOWED_CHANNELS)},
        )

    _validate_client_declarations(normalized_format, metadata)

    duration_ms: int | None = None
    duration_validated = False

    if normalized_format == "wav":
        duration_ms = _validate_wav_structure(
            payload, expected_sample_rate=sample_rate, expected_channels=channels
        )
        duration_validated = True
    elif normalized_format == "ogg":
        _validate_ogg_structure(payload)
    elif normalized_format == "pcm16":
        duration_ms = _validate_pcm16_structure(
            payload, sample_rate=sample_rate, channels=channels
        )
        duration_validated = True

    if duration_validated and duration_ms is not None and max_duration_ms is not None:
        if duration_ms > max_duration_ms:
            raise AudioDurationExceededError(
                f"Audio duration ({duration_ms}ms) exceeds maximum permitted limit of {max_duration_ms}ms.",
                details={
                    "audioFormat": normalized_format,
                    "durationMs": duration_ms,
                    "maxDurationMs": max_duration_ms,
                },
            )

    return ValidatedAudioMetadata(
        audio_format=normalized_format,
        sample_rate=sample_rate,
        channels=channels,
        payload_bytes=len(payload),
        header_checked=normalized_format in ("wav", "ogg"),
        duration_ms=duration_ms,
        duration_validated=duration_validated,
    )


def validate_speech_recognition_request(
    request: SpeechRecognitionRequest,
    *,
    max_bytes: int = MAX_AUDIO_BYTES,
    max_duration_ms: int | None = MAX_INPUT_AUDIO_DURATION_MS,
) -> ValidatedAudioMetadata:
    """Validates a SpeechRecognitionRequest instance against all inbound audio safety & duration rules."""
    if not isinstance(request, SpeechRecognitionRequest):
        raise InvalidAudioError("Expected a validated SpeechRecognitionRequest instance.")
    return validate_audio_input(
        audio_data=request.audio_data,
        audio_format=request.audio_format,
        sample_rate=request.sample_rate,
        channels=request.channels,
        metadata=request.metadata,
        max_bytes=max_bytes,
        max_duration_ms=max_duration_ms,
    )


def build_minimal_wav_bytes(
    *,
    pcm_samples: bytes = b"\x00\x00" * 160,
    sample_rate: int = 16000,
    channels: int = 1,
    bits_per_sample: int = 16,
) -> bytes:
    """Helper utility to generate a structurally valid in-memory WAV buffer for automated tests."""
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    fmt_chunk = struct.pack(
        "<4sIHHIIHH",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
    )
    data_chunk = struct.pack("<4sI", b"data", len(pcm_samples)) + pcm_samples
    riff_size = 4 + len(fmt_chunk) + len(data_chunk)
    buf = BytesIO()
    buf.write(struct.pack("<4sI4s", b"RIFF", riff_size, b"WAVE"))
    buf.write(fmt_chunk)
    buf.write(data_chunk)
    return buf.getvalue()
