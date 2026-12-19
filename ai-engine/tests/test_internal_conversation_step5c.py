import hashlib
import hmac
import json
import time
from fastapi.testclient import TestClient

from app.config.settings import Settings
from app.main import create_app
from app.utils.internal_auth import compute_body_sha256_hex, compute_hmac_signature_hex, build_canonical_signing_string

TEST_INTERNAL_SECRET = "test_internal_shared_secret_step5c_minimum_32_characters_001"


def make_app():
    settings = Settings(
        _env_file=None,
        APP_ENV="test",
        SIMULATION_ENDPOINTS_ENABLED=False,
        INTERNAL_SERVICE_SECRET=TEST_INTERNAL_SECRET,
        INTERNAL_AUTH_MAX_SKEW_SECONDS=60,
    )
    return create_app(settings_override=settings)


def sign_post(path: str, payload: dict, *, nonce: str, correlation_id: str = "corr_5c_py_001"):
    raw_body = json.dumps(payload).encode("utf-8")
    ts = str(int(time.time()))
    canonical = build_canonical_signing_string(
        method="POST",
        path=path,
        timestamp=ts,
        nonce=nonce,
        body_sha256_hex=compute_body_sha256_hex(raw_body),
    )
    sig = compute_hmac_signature_hex(TEST_INTERNAL_SECRET, canonical)
    headers = {
        "Content-Type": "application/json",
        "X-Internal-Timestamp": ts,
        "X-Internal-Nonce": nonce,
        "X-Internal-Signature": sig,
        "X-Correlation-Id": correlation_id,
    }
    return raw_body, headers


def build_internal_turn_body(
    *,
    session_id: str = "67a000000000000000000001",
    turn_id: str = "turn_5c_001",
    turn_index: int = 1,
    message: str = "What is the Full Stack fee?",
    language: str = "en",
) -> dict:
    return {
        "correlationId": "corr_5c_py_001",
        "executionMode": "simulated",
        "callSessionId": session_id,
        "turnId": turn_id,
        "turnIndex": turn_index,
        "studentMessage": message,
        "language": language,
        "conversationStage": "greeting",
        "recentHistory": [],
        "agentConfig": {
            "agentId": "agent_5c_01",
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
                "knowledgeBaseId": "kb_fees_5c",
                "seriesId": "series_fees_5c",
                "version": 1,
                "type": "policy",
                "title": "Sample Tuition Fee Policy",
                "summary": "Tuition fee test rule",
                "content": "Synthetic fee rule is Rs 45,000 in 2 installments.",
                "language": "en",
                "status": "approved",
            }
        ],
    }


def test_internal_turn_route_requires_hmac_auth_and_rejects_session_mismatch():
    app = make_app()
    session_id = "67a000000000000000000001"
    path = f"/internal/v1/calls/{session_id}/turns"

    with TestClient(app) as client:
        # 1. Unauthenticated request blocked cleanly
        unauth = client.post(path, json=build_internal_turn_body(session_id=session_id))
        assert unauth.status_code == 401

        # 2. Path session mismatch blocked cleanly
        mismatched = build_internal_turn_body(session_id="67a000000000000000000099")
        raw_bad, headers_bad = sign_post(path, mismatched, nonce="nonce_5c_mismatch_001")
        bad_res = client.post(path, content=raw_bad, headers=headers_bad)
        assert bad_res.status_code == 400
        assert bad_res.json()["error"]["code"] == "SESSION_ID_MISMATCH"


def test_internal_turn_route_executes_offline_grounded_engine_with_all_flags_disabled():
    app = make_app()
    session_id = "67a000000000000000000002"
    path = f"/internal/v1/calls/{session_id}/turns"

    with TestClient(app) as client:
        payload = build_internal_turn_body(
            session_id=session_id,
            turn_id="turn_5c_fee_01",
            turn_index=2,
            message="What is the Full Stack tuition fee?",
        )
        raw, headers = sign_post(path, payload, nonce="nonce_5c_valid_001")
        res = client.post(path, content=raw, headers=headers)
        assert res.status_code == 200
        body = res.json()
        assert body["callSessionId"] == session_id
        assert body["turnId"] == "turn_5c_fee_01"
        assert body["executionMode"] == "simulated"
        assert body["isSimulated"] is True
        assert body["liveCallingEnabled"] is False
        assert body["recordingEnabled"] is False
        assert body["llmEnabled"] is False
        assert body["providerMeta"]["provider"] == "mock"
        assert "kb_fees_5c" in body["citedKnowledgeIds"]

        # Replay of HMAC nonce rejected cleanly by auth middleware
        replay_res = client.post(path, content=raw, headers=headers)
        assert replay_res.status_code == 401
