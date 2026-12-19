import asyncio
import hashlib
import hmac
import json
import logging
import time
import httpx
import pytest
from fastapi.testclient import TestClient

from app.config.settings import Settings
from app.main import create_app
from app.utils.internal_auth import (
    ReplayNonceStore,
    build_canonical_signing_string,
    compute_body_sha256_hex,
    compute_hmac_signature_hex,
)

TEST_INTERNAL_SECRET = "test_internal_shared_secret_minimum_32_characters_long_001"
ROTATED_NEXT_SECRET = "rotated_internal_shared_secret_minimum_32_characters_long_002"


def build_internal_execute_payload(
    *,
    idempotency_key: str = "idem_exec_step4_001",
    correlation_id: str = "corr_step4_001",
    call_session_id: str = "sess_internal_001",
    language: str = "ta-en",
    failure_mode: str = "none",
) -> dict:
    return {
        "idempotencyKey": idempotency_key,
        "correlationId": correlation_id,
        "callSessionId": call_session_id,
        "callQueueId": "queue_internal_001",
        "campaignId": "camp_internal_001",
        "leadId": "lead_internal_001",
        "attemptNumber": 1,
        "language": language,
        "agentSnapshotHash": "a" * 64,
        "agentConfig": {
            "agentId": "agent_001",
            "agentVersion": 1,
            "name": "WeGrow Counsellor AI",
            "identity": "WeGrow Admissions Assistant",
            "roleTitle": "Admissions Counsellor AI",
            "personalityStyle": "Warm and clear",
            "welcomeGreeting": "Vanakkam! Welcome to WeGrow Skill Campus.",
            "primaryLanguage": "ta-en",
            "supportedLanguages": ["ta", "en", "ta-en"],
            "complianceGuardrails": {
                "enforceDoNotCall": True,
                "requireConsentVerification": True,
                "honorOptOutImmediately": True,
                "forbidUnapprovedFeesOrDiscounts": True,
                "forbidPlacementGuarantees": True,
            },
        },
        "approvedKnowledge": [
            {
                "knowledgeBaseId": "kb_001",
                "seriesId": "series_001",
                "version": 1,
                "type": "course",
                "title": "Full Stack Program",
                "summary": "6 months practical training",
                "content": "Course duration is 6 months at WeGrow Skill Campus.",
                "language": "ta-en",
                "status": "approved",
            }
        ],
        "complianceMetadata": {
            "consentVerifiedByNode": True,
            "consentSource": "web_enquiry_form",
            "consentEvidenceRef": "FORM-2026-STEP4-01",
            "maskedMobile": "+91XXXXXX3210",
        },
        "executionMode": "simulated",
        "simulationFailureMode": failure_mode,
        "autoConnect": True,
        "terminateAfterSimulatedGreeting": True,
    }


def sign_headers(
    *,
    method: str,
    path: str,
    raw_body: bytes = b"",
    secret: str = TEST_INTERNAL_SECRET,
    timestamp: str | None = None,
    nonce: str | None = None,
    correlation_id: str = "corr_step4_test",
) -> dict[str, str]:
    ts = timestamp if timestamp is not None else str(int(time.time()))
    n = nonce if nonce is not None else f"nonce_{int(time.time() * 1000)}_{hashlib.sha256(path.encode()).hexdigest()[:12]}"
    canonical = build_canonical_signing_string(
        method=method,
        path=path,
        timestamp=ts,
        nonce=n,
        body_sha256_hex=compute_body_sha256_hex(raw_body),
    )
    sig = compute_hmac_signature_hex(secret, canonical)
    return {
        "X-Internal-Timestamp": ts,
        "X-Internal-Nonce": n,
        "X-Internal-Signature": sig,
        "X-Correlation-Id": correlation_id,
    }


def make_internal_app(*, secret: str = TEST_INTERNAL_SECRET, prev_secret: str = "", app_env: str = "production"):
    settings = Settings(
        _env_file=None,
        APP_ENV=app_env,
        SIMULATION_ENDPOINTS_ENABLED=False,
        INTERNAL_SERVICE_SECRET=secret,
        INTERNAL_SERVICE_PREVIOUS_SECRET=prev_secret,
        INTERNAL_AUTH_MAX_SKEW_SECONDS=60,
    )
    return create_app(settings_override=settings)


def test_internal_routes_fail_closed_when_secret_missing_or_placeholder():
    for bad_secret in ("", "too-short", "change_this_to_a_shared_internal_secret"):
        app = make_internal_app(secret=bad_secret)
        with TestClient(app) as client:
            res = client.get("/internal/v1/health")
            assert res.status_code == 503
            assert res.json()["error"]["code"] == "INTERNAL_AUTH_NOT_CONFIGURED"


def test_valid_hmac_internal_requests_and_secret_rotation():
    app = make_internal_app(secret=ROTATED_NEXT_SECRET, prev_secret=TEST_INTERNAL_SECRET)
    payload = build_internal_execute_payload()
    raw_body = json.dumps(payload).encode("utf-8")

    with TestClient(app) as client:
        # 1. Valid signed GET /internal/v1/health with empty body
        health_headers = sign_headers(
            method="GET",
            path="/internal/v1/health",
            secret=ROTATED_NEXT_SECRET,
            nonce="nonce_valid_health_0001",
            correlation_id="corr_health_01",
        )
        health_res = client.get("/internal/v1/health", headers=health_headers)
        assert health_res.status_code == 200
        assert health_res.headers["x-correlation-id"] == "corr_health_01"
        assert health_res.json()["authenticated"] is True
        assert health_res.json()["featureFlags"]["liveCallingEnabled"] is False

        # 2. Rotation: previous secret still accepted during dual-secret rotation window
        rot_headers = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_body,
            secret=TEST_INTERNAL_SECRET,
            nonce="nonce_valid_exec_0001",
            correlation_id="corr_step4_001",
        )
        rot_headers["Content-Type"] = "application/json"
        exec_res = client.post(
            "/internal/v1/calls/execute", content=raw_body, headers=rot_headers
        )
        assert exec_res.status_code == 200
        body = exec_res.json()
        assert body["mode"] == "simulated"
        assert body["isSimulated"] is True
        assert body["placeholderConversation"] is True
        assert body["liveCallingEnabled"] is False
        assert body["recordingEnabled"] is False
        assert body["llmUsed"] is False
        assert body["sttUsed"] is False
        assert body["ttsUsed"] is False
        assert body["lifecycleState"] == "completed"
        assert body["idempotentReplay"] is False
        assert body["correlationId"] == "corr_step4_001"
        assert exec_res.headers["x-correlation-id"] == "corr_step4_001"

        # 3. Local-only /simulation/v1/* stays blocked (403) even while /internal/v1/* works!
        sim_res = client.post("/simulation/v1/sessions", json={})
        assert sim_res.status_code == 403


def test_internal_auth_rejects_missing_invalid_expired_and_tampered_requests():
    app = make_internal_app()
    payload = build_internal_execute_payload(call_session_id="sess_auth_neg")
    raw_body = json.dumps(payload).encode("utf-8")

    with TestClient(app) as client:
        # Missing signature headers
        res_missing = client.post(
            "/internal/v1/calls/execute",
            content=raw_body,
            headers={"Content-Type": "application/json"},
        )
        assert res_missing.status_code == 401
        assert res_missing.json()["error"]["code"] == "MISSING_INTERNAL_SIGNATURE"

        # Invalid signature
        bad_sig_headers = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_body,
            nonce="nonce_invalid_sig_0001",
        )
        bad_sig_headers["X-Internal-Signature"] = "f" * 64
        bad_sig_headers["Content-Type"] = "application/json"
        res_bad_sig = client.post(
            "/internal/v1/calls/execute", content=raw_body, headers=bad_sig_headers
        )
        assert res_bad_sig.status_code == 401
        assert res_bad_sig.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"

        # Tampered body fails signature check even when headers look valid
        tamper_headers = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_body,
            nonce="nonce_tamper_body_0001",
        )
        tamper_headers["Content-Type"] = "application/json"
        tampered_payload = {**payload, "language": "ta"}
        res_tamper = client.post(
            "/internal/v1/calls/execute",
            content=json.dumps(tampered_payload).encode("utf-8"),
            headers=tamper_headers,
        )
        assert res_tamper.status_code == 401
        assert res_tamper.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"

        # Expired timestamp (past & future beyond 60s skew)
        for offset in (-120, 120):
            exp_ts = str(int(time.time()) + offset)
            exp_headers = sign_headers(
                method="POST",
                path="/internal/v1/calls/execute",
                raw_body=raw_body,
                timestamp=exp_ts,
                nonce=f"nonce_expired_{abs(offset)}_0001",
            )
            exp_headers["Content-Type"] = "application/json"
            res_exp = client.post(
                "/internal/v1/calls/execute", content=raw_body, headers=exp_headers
            )
            assert res_exp.status_code == 401
            assert res_exp.json()["error"]["code"] == "EXPIRED_INTERNAL_TIMESTAMP"

        # Invalid non-numeric timestamp
        inv_ts_headers = sign_headers(
            method="GET",
            path="/internal/v1/health",
            nonce="nonce_bad_ts_00001",
        )
        inv_ts_headers["X-Internal-Timestamp"] = "not-an-int"
        res_inv_ts = client.get("/internal/v1/health", headers=inv_ts_headers)
        assert res_inv_ts.status_code == 401
        assert res_inv_ts.json()["error"]["code"] == "INVALID_INTERNAL_TIMESTAMP"


def test_internal_auth_rejects_replay_and_untrusted_forwarded_headers():
    app = make_internal_app()
    with TestClient(app) as client:
        headers = sign_headers(
            method="GET",
            path="/internal/v1/health",
            nonce="nonce_replay_once_0001",
            correlation_id="corr_replay_1",
        )
        first = client.get("/internal/v1/health", headers=headers)
        assert first.status_code == 200

        # Exact same signed request replayed -> rejected 401 REPLAYED_INTERNAL_NONCE
        second = client.get("/internal/v1/health", headers=headers)
        assert second.status_code == 401
        assert second.json()["error"]["code"] == "REPLAYED_INTERNAL_NONCE"

        # Forwarded header cannot substitute for HMAC auth
        spoof_res = client.get(
            "/internal/v1/health",
            headers={"X-Forwarded-For": "127.0.0.1"},
        )
        assert spoof_res.status_code == 401


@pytest.mark.asyncio
async def test_concurrent_duplicate_nonce_allows_only_one_request():
    app = make_internal_app()
    headers = sign_headers(
        method="GET",
        path="/internal/v1/health",
        nonce="nonce_concurrent_race_0001",
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        r1, r2 = await asyncio.gather(
            client.get("/internal/v1/health", headers=headers),
            client.get("/internal/v1/health", headers=headers),
        )

    statuses = sorted([r1.status_code, r2.status_code])
    assert statuses == [200, 401]
    rejected = r1 if r1.status_code == 401 else r2
    assert rejected.json()["error"]["code"] == "REPLAYED_INTERNAL_NONCE"


def test_internal_execution_idempotency_replay_and_conflict():
    app = make_internal_app()
    payload = build_internal_execute_payload(
        idempotency_key="idem_step4_replay_001",
        call_session_id="sess_idem_001",
    )
    raw_body = json.dumps(payload).encode("utf-8")

    with TestClient(app) as client:
        h1 = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_body,
            nonce="nonce_idem_req_0001",
            correlation_id="corr_idem_1",
        )
        h1["Content-Type"] = "application/json"
        res1 = client.post("/internal/v1/calls/execute", content=raw_body, headers=h1)
        assert res1.status_code == 200
        assert res1.json()["idempotentReplay"] is False
        provider_call_id = res1.json()["providerCallId"]

        # Replay with same idempotencyKey + identical logical payload even if Node sends new retry CallSession / attemptNumber
        retry_payload = {
            **payload,
            "callSessionId": "sess_idem_002_retry",
            "attemptNumber": 2,
            "correlationId": "corr_idem_2",
        }
        raw_retry = json.dumps(retry_payload).encode("utf-8")
        h2 = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_retry,
            nonce="nonce_idem_req_0002",
            correlation_id="corr_idem_2",
        )
        h2["Content-Type"] = "application/json"
        res2 = client.post("/internal/v1/calls/execute", content=raw_retry, headers=h2)
        assert res2.status_code == 200
        assert res2.json()["idempotentReplay"] is True
        assert res2.json()["providerCallId"] == provider_call_id
        assert len(app.state.call_execution_service._sessions) == 1
        assert len(app.state.telephony_adapter._calls) == 1

        # Same idempotencyKey + DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
        modified_payload = {**payload, "language": "ta"}
        raw_modified = json.dumps(modified_payload).encode("utf-8")
        h3 = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_modified,
            nonce="nonce_idem_req_0003",
            correlation_id="corr_idem_3",
        )
        h3["Content-Type"] = "application/json"
        res3 = client.post("/internal/v1/calls/execute", content=raw_modified, headers=h3)
        assert res3.status_code == 409
        assert res3.json()["error"]["code"] == "IDEMPOTENCY_CONFLICT"


def test_internal_schema_rejects_raw_pii_and_non_simulated_mode():
    app = make_internal_app()
    base = build_internal_execute_payload(call_session_id="sess_reject_pii")

    for bad_mutation in (
        {**base, "executionMode": "live"},
        {**base, "normalizedMobile": "+919876543210"},
        {**base, "studentName": "Priya"},
    ):
        raw_body = json.dumps(bad_mutation).encode("utf-8")
        headers = sign_headers(
            method="POST",
            path="/internal/v1/calls/execute",
            raw_body=raw_body,
            nonce=f"nonce_schema_{hashlib.sha256(raw_body).hexdigest()[:12]}",
        )
        headers["Content-Type"] = "application/json"
        with TestClient(app) as client:
            res = client.post("/internal/v1/calls/execute", content=raw_body, headers=headers)
            assert res.status_code == 422
            assert res.json()["error"]["code"] == "VALIDATION_ERROR"


@pytest.mark.asyncio
async def test_replay_nonce_store_expires_and_bounds_entries():
    store = ReplayNonceStore(max_entries=2)
    assert await store.check_and_record("n1", ttl_seconds=10, now=100.0) is True
    assert await store.check_and_record("n2", ttl_seconds=10, now=100.0) is True
    # Capacity 2 reached while both active -> fail closed
    with pytest.raises(Exception):
        await store.check_and_record("n3", ttl_seconds=10, now=101.0)
    # After expiry at 111.0 -> expired entries cleaned up and n1 can expire cleanly
    assert await store.check_and_record("n3", ttl_seconds=10, now=111.0) is True


def test_internal_auth_logs_never_expose_secrets_or_signatures(caplog):
    app = make_internal_app()
    payload = build_internal_execute_payload(call_session_id="sess_log_redaction")
    raw_body = json.dumps(payload).encode("utf-8")
    bad_headers = sign_headers(
        method="POST",
        path="/internal/v1/calls/execute",
        raw_body=raw_body,
        nonce="nonce_log_check_0001",
        correlation_id="corr_log_check_1",
    )
    bad_headers["X-Internal-Signature"] = "a" * 64
    bad_headers["Content-Type"] = "application/json"

    with caplog.at_level(logging.WARNING, logger="wegrow.ai_engine"):
        with TestClient(app) as client:
            res = client.post("/internal/v1/calls/execute", content=raw_body, headers=bad_headers)
            assert res.status_code == 401

    combined = "\n".join(r.message for r in caplog.records)
    assert TEST_INTERNAL_SECRET not in combined
    assert ("a" * 64) not in combined
    assert "FORM-2026" not in combined
