from io import BytesIO
import struct
import pytest

from app.speech.audio_validation import (
    build_minimal_wav_bytes,
    read_bounded_audio_bytes,
    validate_audio_input,
)
from app.speech.exceptions import (
    AudioTooLargeError,
    EmptyAudioError,
    InvalidAudioError,
    InvalidAudioMetadataError,
    UnsupportedAudioFormatError,
)
from app.speech.schemas import MAX_AUDIO_BYTES


def test_valid_wav_pcm16_and_ogg_accepted():
    wav_bytes = build_minimal_wav_bytes(sample_rate=16000, channels=1)
    wav_meta = validate_audio_input(
        audio_data=wav_bytes,
        audio_format="wav",
        sample_rate=16000,
        channels=1,
        metadata={"filename": "sample_enquiry.wav", "mime_type": "audio/wav"},
    )
    assert wav_meta.audio_format == "wav"
    assert wav_meta.header_checked is True
    assert wav_meta.payload_bytes == len(wav_bytes)

    pcm_bytes = b"\x01\x02\x03\x04" * 20
    pcm_meta = validate_audio_input(
        audio_data=pcm_bytes,
        audio_format="pcm16",
        sample_rate=8000,
        channels=2,
        metadata={"filename": "audio.pcm", "mime_type": "audio/l16"},
    )
    assert pcm_meta.audio_format == "pcm16"
    assert pcm_meta.payload_bytes == len(pcm_bytes)

    ogg_bytes = b"OggS\x00\x02" + b"\x00" * 30
    ogg_meta = validate_audio_input(
        audio_data=ogg_bytes,
        audio_format="ogg",
        sample_rate=16000,
        channels=1,
        metadata={"filename": "clip.ogg", "mime_type": "audio/ogg"},
    )
    assert ogg_meta.audio_format == "ogg"
    assert ogg_meta.header_checked is True


def test_empty_and_oversized_audio_rejected():
    with pytest.raises(EmptyAudioError) as empty_exc:
        validate_audio_input(
            audio_data=b"",
            audio_format="wav",
            sample_rate=16000,
            channels=1,
        )
    assert empty_exc.value.code == "EMPTY_AUDIO"

    with pytest.raises(EmptyAudioError):
        read_bounded_audio_bytes(BytesIO(b""))

    oversized = b"\x00" * (MAX_AUDIO_BYTES + 10)
    with pytest.raises(AudioTooLargeError) as big_exc:
        validate_audio_input(
            audio_data=oversized,
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
        )
    assert big_exc.value.code == "AUDIO_TOO_LARGE"
    assert big_exc.value.status_code == 413

    with pytest.raises(AudioTooLargeError):
        read_bounded_audio_bytes(BytesIO(b"\x01" * (MAX_AUDIO_BYTES + 5)))


def test_unsupported_format_sample_rate_and_channel_count_rejected():
    with pytest.raises(UnsupportedAudioFormatError) as fmt_exc:
        validate_audio_input(
            audio_data=b"ID3" + b"\x00" * 50,
            audio_format="mp3",
            sample_rate=16000,
            channels=1,
        )
    assert fmt_exc.value.code == "UNSUPPORTED_AUDIO_FORMAT"

    for bad_rate in (12345, 0, True, "16000"):
        with pytest.raises(InvalidAudioMetadataError) as rate_exc:
            validate_audio_input(
                audio_data=b"\x00\x00" * 20,
                audio_format="pcm16",
                sample_rate=bad_rate,  # type: ignore[arg-type]
                channels=1,
            )
        assert rate_exc.value.code == "INVALID_AUDIO_METADATA"

    for bad_channels in (0, 3, True):
        with pytest.raises(InvalidAudioMetadataError) as ch_exc:
            validate_audio_input(
                audio_data=b"\x00\x00" * 20,
                audio_format="pcm16",
                sample_rate=16000,
                channels=bad_channels,  # type: ignore[arg-type]
            )
        assert ch_exc.value.code == "INVALID_AUDIO_METADATA"


def test_mismatched_wav_metadata_and_malformed_headers_rejected():
    wav_16k_mono = build_minimal_wav_bytes(sample_rate=16000, channels=1)

    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(
            audio_data=wav_16k_mono,
            audio_format="wav",
            sample_rate=48000,
            channels=1,
        )

    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(
            audio_data=wav_16k_mono,
            audio_format="wav",
            sample_rate=16000,
            channels=2,
        )

    with pytest.raises(InvalidAudioError) as trunc_exc:
        validate_audio_input(
            audio_data=b"RIFF\x00\x00\x00\x00WAVEfmt ",
            audio_format="wav",
            sample_rate=16000,
            channels=1,
        )
    assert trunc_exc.value.code == "INVALID_AUDIO"

    # Malformed chunk size exceeding payload bounds
    corrupt_wav = wav_16k_mono[:40] + struct.pack("<I", 999999) + wav_16k_mono[44:]
    with pytest.raises(InvalidAudioError):
        validate_audio_input(
            audio_data=corrupt_wav,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
        )

    # Misaligned odd byte count for PCM16
    with pytest.raises(InvalidAudioError):
        validate_audio_input(
            audio_data=b"\x01\x02\x03",
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
        )


def test_filename_and_mime_spoofing_rejected_and_raw_audio_never_leaked():
    valid_wav = build_minimal_wav_bytes(sample_rate=16000, channels=1)

    # Wrong extension despite valid bytes
    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(
            audio_data=valid_wav,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            metadata={"filename": "disguised.mp3", "mime_type": "audio/wav"},
        )

    # Path traversal in filename
    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(
            audio_data=valid_wav,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            metadata={"filename": "../secret.wav", "mime_type": "audio/wav"},
        )

    # Spoofed MIME type
    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(
            audio_data=valid_wav,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            metadata={"filename": "ok.wav", "mime_type": "image/png"},
        )

    # Disguised non-audio bytes claiming to be .wav + audio/wav
    disguised_pdf = b"%PDF-1.7 SECRET_RAW_MARKER_XYZ " + b"\x00" * 64
    with pytest.raises(InvalidAudioError) as spoof_exc:
        validate_audio_input(
            audio_data=disguised_pdf,
            audio_format="wav",
            sample_rate=16000,
            channels=1,
            metadata={"filename": "fake_audio.wav", "mime_type": "audio/wav"},
        )
    assert "SECRET_RAW_MARKER_XYZ" not in spoof_exc.value.message
    assert "SECRET_RAW_MARKER_XYZ" not in str(spoof_exc.value.details)

    # Disguised executable signature declared as raw pcm16
    with pytest.raises(InvalidAudioError) as mz_exc:
        validate_audio_input(
            audio_data=b"MZ" + b"BINARY_PAYLOAD_DO_NOT_LEAK" * 4,
            audio_format="pcm16",
            sample_rate=16000,
            channels=1,
        )
    assert "BINARY_PAYLOAD_DO_NOT_LEAK" not in mz_exc.value.message


def _build_custom_wav(
    *,
    audio_tag: int = 1,
    channels: int = 1,
    sample_rate: int = 16000,
    bits_per_sample: int = 16,
    block_align: int | None = None,
    byte_rate: int | None = None,
    pcm_samples: bytes = b"\x00\x00" * 160,
    extra_chunks: bytes = b"",
    riff_size_override: int | None = None,
) -> bytes:
    effective_block_align = block_align if block_align is not None else channels * (bits_per_sample // 8)
    effective_byte_rate = byte_rate if byte_rate is not None else sample_rate * effective_block_align
    fmt_chunk = struct.pack(
        "<4sIHHIIHH",
        b"fmt ",
        16,
        audio_tag,
        channels,
        sample_rate,
        effective_byte_rate,
        effective_block_align,
        bits_per_sample,
    )
    data_chunk = struct.pack("<4sI", b"data", len(pcm_samples)) + pcm_samples
    body = b"WAVE" + fmt_chunk + extra_chunks + data_chunk
    declared_riff_size = riff_size_override if riff_size_override is not None else len(body)
    return struct.pack("<4sI", b"RIFF", declared_riff_size) + body


def test_wav_strict_pcm16_only_and_riff_boundary_and_padding_validation():
    # 1. IEEE float (tag 3) rejected cleanly
    ieee_float_wav = _build_custom_wav(audio_tag=3, bits_per_sample=32)
    with pytest.raises(UnsupportedAudioFormatError):
        validate_audio_input(audio_data=ieee_float_wav, audio_format="wav", sample_rate=16000, channels=1)

    # 2. 24-bit and 32-bit PCM rejected cleanly (PCM16 16-bit only)
    for bad_bits in (8, 24, 32):
        bad_bits_wav = _build_custom_wav(audio_tag=1, bits_per_sample=bad_bits)
        with pytest.raises(UnsupportedAudioFormatError):
            validate_audio_input(audio_data=bad_bits_wav, audio_format="wav", sample_rate=16000, channels=1)

    # 3. Block alignment & byte rate mismatches rejected cleanly
    bad_align = _build_custom_wav(block_align=4)  # mono 16-bit expects 2
    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(audio_data=bad_align, audio_format="wav", sample_rate=16000, channels=1)

    bad_rate = _build_custom_wav(byte_rate=64000)  # 16k mono 16-bit expects 32000
    with pytest.raises(InvalidAudioMetadataError):
        validate_audio_input(audio_data=bad_rate, audio_format="wav", sample_rate=16000, channels=1)

    # 4. Inconsistent RIFF declared size (too large or too small) rejected cleanly
    valid = _build_custom_wav()
    too_large_riff = _build_custom_wav(riff_size_override=len(valid) + 20)
    with pytest.raises(InvalidAudioError):
        validate_audio_input(audio_data=too_large_riff, audio_format="wav", sample_rate=16000, channels=1)

    too_small_riff = _build_custom_wav(riff_size_override=40)
    with pytest.raises(InvalidAudioError):
        validate_audio_input(audio_data=too_small_riff, audio_format="wav", sample_rate=16000, channels=1)

    # 5. Truncated trailing chunk header (< 8 bytes) inside RIFF bounds rejected
    truncated_tail = valid + b"JUNK\x02"
    truncated_tail = struct.pack("<4sI", b"RIFF", len(truncated_tail) - 8) + truncated_tail[8:]
    with pytest.raises(InvalidAudioError):
        validate_audio_input(audio_data=truncated_tail, audio_format="wav", sample_rate=16000, channels=1)

    # 6. Odd-sized auxiliary chunk: valid 0x00 padding passes, non-zero or missing padding rejected
    odd_ok_extra = struct.pack("<4sI", b"JUNK", 3) + b"abc\x00"
    wav_odd_ok = _build_custom_wav(extra_chunks=odd_ok_extra)
    meta_odd = validate_audio_input(audio_data=wav_odd_ok, audio_format="wav", sample_rate=16000, channels=1)
    assert meta_odd.duration_validated is True

    odd_bad_pad = struct.pack("<4sI", b"JUNK", 3) + b"abc\x01"
    wav_odd_bad = _build_custom_wav(extra_chunks=odd_bad_pad)
    with pytest.raises(InvalidAudioError):
        validate_audio_input(audio_data=wav_odd_bad, audio_format="wav", sample_rate=16000, channels=1)

    odd_missing_pad = struct.pack("<4sI", b"JUNK", 3) + b"abc"
    wav_missing_pad = _build_custom_wav(extra_chunks=odd_missing_pad)
    with pytest.raises(InvalidAudioError):
        validate_audio_input(audio_data=wav_missing_pad, audio_format="wav", sample_rate=16000, channels=1)
