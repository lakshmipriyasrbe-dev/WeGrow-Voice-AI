import asyncio
import base64
import hashlib
import http.client
import io
import json
import logging
import socket
import struct
import sys
import time
import urllib.request
import httpx
import pytest
from fastapi.testclient import TestClient

from app.ai import KnowledgeGroundedConversationEngine, MockLLMProvider, OpenAIProvider
from app.config.settings import Settings
from app.main import create_app
from app.schemas.speech_bridge import MAX_AUDIO_BASE64_LENGTH
from app.speech import (
    MAX_AUDIO_BYTES,
    MockSTTProvider,
    MockSttFixture,
    MockTTSProvider,
    SpeechConversationPipelineService,
    SpeechRecognitionRequest,
    SpeechRecognitionResult,
    build_minimal_wav_bytes,
    validate_audio_input,
)
from app.speech.stt.base import BaseSpeechToTextProvider
from app.utils.internal_auth import (
    build_canonical_signing_string,
    compute_body_sha256_hex,
    compute_hmac_signature_hex,
)
from app.utils.logging import JsonRedactingFormatter

TEST_INTERNAL_SECRET = "test_internal_shared_secret_step6d_stage1_minimum_32_chars_001"


def _make_app(
    *,
    speech_turn_timeout_seconds: float = 15.0,
    speech_internal_max_json_bytes: int = 2 * 1024 * 1024,
):
    settings = Settings(
        _env_file=None,
        APP_ENV="test",
        SIMULATION_ENDPOINTS_ENABLED=False,
        INTERNAL_SERVICE_SECRET=TEST_INTERNAL_SECRET,
        INTERNAL_AUTH_MAX_SKEW_SECONDS=60,
        SPEECH_TURN_TIMEOUT_SECONDS=speech_turn_timeout_seconds,
        SPEECH_INTERNAL_MAX_JSON_BYTES=speech_internal_max_json_bytes,
    )
    return create_app(settings_override=settings)


def _sign_request(
    path: str,
    raw_body: bytes,
    *,
    nonce: str,
    timestamp: str | None = None,
    secret: str = TEST_INTERNAL_SECRET,
    correlation_id: str = "corr_6d_stage1_001",
    signature_override: str | None = None,
) -> dict[str, str]:
    ts = timestamp if timestamp is not None else str(int(time.time()))
    canonical = build_canonical_signing_string(
        method="POST",
        path=path,
        timestamp=ts,
        nonce=nonce,
        body_sha256_hex=compute_body_sha256_hex(raw_body),
    )
    sig = signature_override if signature_override is not None else compute_hmac_signature_hex(secret, canonical)
    return {
        "Content-Type": "application/json",
        "X-Internal-Timestamp": ts,
        "X-Internal-Nonce": nonce,
        "X-Internal-Signature": sig,
        "X-Correlation-Id": correlation_id,
    }


def _build_ogg_fixture_bytes() -> bytes:
    header = struct.pack("<4sBBqIIIB", b"OggS", 0, 0x02, 0, 1, 0, 0, 1)
    seg_body = struct.pack("<8sBII", b"OpusHead", 1, 1, 16000)
    return header + bytes([len(seg_body)]) + seg_body


def _build_speech_turn_payload(
    *,
    session_id: str = "67b000000000000000000001",
    turn_id: str = "turn_6d_001",
    turn_index: int = 1,
    request_id: str = "req_6d_001",
    audio_bytes: bytes | None = None,
    audio_base64_override: str | None = None,
    audio_format: str = "wav",
    sample_rate: int = 16000,
    channels: int = 1,
    language_hint: str | None = "en",
    language: str = "en",
    output_audio_format: str = "wav",
    output_sample_rate: int = 16000,
    output_channels: int = 1,
    execution_mode: str = "simulated",
    stt_metadata: dict | None = None,
    tts_metadata: dict | None = None,
) -> dict:
    raw = audio_bytes if audio_bytes is not None else build_minimal_wav_bytes(sample_rate=sample_rate, channels=channels)
    encoded = audio_base64_override if audio_base64_override is not None else base64.b64encode(raw).decode("ascii")
    return {
        "correlationId": "corr_6d_stage1_001",
        "executionMode": execution_mode,
        "callSessionId": session_id,
        "turnId": turn_id,
        "turnIndex": turn_index,
        "requestId": request_id,
        "audioDataBase64": encoded,
        "audioFormat": audio_format,
        "sampleRate": sample_rate,
        "channels": channels,
        "languageHint": language_hint,
        "outputAudioFormat": output_audio_format,
        "outputSampleRate": output_sample_rate,
        "outputChannels": output_channels,
        "voiceId": "default",
        "speakingRate": 1.0,
        "sttMetadata": stt_metadata or {},
        "ttsMetadata": tts_metadata or {},
        "language": language,
        "conversationStage": "course_guidance",
        "recentHistory": [],
        "agentConfig": {
            "agentId": "agent_6d_01",
            "agentVersion": 1,
            "name": "WeGrow Counsellor",
            "identity": "WeGrow Admissions Assistant",
            "roleTitle": "Admissions Counsellor AI",
            "personalityStyle": "Warm and clear",
            "welcomeGreeting": "Vanakkam! Welcome to WeGrow Skill Campus.",
            "primaryLanguage": "ta-en",
            "supportedLanguages": ["ta", "en", "ta-en"],
        },
        "approvedKnowledge": [
            {
                "knowledgeBaseId": "kb_fees_6d",
                "seriesId": "series_fees_6d",
                "version": 1,
                "type": "policy",
                "title": "Sample Tuition Fee Policy",
                "summary": "Full Stack fee is Rs 45,000 in 2 installments.",
                "content": "Approved tuition fee is Rs 45,000 with 2-part installment option.",
                "language": "en",
                "status": "approved",
            }
        ],
    }


def test_successful_simulated_speech_turn_and_zero_external_network_or_mongo(monkeypatch):
    def _is_loopback_host(host: str | None) -> bool:
        normalized = str(host or "").strip().lower()
        return normalized in ("127.0.0.1", "::1", "localhost")

    def _is_loopback_addr(address) -> bool:
        if isinstance(address, tuple) and len(address) >= 1:
            return _is_loopback_host(address[0])
        return False

    orig_socket_connect = socket.socket.connect
    orig_create_connection = socket.create_connection

    def guarded_socket_connect(sock_self, address):
        if not _is_loopback_addr(address):
            raise AssertionError(f"Prohibited external socket.connect attempted: {address!r}")
        return orig_socket_connect(sock_self, address)

    def guarded_create_connection(address, *args, **kwargs):
        if not _is_loopback_addr(address):
            raise AssertionError(f"Prohibited external socket.create_connection attempted: {address!r}")
        return orig_create_connection(address, *args, **kwargs)

    def guarded_http_client_send(client_self, request_obj, *args, **kwargs):
        if not _is_loopback_host(getattr(request_obj.url, "host", None)):
            raise AssertionError(f"Prohibited external httpx call attempted: {request_obj.url}")
        raise AssertionError(f"Unexpected httpx call inside Step 6D Python runtime: {request_obj.url}")

    async def guarded_async_http_send(client_self, request_obj, *args, **kwargs):
        if not _is_loopback_host(getattr(request_obj.url, "host", None)):
            raise AssertionError(f"Prohibited external httpx async call attempted: {request_obj.url}")
        raise AssertionError(f"Unexpected async httpx call inside Step 6D Python runtime: {request_obj.url}")

    def guarded_http_conn_connect(conn_self, *args, **kwargs):
        if not _is_loopback_host(getattr(conn_self, "host", None)):
            raise AssertionError(f"Prohibited external http.client connection: {conn_self.host!r}")
        raise AssertionError(f"Unexpected http.client connection: {conn_self.host!r}")

    def block_urllib(url_or_req, *args, **kwargs):
        raise AssertionError(f"Prohibited urllib.request.urlopen attempted: {url_or_req!r}")

    def block_openai(*_args, **_kwargs):
        raise AssertionError("OpenAIProvider must not execute.")

    app = _make_app()
    session_id = "67b000000000000000000001"
    path = f"/internal/v1/calls/{session_id}/speech-turns"
    raw_audio = build_minimal_wav_bytes(sample_rate=16000, channels=1)
    expected_in_sha = hashlib.sha256(raw_audio).hexdigest()

    payload = _build_speech_turn_payload(
        session_id=session_id,
        turn_id="turn_6d_success_01",
        request_id="req_6d_en_success",
        audio_bytes=raw_audio,
        audio_format="wav",
        language_hint="en",
        language="en",
    )
    raw_body = json.dumps(payload).encode("utf-8")
    headers = _sign_request(path, raw_body, nonce="nonce_6d_success_0001")

    with TestClient(app) as client:
        with monkeypatch.context() as mp:
            mp.setattr(socket.socket, "connect", guarded_socket_connect)
            mp.setattr(socket, "create_connection", guarded_create_connection)
            mp.setattr(httpx.Client, "send", guarded_http_client_send)
            mp.setattr(httpx.AsyncClient, "send", guarded_async_http_send)
            mp.setattr(http.client.HTTPConnection, "connect", guarded_http_conn_connect)
            mp.setattr(http.client.HTTPSConnection, "connect", guarded_http_conn_connect)
            mp.setattr(urllib.request, "urlopen", block_urllib)
            mp.setattr(OpenAIProvider, "generate_structured_turn", block_openai)

            # Prove network guards are active and reject external connections cleanly
            with pytest.raises(AssertionError, match="Prohibited external"):
                socket.create_connection(("8.8.8.8", 443), timeout=0.1)

            with pytest.raises(AssertionError, match="Prohibited external socket.connect"):
                tmp_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                try:
                    tmp_sock.connect(("8.8.8.8", 443))
                finally:
                    tmp_sock.close()

            with pytest.raises(AssertionError, match="Prohibited urllib.request.urlopen"):
                urllib.request.urlopen("https://api.openai.com/v1/responses")

            # Simulated speech-turn works strictly offline while external network paths remain blocked
            res = client.post(path, content=raw_body, headers=headers)

    assert res.status_code == 200
    assert res.headers.get("X-Correlation-Id") == "corr_6d_stage1_001"
    body = res.json()

    assert body["callSessionId"] == session_id
    assert body["turnId"] == "turn_6d_success_01"
    assert body["executionMode"] == "simulated"
    assert body["isSimulated"] is True
    assert body["liveCallingEnabled"] is False
    assert body["recordingEnabled"] is False
    assert body["sttEnabled"] is False
    assert body["ttsEnabled"] is False
    assert body["llmEnabled"] is False
    assert body["stt"]["provider"] == "mock_stt"
    assert body["stt"]["inputAudioSha256"] == expected_in_sha
    assert body["stt"]["inputAudioBytes"] == len(raw_audio)
    assert body["stt"]["durationValidated"] is True
    assert body["stt"]["inputDurationMs"] >= 1
    assert body["providerMeta"]["provider"] == "mock"
    assert body["assistantMessage"].strip() != ""

    out_audio = base64.b64decode(body["tts"]["outputAudioBase64"], validate=True)
    assert len(out_audio) == body["tts"]["outputAudioBytes"]
    assert hashlib.sha256(out_audio).hexdigest() == body["pipelineMeta"]["output_audio_sha256"]
    validated_out = validate_audio_input(
        audio_data=out_audio,
        audio_format=body["tts"]["audioFormat"],
        sample_rate=body["tts"]["sampleRate"],
        channels=body["tts"]["channels"],
    )
    assert validated_out.payload_bytes == len(out_audio)

    # Confirm all 9 flags remain False and zero MongoDB drivers loaded
    settings = app.state.settings
    assert settings.live_calling_enabled is False
    assert settings.recording_enabled is False
    assert settings.stt_enabled is False
    assert settings.tts_enabled is False
    assert settings.llm_enabled is False
    assert settings.openai_enabled is False
    assert settings.sarvam_enabled is False
    assert settings.direct_db_access_enabled is False
    assert settings.run_openai_manual_test is False
    assert "pymongo" not in sys.modules
    assert "motor" not in sys.modules


def test_hmac_security_signature_timestamp_nonce_replay_body_hash_and_session_mismatch(
    monkeypatch,
):
    app = _make_app()
    session_id = "67b000000000000000000002"
    path = f"/internal/v1/calls/{session_id}/speech-turns"
    payload = _build_speech_turn_payload(session_id=session_id, request_id="req_6d_sec_01")
    raw_body = json.dumps(payload).encode("utf-8")

    pipeline_calls = 0
    orig_process = app.state.simulated_speech_pipeline.process_simulated_speech_turn

    async def spy_process(req):
        nonlocal pipeline_calls
        pipeline_calls += 1
        return await orig_process(req)

    monkeypatch.setattr(
        app.state.simulated_speech_pipeline, "process_simulated_speech_turn", spy_process
    )

    with TestClient(app) as client:
        # 1. Missing auth
        assert client.post(path, content=raw_body).status_code == 401
        assert pipeline_calls == 0

        # 2. Invalid HMAC signature
        bad_sig_headers = _sign_request(
            path, raw_body, nonce="nonce_6d_bad_sig_001", secret="wrong_secret_at_least_32_characters_long"
        )
        r_bad_sig = client.post(path, content=raw_body, headers=bad_sig_headers)
        assert r_bad_sig.status_code == 401
        assert r_bad_sig.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"
        assert pipeline_calls == 0

        # 3. Expired timestamp & malformed timestamp
        expired_headers = _sign_request(
            path, raw_body, nonce="nonce_6d_expired_001", timestamp=str(int(time.time()) - 300)
        )
        r_expired = client.post(path, content=raw_body, headers=expired_headers)
        assert r_expired.status_code == 401
        assert r_expired.json()["error"]["code"] == "EXPIRED_INTERNAL_TIMESTAMP"
        assert pipeline_calls == 0

        bad_ts_headers = _sign_request(
            path, raw_body, nonce="nonce_6d_badts_001", timestamp="notanepoch"
        )
        r_bad_ts = client.post(path, content=raw_body, headers=bad_ts_headers)
        assert r_bad_ts.status_code == 401
        assert r_bad_ts.json()["error"]["code"] == "INVALID_INTERNAL_TIMESTAMP"
        assert pipeline_calls == 0

        # 4. Invalid nonce format
        bad_nonce_headers = _sign_request(path, raw_body, nonce="short")
        r_bad_nonce = client.post(path, content=raw_body, headers=bad_nonce_headers)
        assert r_bad_nonce.status_code == 401
        assert r_bad_nonce.json()["error"]["code"] == "INVALID_INTERNAL_NONCE"
        assert pipeline_calls == 0

        # 5. Request-body hash mismatch (body altered after signing)
        tamper_headers = _sign_request(path, raw_body, nonce="nonce_6d_tamper_001")
        tampered_payload = {**payload, "turnIndex": 9}
        r_tamper = client.post(
            path, content=json.dumps(tampered_payload).encode("utf-8"), headers=tamper_headers
        )
        assert r_tamper.status_code == 401
        assert r_tamper.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"
        assert pipeline_calls == 0

        # 6. Replay nonce rejected without reaching speech pipeline
        valid_headers = _sign_request(path, raw_body, nonce="nonce_6d_replay_001")
        assert client.post(path, content=raw_body, headers=valid_headers).status_code == 200
        assert pipeline_calls == 1
        r_replay = client.post(path, content=raw_body, headers=valid_headers)
        assert r_replay.status_code == 401
        assert r_replay.json()["error"]["code"] == "REPLAYED_INTERNAL_NONCE"
        assert pipeline_calls == 1

        # 7. Canonical path + query string handling works when matching and fails when tampered
        query_path = f"{path}?trace=1"
        query_headers = _sign_request(query_path, raw_body, nonce="nonce_6d_query_0001")
        assert client.post(query_path, content=raw_body, headers=query_headers).status_code == 200
        assert pipeline_calls == 2

        bad_query_headers = _sign_request(query_path, raw_body, nonce="nonce_6d_query_bad_1")
        r_bad_query = client.post(f"{path}?trace=2", content=raw_body, headers=bad_query_headers)
        assert r_bad_query.status_code == 401
        assert r_bad_query.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"
        assert pipeline_calls == 2

        # 8. Path vs body session ID mismatch
        mismatched = _build_speech_turn_payload(session_id="67b000000000000000000099")
        raw_mismatch = json.dumps(mismatched).encode("utf-8")
        mismatch_headers = _sign_request(path, raw_mismatch, nonce="nonce_6d_mismatch_001")
        r_mismatch = client.post(path, content=raw_mismatch, headers=mismatch_headers)
        assert r_mismatch.status_code == 400
        assert r_mismatch.json()["error"]["code"] == "SESSION_ID_MISMATCH"
        assert pipeline_calls == 2

        # 9. Non-simulated executionMode rejected cleanly
        live_payload = _build_speech_turn_payload(session_id=session_id, execution_mode="live")
        raw_live = json.dumps(live_payload).encode("utf-8")
        live_headers = _sign_request(path, raw_live, nonce="nonce_6d_live_reject_01")
        r_live = client.post(path, content=raw_live, headers=live_headers)
        assert r_live.status_code == 422
        assert r_live.json()["error"]["code"] == "VALIDATION_ERROR"
        assert pipeline_calls == 2


def test_audio_validation_formats_sizes_wav_pcm16_duration_and_ogg_explicit_absence():
    app = _make_app()
    session_id = "67b000000000000000000003"
    path = f"/internal/v1/calls/{session_id}/speech-turns"

    with TestClient(app) as client:
        # 1. Unsupported format (e.g., mp3)
        mp3_payload = _build_speech_turn_payload(
            session_id=session_id, audio_format="mp3", request_id="req_6d_mp3"
        )
        raw_mp3 = json.dumps(mp3_payload).encode("utf-8")
        r_mp3 = client.post(path, content=raw_mp3, headers=_sign_request(path, raw_mp3, nonce="nonce_6d_mp3_0001"))
        assert r_mp3.status_code == 422
        assert r_mp3.json()["error"]["code"] == "VALIDATION_ERROR"

        # 2. Empty audio payload (zero decoded bytes)
        empty_b64 = base64.b64encode(b"").decode("ascii")
        empty_payload = _build_speech_turn_payload(
            session_id=session_id, audio_base64_override=empty_b64 or "AA==", request_id="req_6d_empty"
        )
        # Send strictly 0 bytes via empty b64 padded or malformed b64 check
        empty_payload["audioDataBase64"] = "   "
        raw_empty = json.dumps(empty_payload).encode("utf-8")
        r_empty = client.post(path, content=raw_empty, headers=_sign_request(path, raw_empty, nonce="nonce_6d_empty_0001"))
        assert r_empty.status_code == 422

        # 3. Malformed Base64 must fail sanitized without echoing input back
        bad_b64_marker = "CORRUPT_NOT_BASE64_SECRET_STRING!!"
        bad_b64_payload = _build_speech_turn_payload(
            session_id=session_id, audio_base64_override=bad_b64_marker, request_id="req_6d_badb64"
        )
        raw_bad_b64 = json.dumps(bad_b64_payload).encode("utf-8")
        r_bad_b64 = client.post(
            path, content=raw_bad_b64, headers=_sign_request(path, raw_bad_b64, nonce="nonce_6d_badb64_001")
        )
        assert r_bad_b64.status_code == 400
        assert r_bad_b64.json()["error"]["code"] == "INVALID_AUDIO"
        assert bad_b64_marker not in r_bad_b64.text

        # 4. Oversized audio (> MAX_AUDIO_BYTES = 1 MiB) -> 422/413 without spilling audio
        too_big_bytes = b"\x00\x01" * ((MAX_AUDIO_BYTES // 2) + 8)
        too_big_b64 = base64.b64encode(too_big_bytes).decode("ascii")
        assert len(too_big_b64) > MAX_AUDIO_BASE64_LENGTH
        too_big_payload = _build_speech_turn_payload(
            session_id=session_id,
            audio_format="pcm16",
            audio_base64_override=too_big_b64,
            request_id="req_6d_toobig",
        )
        raw_big = json.dumps(too_big_payload).encode("utf-8")
        r_big = client.post(path, content=raw_big, headers=_sign_request(path, raw_big, nonce="nonce_6d_toobig_001"))
        assert r_big.status_code in (413, 422)

        # 5. Invalid WAV container & invalid unaligned PCM16
        corrupt_wav = _build_speech_turn_payload(
            session_id=session_id,
            audio_bytes=b"%PDF-1.7-FAKE_AUDIO_HEADER_SPOOFED_AS_WAV_BYTES",
            audio_format="wav",
            request_id="req_6d_badwav",
        )
        raw_cwav = json.dumps(corrupt_wav).encode("utf-8")
        r_cwav = client.post(path, content=raw_cwav, headers=_sign_request(path, raw_cwav, nonce="nonce_6d_badwav_001"))
        assert r_cwav.status_code == 400
        assert r_cwav.json()["error"]["code"] == "INVALID_AUDIO"

        # 5b. Non-PCM16 WAV (IEEE float tag 3) and mismatched RIFF size rejected over HTTP
        fmt_float = struct.pack("<4sIHHIIHH", b"fmt ", 16, 3, 1, 16000, 64000, 4, 32)
        data_float = struct.pack("<4sI", b"data", 320) + (b"\x00" * 320)
        float_body = b"WAVE" + fmt_float + data_float
        float_wav = struct.pack("<4sI", b"RIFF", len(float_body)) + float_body
        r_float = client.post(
            path,
            content=(
                raw_float := json.dumps(
                    _build_speech_turn_payload(
                        session_id=session_id, audio_bytes=float_wav, audio_format="wav", request_id="req_6d_float"
                    )
                ).encode("utf-8")
            ),
            headers=_sign_request(path, raw_float, nonce="nonce_6d_float_0001"),
        )
        assert r_float.status_code == 415
        assert r_float.json()["error"]["code"] == "UNSUPPORTED_AUDIO_FORMAT"

        bad_riff_wav = build_minimal_wav_bytes() + b"\x00\x00"
        r_bad_riff = client.post(
            path,
            content=(
                raw_br := json.dumps(
                    _build_speech_turn_payload(
                        session_id=session_id, audio_bytes=bad_riff_wav, audio_format="wav", request_id="req_6d_badriff"
                    )
                ).encode("utf-8")
            ),
            headers=_sign_request(path, raw_br, nonce="nonce_6d_badriff_001"),
        )
        assert r_bad_riff.status_code == 400
        assert r_bad_riff.json()["error"]["code"] == "INVALID_AUDIO"

        bad_pcm = _build_speech_turn_payload(
            session_id=session_id,
            audio_bytes=b"\x01\x02\x03",  # Odd byte count -> invalid 16-bit PCM frame alignment
            audio_format="pcm16",
            request_id="req_6d_badpcm",
        )
        raw_bpcm = json.dumps(bad_pcm).encode("utf-8")
        r_bpcm = client.post(path, content=raw_bpcm, headers=_sign_request(path, raw_bpcm, nonce="nonce_6d_badpcm_001"))
        assert r_bpcm.status_code == 400
        assert r_bpcm.json()["error"]["code"] == "INVALID_AUDIO"

        # 6. WAV / PCM16 duration exceeding 60 seconds (at 8kHz mono, 60.5s = 968,000 bytes < 1 MiB)
        over_60s_pcm = b"\x01\x00" * (8000 * 60 + 4000)  # 968,000 bytes < MAX_AUDIO_BYTES
        assert len(over_60s_pcm) < MAX_AUDIO_BYTES
        over_60s_payload = _build_speech_turn_payload(
            session_id=session_id,
            audio_bytes=over_60s_pcm,
            audio_format="pcm16",
            sample_rate=8000,
            channels=1,
            request_id="req_6d_over60s",
        )
        raw_over60 = json.dumps(over_60s_payload).encode("utf-8")
        r_over60 = client.post(
            path, content=raw_over60, headers=_sign_request(path, raw_over60, nonce="nonce_6d_over60s_001")
        )
        assert r_over60.status_code == 422
        assert r_over60.json()["error"]["code"] == "AUDIO_DURATION_EXCEEDED"

        # 6b. WAV container duration exceeding 60 seconds also rejected cleanly
        over_60s_wav = build_minimal_wav_bytes(pcm_samples=over_60s_pcm, sample_rate=8000, channels=1)
        assert len(over_60s_wav) < MAX_AUDIO_BYTES
        over_60s_wav_payload = _build_speech_turn_payload(
            session_id=session_id,
            audio_bytes=over_60s_wav,
            audio_format="wav",
            sample_rate=8000,
            channels=1,
            request_id="req_6d_over60s_wav",
        )
        raw_over60_wav = json.dumps(over_60s_wav_payload).encode("utf-8")
        r_over60_wav = client.post(
            path,
            content=raw_over60_wav,
            headers=_sign_request(path, raw_over60_wav, nonce="nonce_6d_over60wav_1"),
        )
        assert r_over60_wav.status_code == 422
        assert r_over60_wav.json()["error"]["code"] == "AUDIO_DURATION_EXCEEDED"

        # 7. OGG structural check: succeeds cleanly while explicitly reporting durationValidated=False
        ogg_payload = _build_speech_turn_payload(
            session_id=session_id,
            audio_bytes=_build_ogg_fixture_bytes(),
            audio_format="ogg",
            output_audio_format="ogg",
            request_id="req_6d_ogg_ok",
        )
        raw_ogg = json.dumps(ogg_payload).encode("utf-8")
        r_ogg = client.post(path, content=raw_ogg, headers=_sign_request(path, raw_ogg, nonce="nonce_6d_ogg_0001"))
        assert r_ogg.status_code == 200
        ogg_body = r_ogg.json()
        assert ogg_body["stt"]["durationValidated"] is False
        assert ogg_body["stt"]["inputDurationMs"] is None
        assert ogg_body["tts"]["metadata"]["oggHeaderDoesNotGuaranteeCodecDecodable"] is True
        assert ogg_body["tts"]["metadata"]["durationIsSyntheticEstimateOnly"] is True


def test_transcript_validation_provider_failures_timeout_size_cap_and_log_privacy():
    # A. Tight timeout app (0.05s) + slow async STT adapter -> 504 SPEECH_PIPELINE_TIMEOUT
    class _SlowSTT(BaseSpeechToTextProvider):
        @property
        def provider_name(self) -> str:
            return "slow_mock_stt"

        async def transcribe(self, request: SpeechRecognitionRequest) -> SpeechRecognitionResult:
            await asyncio.sleep(0.25)
            return SpeechRecognitionResult(
                request_id=request.request_id,
                transcript="Too late",
                detected_language="en",
                provider=self.provider_name,
            )

    timeout_app = _make_app(speech_turn_timeout_seconds=0.05)
    timeout_app.state.simulated_speech_pipeline = SpeechConversationPipelineService(
        stt_provider=_SlowSTT(),
        conversation_engine=timeout_app.state.grounded_conversation_engine,
        tts_provider=MockTTSProvider(),
    )

    session_id = "67b000000000000000000004"
    path = f"/internal/v1/calls/{session_id}/speech-turns"
    with TestClient(timeout_app) as timeout_client:
        t_payload = _build_speech_turn_payload(session_id=session_id, request_id="req_6d_timeout")
        t_raw = json.dumps(t_payload).encode("utf-8")
        r_timeout = timeout_client.post(
            path, content=t_raw, headers=_sign_request(path, t_raw, nonce="nonce_6d_timeout_001")
        )
        assert r_timeout.status_code == 504
        assert r_timeout.json()["error"]["code"] == "SPEECH_PIPELINE_TIMEOUT"

    # B. Strict JSON envelope cap -> 413 SPEECH_PAYLOAD_TOO_LARGE
    small_cap_app = _make_app(speech_internal_max_json_bytes=4096)
    with TestClient(small_cap_app) as cap_client:
        big_wav = build_minimal_wav_bytes(pcm_samples=b"\x01\x00" * 3000)
        cap_payload = _build_speech_turn_payload(
            session_id=session_id, audio_bytes=big_wav, request_id="req_6d_jsoncap"
        )
        cap_raw = json.dumps(cap_payload).encode("utf-8")
        assert len(cap_raw) > 4096
        r_cap = cap_client.post(
            path, content=cap_raw, headers=_sign_request(path, cap_raw, nonce="nonce_6d_jsoncap_001")
        )
        assert r_cap.status_code == 413
        assert r_cap.json()["error"]["code"] == "SPEECH_PAYLOAD_TOO_LARGE"

    # C. Transcript failures, STT/TTS failures, and privacy logging audit
    app = _make_app()
    secret_long_transcript = "SECRET_OVER_LIMIT_TEXT " + ("Z" * 2050)
    app.state.simulated_speech_pipeline = SpeechConversationPipelineService(
        stt_provider=MockSTTProvider(
            fixtures={
                "req_6d_too_long": MockSttFixture(
                    transcript=secret_long_transcript,
                    detected_language="en",
                    confidence=0.9,
                    status="success",
                ),
            }
        ),
        conversation_engine=app.state.grounded_conversation_engine,
        tts_provider=MockTTSProvider(),
    )

    log_stream = io.StringIO()
    handler = logging.StreamHandler(log_stream)
    handler.setFormatter(JsonRedactingFormatter())
    internal_logger = logging.getLogger("wegrow.ai_engine")
    internal_logger.addHandler(handler)
    internal_logger.setLevel(logging.INFO)

    try:
        with TestClient(app) as client:
            # Silence / no_speech -> 422 EMPTY_STT_TRANSCRIPT
            sil_payload = _build_speech_turn_payload(
                session_id=session_id,
                request_id="req_6d_silence",
                stt_metadata={"mock_scenario": "silence"},
            )
            sil_raw = json.dumps(sil_payload).encode("utf-8")
            r_sil = client.post(path, content=sil_raw, headers=_sign_request(path, sil_raw, nonce="nonce_6d_sil_0001"))
            assert r_sil.status_code == 422
            assert r_sil.json()["error"]["code"] == "EMPTY_STT_TRANSCRIPT"

            # Over 2000 chars -> 422 TRANSCRIPT_TOO_LONG without leaking transcript text
            long_payload = _build_speech_turn_payload(
                session_id=session_id, request_id="req_6d_too_long"
            )
            long_raw = json.dumps(long_payload).encode("utf-8")
            r_long = client.post(
                path, content=long_raw, headers=_sign_request(path, long_raw, nonce="nonce_6d_long_0001")
            )
            assert r_long.status_code == 422
            assert r_long.json()["error"]["code"] == "TRANSCRIPT_TOO_LONG"
            assert "SECRET_OVER_LIMIT_TEXT" not in r_long.text

            # STT timeout error -> 504 STT_TIMEOUT
            stt_to_payload = _build_speech_turn_payload(
                session_id=session_id,
                request_id="req_6d_stt_to",
                stt_metadata={"mock_scenario": "timeout"},
            )
            stt_to_raw = json.dumps(stt_to_payload).encode("utf-8")
            r_stt_to = client.post(
                path,
                content=stt_to_raw,
                headers=_sign_request(path, stt_to_raw, nonce="nonce_6d_sttto_0001"),
            )
            assert r_stt_to.status_code == 504
            assert r_stt_to.json()["error"]["code"] == "STT_TIMEOUT"

            # TTS provider error -> 502 TTS_PROVIDER_ERROR
            tts_err_payload = _build_speech_turn_payload(
                session_id=session_id,
                request_id="req_6d_tts_err",
                tts_metadata={"mock_scenario": "provider_error"},
            )
            tts_err_raw = json.dumps(tts_err_payload).encode("utf-8")
            r_tts_err = client.post(
                path,
                content=tts_err_raw,
                headers=_sign_request(path, tts_err_raw, nonce="nonce_6d_ttserr_001"),
            )
            assert r_tts_err.status_code == 502
            assert r_tts_err.json()["error"]["code"] == "TTS_PROVIDER_ERROR"

        logs = log_stream.getvalue()
        assert "SECRET_OVER_LIMIT_TEXT" not in logs
        assert TEST_INTERNAL_SECRET not in logs
        assert "RIFF" not in logs
    finally:
        internal_logger.removeHandler(handler)


def test_step6e_multilingual_kb_opt_out_ambiguous_and_handover_scenarios():
    app = _make_app()
    session_id = "67b000000000000000000005"
    path = f"/internal/v1/calls/{session_id}/speech-turns"

    with TestClient(app) as client:
        # 1. Knowledge-grounded fee responses in Tamil, English, and Tanglish
        for idx, (scenario, lang, hint) in enumerate(
            [
                ("tamil_fees", "ta", "ta"),
                ("english_fees", "en", "en"),
                ("tanglish_fees", "ta-en", "ta-en"),
            ],
            start=1,
        ):
            payload = _build_speech_turn_payload(
                session_id=session_id,
                turn_id=f"turn_6e_kb_{idx}",
                turn_index=idx,
                request_id=f"req_6e_kb_{idx}",
                language_hint=hint,
                language=lang,
                stt_metadata={"mock_scenario": scenario},
            )
            raw = json.dumps(payload).encode("utf-8")
            res = client.post(
                path,
                content=raw,
                headers=_sign_request(path, raw, nonce=f"nonce_6e_kb_{idx:04d}"),
            )
            assert res.status_code == 200
            body = res.json()
            assert body["detectedLanguage"] == lang
            assert "kb_fees_6d" in body["citedKnowledgeIds"]
            assert body["optOutDetected"] is False
            assert body["ambiguousRefusal"] is False
            assert body["requiresHumanHandover"] is False
            assert body["llmEnabled"] is False
            assert body["sttEnabled"] is False
            assert body["ttsEnabled"] is False
            out_bytes = base64.b64decode(body["tts"]["outputAudioBase64"], validate=True)
            assert hashlib.sha256(out_bytes).hexdigest() == body["pipelineMeta"]["output_audio_sha256"]

        # 2. Explicit opt-out across EN / TA / Tanglish
        for idx, (scenario, lang, hint) in enumerate(
            [
                ("opt_out_en", "en", "en"),
                ("opt_out_ta", "ta", "ta"),
                ("opt_out_tanglish", "ta-en", "ta-en"),
            ],
            start=1,
        ):
            payload = _build_speech_turn_payload(
                session_id=session_id,
                turn_id=f"turn_6e_opt_{idx}",
                turn_index=idx + 3,
                request_id=f"req_6e_opt_{idx}",
                language_hint=hint,
                language=lang,
                stt_metadata={"mock_scenario": scenario},
            )
            raw = json.dumps(payload).encode("utf-8")
            res = client.post(
                path,
                content=raw,
                headers=_sign_request(path, raw, nonce=f"nonce_6e_opt_{idx:04d}"),
            )
            assert res.status_code == 200
            body = res.json()
            assert body["optOutDetected"] is True
            assert body["optOutConfidence"] == "explicit"
            assert body["ambiguousRefusal"] is False
            assert body["conversationStage"] == "opted_out"
            assert body["citedKnowledgeIds"] == []

        # 3. Ambiguous refusals across EN / TA / Tanglish (must NOT set optOutDetected)
        for idx, (scenario, lang, hint) in enumerate(
            [
                ("ambiguous_refusal_en", "en", "en"),
                ("ambiguous_refusal_ta", "ta", "ta"),
                ("ambiguous_refusal_tanglish", "ta-en", "ta-en"),
            ],
            start=1,
        ):
            payload = _build_speech_turn_payload(
                session_id=session_id,
                turn_id=f"turn_6e_amb_{idx}",
                turn_index=idx + 6,
                request_id=f"req_6e_amb_{idx}",
                language_hint=hint,
                language=lang,
                stt_metadata={"mock_scenario": scenario},
            )
            raw = json.dumps(payload).encode("utf-8")
            res = client.post(
                path,
                content=raw,
                headers=_sign_request(path, raw, nonce=f"nonce_6e_amb_{idx:04d}"),
            )
            assert res.status_code == 200
            body = res.json()
            assert body["ambiguousRefusal"] is True
            assert body["optOutDetected"] is False
            assert body["optOutConfidence"] == "ambiguous"
            assert body["requiresHumanHandover"] is False

        # 4. Human handover across EN / TA / Tanglish
        for idx, (scenario, lang, hint) in enumerate(
            [
                ("handover_en", "en", "en"),
                ("handover_ta", "ta", "ta"),
                ("handover_tanglish", "ta-en", "ta-en"),
            ],
            start=1,
        ):
            payload = _build_speech_turn_payload(
                session_id=session_id,
                turn_id=f"turn_6e_handover_{idx}",
                turn_index=idx + 9,
                request_id=f"req_6e_ho_{idx}",
                language_hint=hint,
                language=lang,
                stt_metadata={"mock_scenario": scenario},
            )
            raw = json.dumps(payload).encode("utf-8")
            res = client.post(
                path,
                content=raw,
                headers=_sign_request(path, raw, nonce=f"nonce_6e_ho_{idx:04d}"),
            )
            assert res.status_code == 200
            body = res.json()
            assert body["requiresHumanHandover"] is True
            assert body["conversationStage"] == "handover"
            assert body["optOutDetected"] is False
