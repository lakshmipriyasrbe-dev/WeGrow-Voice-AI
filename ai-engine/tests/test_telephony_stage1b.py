import json
import logging
import socket
import time
from datetime import datetime, timezone

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config.settings import Settings
from app.main import create_app
from app.schemas.telephony import (
    CANONICAL_TELEPHONY_STATES,
    TERMINAL_TELEPHONY_STATES,
    OutboundDialCommand,
    is_valid_state_transition,
    validate_state_transition,
)
from app.services.call_execution_service import classify_restart_dispatch_lookup
from app.services.node_callback_client import (
    NodeCallbackClient,
    canonicalize_iso_timestamp,
    compute_canonical_webhook_payload_hash,
)
from app.telephony import (
    BaseTelephonyAdapter,
    ExotelAdapterStub,
    PlivoAdapterStub,
    SimulatedTelephonyProvider,
    TelephonyAdapterRegistry,
)
from app.utils.exceptions import AiEngineError
from app.utils.internal_auth import (
    TELEPHONY_WEBHOOK_NONCE_SCOPE,
    ReplayNonceStore,
    build_canonical_signing_string,
    build_signed_hmac_headers,
    compute_body_sha256_hex,
    compute_hmac_signature_hex,
)

INTERNAL_SECRET = "stage1b_internal_hmac_secret_min_32_characters_001"
WEBHOOK_SECRET = "stage1b_webhook_hmac_secret_min_32_characters_001"
WEBHOOK_PREV_SECRET = "stage1b_webhook_prev_hmac_secret_min_32_chars_002"


def make_stage1b_app(
    *,
    app_env: str = "test",
    internal_secret: str = INTERNAL_SECRET,
    webhook_secret: str = WEBHOOK_SECRET,
    webhook_prev_secret: str = WEBHOOK_PREV_SECRET,
    simulation_endpoints_enabled: bool = False,
):
    settings = Settings(
        _env_file=None,
        APP_ENV=app_env,
        SIMULATION_ENDPOINTS_ENABLED=simulation_endpoints_enabled,
        INTERNAL_SERVICE_SECRET=internal_secret,
        TELEPHONY_WEBHOOK_SECRET=webhook_secret,
        TELEPHONY_WEBHOOK_PREVIOUS_SECRET=webhook_prev_secret,
        NODE_CALLBACK_URL="http://127.0.0.1:5000/api/internal/call-events",
        NODE_CALLBACK_TIMEOUT_SECONDS=1.0,
        NODE_CALLBACK_MAX_ATTEMPTS=4,
    )
    return create_app(settings_override=settings)


def sign_internal(
    method: str,
    path: str,
    raw_body: bytes = b"",
    *,
    secret: str = INTERNAL_SECRET,
    nonce: str | None = None,
    ts: str | None = None,
    correlation_id: str = "corr_stage1b_test",
) -> dict[str, str]:
    headers = build_signed_hmac_headers(
        method=method,
        path=path,
        raw_body=raw_body,
        secret=secret,
        timestamp=ts,
        nonce=nonce,
        correlation_id=correlation_id,
    )
    headers["Content-Type"] = "application/json"
    return headers


def sign_webhook(
    path: str,
    raw_body: bytes,
    *,
    secret: str = WEBHOOK_SECRET,
    nonce: str | None = None,
    ts: str | None = None,
    correlation_id: str = "corr_wh_stage1b",
) -> dict[str, str]:
    headers = build_signed_hmac_headers(
        method="POST",
        path=path,
        raw_body=raw_body,
        secret=secret,
        timestamp=ts,
        nonce=nonce,
        correlation_id=correlation_id,
        timestamp_header="X-Sim-Timestamp",
        nonce_header="X-Sim-Nonce",
        signature_header="X-Sim-Signature",
    )
    headers["Content-Type"] = "application/json"
    return headers


def build_exec_payload(
    *,
    idempotency_key: str = "idem_stage1b_exec_001",
    call_session_id: str = "sess_stage1b_001",
    dispatch_mode: str = "async_webhook",
    failure_mode: str = "none",
    callback_url: str | None = None,
) -> dict:
    payload = {
        "idempotencyKey": idempotency_key,
        "correlationId": "corr_stage1b_001",
        "callSessionId": call_session_id,
        "callQueueId": "queue_stage1b_001",
        "campaignId": "camp_stage1b_001",
        "leadId": "lead_stage1b_001",
        "attemptNumber": 1,
        "language": "ta-en",
        "agentSnapshotHash": "b" * 64,
        "agentConfig": {
            "agentId": "agent_001",
            "agentVersion": 1,
            "name": "WeGrow Counsellor AI",
            "identity": "WeGrow Admissions Assistant",
            "roleTitle": "Admissions Counsellor AI",
            "personalityStyle": "Warm and respectful",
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
                "summary": "6 months training",
                "content": "Course duration is 6 months at WeGrow Skill Campus.",
                "language": "ta-en",
                "status": "approved",
            }
        ],
        "complianceMetadata": {
            "consentVerifiedByNode": True,
            "consentSource": "web_enquiry_form",
            "consentEvidenceRef": "FORM-2026-1B-01",
            "maskedMobile": "+91XXXXXX3210",
        },
        "executionMode": "simulated",
        "dispatchMode": dispatch_mode,
        "simulationFailureMode": failure_mode,
        "autoConnect": True,
        "terminateAfterSimulatedGreeting": False,
    }
    if callback_url is not None:
        payload["callbackUrl"] = callback_url
    return payload


def test_canonical_15_lifecycle_states_and_transitions():
    expected_15 = (
        "not_applicable",
        "initiating",
        "initiated",
        "ringing",
        "answered",
        "in_progress",
        "handover",
        "opted_out",
        "completed",
        "busy",
        "no_answer",
        "rejected",
        "failed",
        "cancelled",
        "interrupted",
    )
    assert CANONICAL_TELEPHONY_STATES == expected_15
    assert len(CANONICAL_TELEPHONY_STATES) == 15

    # Valid paths
    assert is_valid_state_transition("initiating", "initiated") is True
    assert is_valid_state_transition("initiated", "ringing") is True
    assert is_valid_state_transition("ringing", "answered") is True
    assert is_valid_state_transition("answered", "in_progress") is True
    assert is_valid_state_transition("in_progress", "handover") is True
    assert is_valid_state_transition("handover", "completed") is True
    assert is_valid_state_transition("in_progress", "opted_out") is True

    # Invalid / irreversible paths
    assert is_valid_state_transition("handover", "answered") is False
    assert is_valid_state_transition("handover", "in_progress") is False
    assert is_valid_state_transition("not_applicable", "initiated") is False
    for terminal in TERMINAL_TELEPHONY_STATES:
        assert is_valid_state_transition(terminal, "answered") is False
        assert is_valid_state_transition(terminal, "ringing") is False

    with pytest.raises(AiEngineError) as exc_info:
        validate_state_transition("handover", "in_progress")
    assert exc_info.value.status_code == 409
    assert exc_info.value.code == "INVALID_CALL_STATE_TRANSITION"


@pytest.mark.asyncio
async def test_base_adapter_contract_registry_and_disabled_stubs(monkeypatch):
    def fail_network(*_args, **_kwargs):
        raise AssertionError("No real network connections permitted in Stage 1B.")

    monkeypatch.setattr(socket, "create_connection", fail_network)

    with pytest.raises(TypeError):
        BaseTelephonyAdapter()  # type: ignore[abstract]

    settings = Settings(_env_file=None, APP_ENV="test")
    registry = TelephonyAdapterRegistry(settings=settings)
    assert set(registry.supported_providers()) == {"simulated", "exotel", "plivo"}

    active = registry.resolve_active_adapter()
    assert isinstance(active, BaseTelephonyAdapter)
    assert isinstance(active, SimulatedTelephonyProvider)
    assert active.provider_name == "simulated_local_adapter"
    assert active.mode == "simulated"

    with pytest.raises(AiEngineError) as ex_unknown:
        registry.get_adapter("twilio")
    assert ex_unknown.value.status_code == 404
    assert ex_unknown.value.code == "UNKNOWN_TELEPHONY_PROVIDER"

    for stub_name, stub_cls in (("exotel", ExotelAdapterStub), ("plivo", PlivoAdapterStub)):
        stub = registry.get_adapter(stub_name)
        assert isinstance(stub, BaseTelephonyAdapter)
        assert isinstance(stub, stub_cls)
        health = await stub.check_health()
        assert health["healthy"] is False
        assert health["liveCallingEnabled"] is False
        assert health["reasonCode"] == "LIVE_CALLING_DISABLED"

        with pytest.raises(AiEngineError) as ex_active:
            registry.resolve_active_adapter(stub_name)
        assert ex_active.value.status_code == 503
        assert ex_active.value.code == "LIVE_CALLING_DISABLED"

        cmd = OutboundDialCommand(
            callSessionId="sess_stub_01",
            callQueueId="q_stub_01",
            campaignId="c_stub_01",
            leadId="l_stub_01",
            attemptNumber=1,
            language="en",
            maskedMobile="+91XXXXXX1111",
            correlationId="corr_stub_01",
            idempotencyKey="idem_stub_01",
        )
        for coro in (
            stub.outbound_dial(cmd),
            stub.terminate_call("call_123"),
            stub.fetch_call_status("call_123"),
            stub.fetch_call_status_by_session("sess_stub_01"),
            stub.verify_and_parse_webhook(
                method="POST", path="/webhooks", headers={}, raw_body=b"{}", is_loopback=True
            ),
        ):
            with pytest.raises(AiEngineError) as stub_err:
                await coro
            assert stub_err.value.status_code == 503
            assert stub_err.value.code == "LIVE_CALLING_DISABLED"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure_mode,expected_state,expected_code",
    [
        ("network_error", "failed", "SIMULATED_NETWORK_ERROR"),
        ("provider_timeout", "interrupted", "SIMULATED_PROVIDER_TIMEOUT"),
        ("mid_call_disconnect", "interrupted", "SIMULATED_MID_CALL_DISCONNECT"),
        ("busy", "busy", "SIMULATED_LINE_BUSY"),
        ("no_answer", "no_answer", "SIMULATED_NO_ANSWER"),
        ("rejected", "rejected", "SIMULATED_CALL_REJECTED"),
        ("invalid_number", "failed", "SIMULATED_INVALID_NUMBER"),
    ],
)
async def test_simulated_provider_canonical_failure_mapping(
    failure_mode: str, expected_state: str, expected_code: str
):
    provider = SimulatedTelephonyProvider(settings=Settings(_env_file=None, APP_ENV="test"))
    dial_res = await provider.outbound_dial(
        OutboundDialCommand(
            callSessionId=f"sess_fail_{failure_mode}",
            callQueueId="q_fail_01",
            campaignId="c_fail_01",
            leadId="l_fail_01",
            attemptNumber=1,
            language="ta-en",
            maskedMobile="+91XXXXXX3210",
            correlationId=f"corr_{failure_mode}",
            idempotencyKey=f"idem_fail_{failure_mode}_01",
            simulationFailureMode=failure_mode,  # type: ignore[arg-type]
            dispatchMode="sync_legacy",
        )
    )
    assert dial_res.lifecycleState == expected_state
    assert dial_res.failureCode == expected_code
    assert dial_res.endedAt is not None


@pytest.mark.asyncio
async def test_simulated_provider_monotonic_sequence_numbers_and_status_lookup():
    provider = SimulatedTelephonyProvider(settings=Settings(_env_file=None, APP_ENV="test"))
    dial = await provider.outbound_dial(
        OutboundDialCommand(
            callSessionId="sess_seq_01",
            callQueueId="q_seq_01",
            campaignId="c_seq_01",
            leadId="l_seq_01",
            attemptNumber=1,
            language="en",
            maskedMobile="+91XXXXXX9876",
            correlationId="corr_seq_01",
            idempotencyKey="idem_seq_01",
            dispatchMode="async_webhook",
        )
    )
    assert dial.sequenceNumber == 1
    assert dial.lifecycleState == "initiated"

    e2 = await provider.transition_state(dial.providerCallId, target_state="ringing")
    e3 = await provider.transition_state(dial.providerCallId, target_state="answered")
    e4 = await provider.transition_state(dial.providerCallId, target_state="in_progress")
    e5 = await provider.transition_state(dial.providerCallId, target_state="handover")
    e6 = await provider.transition_state(
        dial.providerCallId,
        target_state="completed",
        duration_seconds=54,
        hangup_cause="normal_clearing",
    )
    assert [dial.sequenceNumber, e2.sequenceNumber, e3.sequenceNumber, e4.sequenceNumber, e5.sequenceNumber, e6.sequenceNumber] == [
        1,
        2,
        3,
        4,
        5,
        6,
    ]

    status_by_call = await provider.fetch_call_status(dial.providerCallId)
    status_by_sess = await provider.fetch_call_status_by_session("sess_seq_01")
    assert status_by_call.lastSequenceNumber == 6
    assert status_by_call.lifecycleState == "completed"
    assert status_by_call.durationSeconds == 54
    assert status_by_sess.providerCallId == dial.providerCallId


def test_internal_dispatch_async_idempotency_and_status_endpoints():
    app = make_stage1b_app()
    payload = build_exec_payload(
        idempotency_key="idem_stage1b_async_001",
        call_session_id="sess_stage1b_async_001",
        dispatch_mode="async_webhook",
    )
    raw = json.dumps(payload).encode("utf-8")

    with TestClient(app) as client:
        res1 = client.post(
            "/internal/v1/calls/execute",
            content=raw,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw, nonce="nonce_1b_exec_0001"),
        )
        assert res1.status_code == 200
        body1 = res1.json()
        assert body1["dispatchMode"] == "async_webhook"
        assert body1["lifecycleState"] == "initiated"
        assert body1["sequenceNumber"] == 1
        assert body1["engineProcessInstanceId"].startswith("py_eng_")
        assert body1["engineStartedAt"] is not None
        assert body1["idempotentReplay"] is False
        provider_call_id = body1["providerCallId"]

        # Exact retry after simulated timeout
        retry_payload = {**payload, "callSessionId": "sess_stage1b_async_retry", "attemptNumber": 2}
        raw_retry = json.dumps(retry_payload).encode("utf-8")
        res2 = client.post(
            "/internal/v1/calls/execute",
            content=raw_retry,
            headers=sign_internal(
                "POST", "/internal/v1/calls/execute", raw_retry, nonce="nonce_1b_exec_0002"
            ),
        )
        assert res2.status_code == 200
        body2 = res2.json()
        assert body2["idempotentReplay"] is True
        assert body2["providerCallId"] == provider_call_id

        # Lookup by providerCallId and callSessionId
        by_call = client.get(
            f"/internal/v1/calls/{provider_call_id}/status",
            headers=sign_internal(
                "GET", f"/internal/v1/calls/{provider_call_id}/status", nonce="nonce_1b_stat_0001"
            ),
        )
        assert by_call.status_code == 200
        assert by_call.json()["providerCallId"] == provider_call_id
        assert by_call.json()["lifecycleState"] == "initiated"

        by_sess = client.get(
            "/internal/v1/calls/by-session/sess_stage1b_async_001/status",
            headers=sign_internal(
                "GET",
                "/internal/v1/calls/by-session/sess_stage1b_async_001/status",
                nonce="nonce_1b_stat_0002",
            ),
        )
        assert by_sess.status_code == 200
        assert by_sess.json()["callSessionId"] == "sess_stage1b_async_001"


def test_webhook_hmac_rotation_replay_loopback_and_disabled_vendors():
    app = make_stage1b_app()
    exec_payload = build_exec_payload(
        idempotency_key="idem_wh_call_001",
        call_session_id="sess_wh_001",
        dispatch_mode="async_webhook",
    )
    raw_exec = json.dumps(exec_payload).encode("utf-8")

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        # Disabled external provider webhooks fail closed 503
        for ext_provider in ("exotel", "plivo"):
            ext_res = client.post(
                f"/webhooks/telephony/{ext_provider}/events",
                content=b"{}",
                headers={"Content-Type": "application/json"},
            )
            assert ext_res.status_code == 503
            assert ext_res.json()["error"]["code"] == "LIVE_CALLING_DISABLED"

        exec_res = client.post(
            "/internal/v1/calls/execute",
            content=raw_exec,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw_exec, nonce="nonce_wh_exec_0001"),
        )
        assert exec_res.status_code == 200
        provider_call_id = exec_res.json()["providerCallId"]

        # Formatted non-canonical whitespace webhook signed with CURRENT secret
        wh_raw_2 = (
            '{\n  "providerEventId": "evt_wh_002",\n'
            f'  "providerCallId": "{provider_call_id}",\n'
            '  "callSessionId": "sess_wh_001",\n'
            '  "eventType": "call.ringing",\n'
            '  "sequenceNumber": 2,\n'
            '  "eventTimestamp": "2026-12-21T10:00:02Z"\n}'
        ).encode("utf-8")
        wh_headers_2 = sign_webhook(
            "/webhooks/telephony/simulated/events",
            wh_raw_2,
            secret=WEBHOOK_SECRET,
            nonce="shared_scoped_nonce_0001",
        )
        wh_res_2 = client.post(
            "/webhooks/telephony/simulated/events", content=wh_raw_2, headers=wh_headers_2
        )
        assert wh_res_2.status_code == 200
        assert wh_res_2.json()["currentState"] == "ringing"
        assert wh_res_2.json()["normalizedEvent"]["telephonyState"] == "ringing"

        # Same nonce inside 'telephony_webhook' scope MUST fail replay check (401)
        replay_res = client.post(
            "/webhooks/telephony/simulated/events", content=wh_raw_2, headers=wh_headers_2
        )
        assert replay_res.status_code == 401
        assert replay_res.json()["error"]["code"] == "REPLAYED_INTERNAL_NONCE"

        # Exact same nonce string in DIFFERENT scope ('internal_bridge') MUST SUCCEED
        scoped_health_res = client.get(
            "/internal/v1/health",
            headers=sign_internal(
                "GET", "/internal/v1/health", nonce="shared_scoped_nonce_0001"
            ),
        )
        assert scoped_health_res.status_code == 200

        # Previous webhook secret rotation accepted
        wh_raw_3 = json.dumps(
            {
                "providerEventId": "evt_wh_003",
                "providerCallId": provider_call_id,
                "callSessionId": "sess_wh_001",
                "eventType": "call.failed.mid_call_disconnect.simulated",
                "sequenceNumber": 3,
                "eventTimestamp": "2026-12-21T10:00:05Z",
                "failureCode": "SIMULATED_MID_CALL_DISCONNECT",
                "failureReason": "Call +919876543210 disconnected early",
            }
        ).encode("utf-8")
        wh_res_3 = client.post(
            "/webhooks/telephony/simulated/events",
            content=wh_raw_3,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events",
                wh_raw_3,
                secret=WEBHOOK_PREV_SECRET,
                nonce="nonce_wh_prev_0003",
            ),
        )
        assert wh_res_3.status_code == 200
        assert wh_res_3.json()["currentState"] == "interrupted"
        assert wh_res_3.json()["normalizedEvent"]["telephonyState"] == "interrupted"
        assert "9876543210" not in (wh_res_3.json()["normalizedEvent"]["failureReason"] or "")

        # Expired timestamp rejected
        exp_ts = str(int(time.time()) - 300)
        exp_res = client.post(
            "/webhooks/telephony/simulated/events",
            content=wh_raw_3,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events",
                wh_raw_3,
                nonce="nonce_wh_exp_0004",
                ts=exp_ts,
            ),
        )
        assert exp_res.status_code == 401
        assert exp_res.json()["error"]["code"] == "EXPIRED_INTERNAL_TIMESTAMP"

        # Invalid signature rejected
        bad_sig = sign_webhook(
            "/webhooks/telephony/simulated/events", wh_raw_3, nonce="nonce_wh_bad_0005"
        )
        bad_sig["X-Sim-Signature"] = "0" * 64
        bad_res = client.post(
            "/webhooks/telephony/simulated/events", content=wh_raw_3, headers=bad_sig
        )
        assert bad_res.status_code == 401
        assert bad_res.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"

    # Non-loopback client rejected for simulated webhook
    with TestClient(app, client=("203.0.113.5", 50000)) as remote_client:
        remote_res = remote_client.post(
            "/webhooks/telephony/simulated/events",
            content=wh_raw_3,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events", wh_raw_3, nonce="nonce_wh_rem_0006"
            ),
        )
        assert remote_res.status_code == 403
        assert remote_res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    # Placeholder webhook secret rejected (503) when no valid rotation secret exists
    app_bad_wh = make_stage1b_app(
        webhook_secret="change_me_webhook_secret_at_least_32_characters",
        webhook_prev_secret="",
    )
    with TestClient(app_bad_wh, client=("127.0.0.1", 50000)) as bad_wh_client:
        cfg_res = bad_wh_client.post(
            "/webhooks/telephony/simulated/events",
            content=wh_raw_3,
            headers={"Content-Type": "application/json"},
        )
        assert cfg_res.status_code == 503
        assert cfg_res.json()["error"]["code"] == "INTERNAL_AUTH_NOT_CONFIGURED"

    # Placeholder previous webhook secret is never accepted during rotation (401)
    app_bad_prev_wh = make_stage1b_app(
        webhook_secret=WEBHOOK_SECRET,
        webhook_prev_secret="change_me_prev_webhook_secret_min_32_characters",
    )
    with TestClient(app_bad_prev_wh, client=("127.0.0.1", 50000)) as bad_prev_client:
        rej_prev = bad_prev_client.post(
            "/webhooks/telephony/simulated/events",
            content=wh_raw_3,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events",
                wh_raw_3,
                secret="change_me_prev_webhook_secret_min_32_characters",
                nonce="nonce_wh_bad_prev_0007",
            ),
        )
        assert rej_prev.status_code == 401
        assert rej_prev.json()["error"]["code"] == "INVALID_INTERNAL_SIGNATURE"


@pytest.mark.asyncio
async def test_node_callback_client_signing_fresh_nonces_canonical_hash_timeouts_and_no_log_leaks(
    caplog,
):
    from app.schemas.telephony import NormalizedTelephonyEvent

    event = NormalizedTelephonyEvent(
        providerName="simulated_local_adapter",
        providerEventId="evt_cb_001",
        providerCallId="sim_call_cb_001",
        callSessionId="sess_cb_001",
        correlationId="corr_cb_001",
        engineProcessInstanceId="py_eng_cb_01",
        engineStartedAt=datetime(2026, 12, 21, 10, 0, 0, tzinfo=timezone.utc),
        eventType="call.answered",
        telephonyState="answered",
        sequenceNumber=3,
        eventTimestamp=datetime(2026, 12, 21, 10, 0, 4, tzinfo=timezone.utc),
        durationSeconds=None,
        hangupCause=None,
        failureCode=None,
        failureReason=None,
    )

    h1 = compute_canonical_webhook_payload_hash(event)
    h2 = compute_canonical_webhook_payload_hash(
        {
            "telephonyState": "answered",
            "sequenceNumber": 3,
            "providerName": "simulated_local_adapter",
            "providerEventId": "evt_cb_001",
            "providerCallId": "sim_call_cb_001",
            "callSessionId": "sess_cb_001",
            "eventType": "call.answered",
            "eventTimestamp": "2026-12-21T10:00:04Z",
        }
    )
    assert h1 == h2
    assert len(h1) == 64

    seen_nonces: list[str] = []
    attempt_counter = {"count": 0}

    def retry_handler(request: httpx.Request) -> httpx.Response:
        attempt_counter["count"] += 1
        seen_nonces.append(request.headers["x-internal-nonce"])
        # Verify HMAC signature on each retry attempt
        canonical = build_canonical_signing_string(
            method=request.method,
            path=request.url.raw_path.decode("utf-8"),
            timestamp=request.headers["x-internal-timestamp"],
            nonce=request.headers["x-internal-nonce"],
            body_sha256_hex=compute_body_sha256_hex(request.content),
        )
        expected = compute_hmac_signature_hex(INTERNAL_SECRET, canonical)
        assert request.headers["x-internal-signature"] == expected

        if attempt_counter["count"] == 1:
            raise httpx.ReadTimeout("Simulated socket read timeout after Node commit")
        if attempt_counter["count"] == 2:
            return httpx.Response(503, json={"code": "TEMPORARY_UNAVAILABLE"})
        return httpx.Response(200, json={"accepted": True, "idempotentReplay": True})

    settings = Settings(
        _env_file=None,
        APP_ENV="test",
        INTERNAL_SERVICE_SECRET=INTERNAL_SECRET,
        NODE_CALLBACK_URL="http://127.0.0.1:5000/api/internal/call-events",
        NODE_CALLBACK_MAX_ATTEMPTS=4,
    )

    async def no_sleep(_seconds: float) -> None:
        return None

    async with httpx.AsyncClient(transport=httpx.MockTransport(retry_handler)) as mock_client:
        cb_client = NodeCallbackClient(
            settings=settings, http_client=mock_client, sleep_fn=no_sleep, retry_delays=(0.0, 0.0, 0.0)
        )
        with caplog.at_level(logging.WARNING, logger="wegrow.ai_engine"):
            result = await cb_client.send_event(event)

    assert result["delivered"] is True
    assert result["attempts"] == 3
    assert result["response"]["idempotentReplay"] is True
    assert len(set(seen_nonces)) == 3  # Every retry uses a fresh unique nonce
    log_text = "\n".join(r.message for r in caplog.records)
    assert INTERNAL_SECRET not in log_text

    # Non-retryable 409 conflict fails immediately on attempt 1
    non_retry_attempts = {"count": 0}

    def conflict_handler(_request: httpx.Request) -> httpx.Response:
        non_retry_attempts["count"] += 1
        return httpx.Response(409, json={"code": "WEBHOOK_PAYLOAD_CONFLICT"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(conflict_handler)) as conflict_client:
        cb_conflict = NodeCallbackClient(
            settings=settings, http_client=conflict_client, sleep_fn=no_sleep
        )
        with pytest.raises(AiEngineError) as exc_conflict:
            await cb_conflict.send_event(event)
    assert exc_conflict.value.status_code == 409
    assert exc_conflict.value.code == "WEBHOOK_PAYLOAD_CONFLICT"
    assert non_retry_attempts["count"] == 1


def test_python_restart_and_uncertain_dispatch_classification():
    # Instance 1 creates a call in memory
    app1 = make_stage1b_app()
    payload = build_exec_payload(
        idempotency_key="idem_restart_001",
        call_session_id="sess_restart_001",
        dispatch_mode="async_webhook",
    )
    raw = json.dumps(payload).encode("utf-8")

    with TestClient(app1) as c1:
        r1 = c1.post(
            "/internal/v1/calls/execute",
            content=raw,
            headers=sign_internal(
                "POST", "/internal/v1/calls/execute", raw, nonce="nonce_restart_test_0001"
            ),
        )
        assert r1.status_code == 200
        instance_1_id = r1.json()["engineProcessInstanceId"]
        saved_provider_call_id = r1.json()["providerCallId"]

    # Simulated process restart -> fresh app2 instance with empty in-memory stores
    app2 = make_stage1b_app()
    with TestClient(app2) as c2:
        h2 = c2.get(
            "/internal/v1/health",
            headers=sign_internal("GET", "/internal/v1/health", nonce="nonce_restart_test_0002"),
        )
        instance_2_id = h2.json()["engineProcessInstanceId"]
        assert instance_2_id != instance_1_id

        # 1) Lookup by session after uncertain dispatch crash (providerCallId unsaved on Node) -> 404 + new instance ID
        sess_lookup = c2.get(
            "/internal/v1/calls/by-session/sess_restart_001/status",
            headers=sign_internal(
                "GET",
                "/internal/v1/calls/by-session/sess_restart_001/status",
                nonce="nonce_restart_test_0003",
            ),
        )
        assert sess_lookup.status_code == 404
        err_sess = sess_lookup.json()["error"]
        assert err_sess["code"] == "SIMULATED_CALL_NOT_FOUND"
        assert err_sess["details"]["engineProcessInstanceId"] == instance_2_id

        uncertain_cls = classify_restart_dispatch_lookup(
            previous_engine_instance_id=instance_1_id,
            current_engine_instance_id=err_sess["details"]["engineProcessInstanceId"],
            known_provider_call_id=None,
            status_found=False,
        )
        assert uncertain_cls["classification"] == "UNCERTAIN_DISPATCH_PYTHON_RESTART"
        assert uncertain_cls["restarted"] is True
        assert uncertain_cls["duplicateFreeGuaranteed"] is False

        # 2) Lookup by saved providerCallId after restart -> PROVIDER_SESSION_LOST_ON_RESTART
        call_lookup = c2.get(
            f"/internal/v1/calls/{saved_provider_call_id}/status",
            headers=sign_internal(
                "GET",
                f"/internal/v1/calls/{saved_provider_call_id}/status",
                nonce="nonce_restart_test_0004",
            ),
        )
        assert call_lookup.status_code == 404
        lost_cls = classify_restart_dispatch_lookup(
            previous_engine_instance_id=instance_1_id,
            current_engine_instance_id=call_lookup.json()["error"]["details"]["engineProcessInstanceId"],
            known_provider_call_id=saved_provider_call_id,
            status_found=False,
        )
        assert lost_cls["classification"] == "PROVIDER_SESSION_LOST_ON_RESTART"
        assert lost_cls["duplicateFreeGuaranteed"] is False

        # 3) Unknown providerCallId with SAME engine instance -> UNKNOWN_PROVIDER_CALL
        unknown_cls = classify_restart_dispatch_lookup(
            previous_engine_instance_id=instance_2_id,
            current_engine_instance_id=instance_2_id,
            known_provider_call_id="sim_call_never_existed",
            status_found=False,
        )
        assert unknown_cls["classification"] == "UNKNOWN_PROVIDER_CALL"


def test_internal_callback_endpoint_and_all_nine_safety_flags_remain_false():
    app = make_stage1b_app()
    captured_requests: list[httpx.Request] = []

    def ok_node_handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        return httpx.Response(200, json={"accepted": True, "idempotentReplay": False})

    async def no_sleep(_s: float) -> None:
        return None

    app.state.call_execution_service._callback_client = NodeCallbackClient(
        settings=app.state.settings,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(ok_node_handler)),
        sleep_fn=no_sleep,
    )

    payload = build_exec_payload(
        idempotency_key="idem_cb_endpoint_01",
        call_session_id="sess_cb_endpoint_01",
        dispatch_mode="async_webhook",
    )
    raw_exec = json.dumps(payload).encode("utf-8")

    with TestClient(app) as client:
        exec_res = client.post(
            "/internal/v1/calls/execute",
            content=raw_exec,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw_exec, nonce="nonce_cb_ep_0001"),
        )
        assert exec_res.status_code == 200

        cb_body = json.dumps(
            {
                "correlationId": "corr_cb_ep_001",
                "providerCallId": exec_res.json()["providerCallId"],
                "sequenceNumber": 1,
            }
        ).encode("utf-8")
        cb_res = client.post(
            "/internal/v1/calls/sess_cb_endpoint_01/callback",
            content=cb_body,
            headers=sign_internal(
                "POST",
                "/internal/v1/calls/sess_cb_endpoint_01/callback",
                cb_body,
                nonce="nonce_cb_ep_0002",
            ),
        )
        assert cb_res.status_code == 200
        assert cb_res.json()["accepted"] is True
        assert cb_res.json()["delivery"]["delivered"] is True
        assert len(captured_requests) == 1

        health = client.get("/health").json()["featureFlags"]
        for flag in (
            "liveCallingEnabled",
            "recordingEnabled",
            "sttEnabled",
            "ttsEnabled",
            "llmEnabled",
            "openaiEnabled",
            "sarvamEnabled",
            "directDbAccessEnabled",
            "runOpenaiManualTest",
        ):
            assert health[flag] is False
        assert health["telephonyMode"] == "simulated"


def test_canonical_timestamp_parity_vectors_and_malformed_rejection():
    equivalent_zero_ms = [
        "2026-12-21T10:00:04Z",
        "2026-12-21T10:00:04.000Z",
        "2026-12-21T15:30:04+05:30",
        "2026-12-21T05:00:04-05:00",
        "2026-12-21T10:00:04.000000Z",
        datetime(2026, 12, 21, 10, 0, 4, tzinfo=timezone.utc),
    ]
    hashes_zero = set()
    for ts in equivalent_zero_ms:
        assert canonicalize_iso_timestamp(ts) == "2026-12-21T10:00:04.000Z"
        hashes_zero.add(
            compute_canonical_webhook_payload_hash(
                {
                    "providerName": "simulated_local_adapter",
                    "providerEventId": "evt_ts_parity_001",
                    "providerCallId": "sim_call_parity_001",
                    "callSessionId": "67b100000000000000000001",
                    "eventType": "call.answered",
                    "telephonyState": "answered",
                    "sequenceNumber": 3,
                    "eventTimestamp": ts,
                }
            )
        )
    assert len(hashes_zero) == 1

    equivalent_250_ms = [
        "2026-12-21T10:00:04.250Z",
        "2026-12-21T15:30:04.250+05:30",
        "2026-12-21T05:00:04.250000-05:00",
    ]
    hashes_250 = set()
    for ts in equivalent_250_ms:
        assert canonicalize_iso_timestamp(ts) == "2026-12-21T10:00:04.250Z"
        hashes_250.add(
            compute_canonical_webhook_payload_hash(
                {
                    "providerName": "simulated_local_adapter",
                    "providerEventId": "evt_ts_parity_001",
                    "providerCallId": "sim_call_parity_001",
                    "callSessionId": "67b100000000000000000001",
                    "eventType": "call.answered",
                    "telephonyState": "answered",
                    "sequenceNumber": 3,
                    "eventTimestamp": ts,
                }
            )
        )
    assert len(hashes_250) == 1
    assert hashes_zero != hashes_250

    for bad_ts in (
        "",
        "2026-12-21T10:00:04",  # naive string missing Z/offset
        "2026-02-30T10:00:00Z",  # invalid calendar date
        "not-a-timestamp",
        datetime(2026, 12, 21, 10, 0, 4),  # naive datetime
    ):
        with pytest.raises(ValueError):
            canonicalize_iso_timestamp(bad_ts)


def test_webhook_out_of_order_sequence_does_not_regress_state():
    app = make_stage1b_app()
    exec_payload = build_exec_payload(
        idempotency_key="idem_ooo_seq_001",
        call_session_id="sess_ooo_seq_001",
        dispatch_mode="async_webhook",
    )
    raw_exec = json.dumps(exec_payload).encode("utf-8")

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        r_exec = client.post(
            "/internal/v1/calls/execute",
            content=raw_exec,
            headers=sign_internal(
                "POST", "/internal/v1/calls/execute", raw_exec, nonce="nonce_ooo_exec_0001"
            ),
        )
        assert r_exec.status_code == 200
        call_id = r_exec.json()["providerCallId"]

        # Advance straight to sequenceNumber 3 (answered)
        raw_ans = json.dumps(
            {
                "providerEventId": "evt_ooo_ans_3",
                "providerCallId": call_id,
                "callSessionId": "sess_ooo_seq_001",
                "eventType": "call.answered",
                "sequenceNumber": 3,
                "eventTimestamp": "2026-12-21T10:00:03Z",
            }
        ).encode("utf-8")
        r_ans = client.post(
            "/webhooks/telephony/simulated/events",
            content=raw_ans,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events", raw_ans, nonce="nonce_ooo_wh_0003"
            ),
        )
        assert r_ans.status_code == 200
        assert r_ans.json()["currentState"] == "answered"

        # Late out-of-order ringing (sequenceNumber 2 < 3) must NOT regress state
        raw_ring = json.dumps(
            {
                "providerEventId": "evt_ooo_ring_2",
                "providerCallId": call_id,
                "callSessionId": "sess_ooo_seq_001",
                "eventType": "call.ringing",
                "sequenceNumber": 2,
                "eventTimestamp": "2026-12-21T10:00:02Z",
            }
        ).encode("utf-8")
        r_ring = client.post(
            "/webhooks/telephony/simulated/events",
            content=raw_ring,
            headers=sign_webhook(
                "/webhooks/telephony/simulated/events", raw_ring, nonce="nonce_ooo_wh_0002"
            ),
        )
        assert r_ring.status_code == 200
        assert r_ring.json()["currentState"] == "answered"

        status_res = client.get(
            f"/internal/v1/calls/{call_id}/status",
            headers=sign_internal(
                "GET", f"/internal/v1/calls/{call_id}/status", nonce="nonce_ooo_status_0001"
            ),
        )
        assert status_res.status_code == 200
        assert status_res.json()["lifecycleState"] == "answered"
        assert status_res.json()["lastSequenceNumber"] == 3


@pytest.mark.asyncio
async def test_node_callback_client_stops_immediately_on_401_and_404():
    from app.schemas.telephony import NormalizedTelephonyEvent

    event = NormalizedTelephonyEvent(
        providerName="simulated_local_adapter",
        providerEventId="evt_nonretry_001",
        providerCallId="sim_call_nonretry_001",
        callSessionId="sess_nonretry_001",
        correlationId="corr_nonretry_001",
        engineProcessInstanceId="py_eng_nonretry_01",
        engineStartedAt=datetime(2026, 12, 21, 10, 0, 0, tzinfo=timezone.utc),
        eventType="call.answered",
        telephonyState="answered",
        sequenceNumber=3,
        eventTimestamp=datetime(2026, 12, 21, 10, 0, 4, tzinfo=timezone.utc),
    )
    settings = Settings(
        _env_file=None,
        APP_ENV="test",
        INTERNAL_SERVICE_SECRET=INTERNAL_SECRET,
        NODE_CALLBACK_URL="http://127.0.0.1:5000/api/internal/call-events",
        NODE_CALLBACK_MAX_ATTEMPTS=4,
    )

    async def no_sleep(_seconds: float) -> None:
        return None

    for expected_status, expected_code in (
        (401, "INVALID_INTERNAL_SIGNATURE"),
        (404, "UNKNOWN_PROVIDER_CALL"),
    ):
        attempts = {"count": 0}

        def stop_handler(_request: httpx.Request) -> httpx.Response:
            attempts["count"] += 1
            return httpx.Response(expected_status, json={"code": expected_code})

        async with httpx.AsyncClient(transport=httpx.MockTransport(stop_handler)) as mock_cli:
            client = NodeCallbackClient(
                settings=settings, http_client=mock_cli, sleep_fn=no_sleep
            )
            with pytest.raises(AiEngineError) as exc_info:
                await client.send_event(event)
            assert exc_info.value.status_code == expected_status
            assert exc_info.value.code == expected_code
            assert attempts["count"] == 1


@pytest.mark.asyncio
async def test_callback_partial_failure_preserves_call_and_reuses_on_sequential_and_concurrent_retries():
    import asyncio

    app = make_stage1b_app()
    callback_mode = {"fail": True, "calls": []}
    dial_counter = {"count": 0}

    orig_dial = app.state.telephony_adapter.outbound_dial

    async def counted_dial(cmd):
        dial_counter["count"] += 1
        return await orig_dial(cmd)

    app.state.telephony_adapter.outbound_dial = counted_dial  # type: ignore[method-assign]

    def callback_handler(request: httpx.Request) -> httpx.Response:
        callback_mode["calls"].append(json.loads(request.content.decode("utf-8")))
        if callback_mode["fail"]:
            return httpx.Response(503, json={"code": "TRANSACTIONS_UNSUPPORTED"})
        return httpx.Response(200, json={"accepted": True, "idempotentReplay": False})

    async def no_sleep(_s: float) -> None:
        return None

    app.state.call_execution_service._callback_client = NodeCallbackClient(
        settings=app.state.settings,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(callback_handler)),
        sleep_fn=no_sleep,
        retry_delays=(0.0, 0.0, 0.0),
    )

    payload = build_exec_payload(
        idempotency_key="idem_cb_retry_trap_01",
        call_session_id="sess_cb_retry_trap_01",
        dispatch_mode="async_webhook",
        callback_url="http://127.0.0.1:5000/api/internal/call-events",
    )
    raw = json.dumps(payload).encode("utf-8")

    # 1. Initial attempt dials ONCE, callback fails -> preserved cleanly as callback_failed
    with TestClient(app) as client:
        fail_res = client.post(
            "/internal/v1/calls/execute",
            content=raw,
            headers=sign_internal(
                "POST", "/internal/v1/calls/execute", raw, nonce="nonce_cb_trap_0001"
            ),
        )
        assert fail_res.status_code == 503
        assert dial_counter["count"] == 1
        assert len(app.state.call_execution_service._sessions) == 1
        assert len(app.state.telephony_adapter._calls) == 1
        saved_provider_call_id = next(iter(app.state.telephony_adapter._calls.keys()))

        # Conflict if same idempotencyKey reused with different payload
        conflict_raw = json.dumps({**payload, "language": "ta"}).encode("utf-8")
        conflict_res = client.post(
            "/internal/v1/calls/execute",
            content=conflict_raw,
            headers=sign_internal(
                "POST",
                "/internal/v1/calls/execute",
                conflict_raw,
                nonce="nonce_cb_trap_conf_01",
            ),
        )
        assert conflict_res.status_code == 409
        assert conflict_res.json()["error"]["code"] == "IDEMPOTENCY_CONFLICT"

    # 2. Switch callback to succeed, then send CONCURRENT retries with identical idempotencyKey
    callback_mode["fail"] = False
    callback_mode["calls"].clear()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
        r1, r2 = await asyncio.gather(
            async_client.post(
                "/internal/v1/calls/execute",
                content=raw,
                headers=sign_internal(
                    "POST", "/internal/v1/calls/execute", raw, nonce="nonce_cb_trap_conc_01"
                ),
            ),
            async_client.post(
                "/internal/v1/calls/execute",
                content=raw,
                headers=sign_internal(
                    "POST", "/internal/v1/calls/execute", raw, nonce="nonce_cb_trap_conc_02"
                ),
            ),
        )

    assert r1.status_code == 200
    assert r2.status_code == 200
    b1, b2 = r1.json(), r2.json()
    assert dial_counter["count"] == 1  # Never initiated a second provider call
    assert len(app.state.call_execution_service._sessions) == 1
    assert len(app.state.telephony_adapter._calls) == 1
    assert len(callback_mode["calls"]) == 1  # Exactly 1 callback redelivery
    assert b1["providerCallId"] == saved_provider_call_id
    assert b2["providerCallId"] == saved_provider_call_id
    assert b1["idempotentReplay"] is True
    assert b2["idempotentReplay"] is True
    assert b1["existingCallReused"] is True
    assert b2["existingCallReused"] is True
    assert b1["callbackDelivered"] is True
    assert b2["callbackDelivered"] is True


@pytest.mark.asyncio
async def test_repeated_sequential_and_concurrent_termination_idempotency():
    import asyncio

    app = make_stage1b_app()
    call_session_id = "69b0f9c92a4c9f8b2d102299"
    exec_payload = build_exec_payload(
        call_session_id=call_session_id,
        idempotency_key="term_idem_exec_001",
        dispatch_mode="sync_legacy",
    )
    exec_raw = json.dumps(exec_payload).encode("utf-8")

    with TestClient(app) as client:
        init_res = client.post(
            "/internal/v1/calls/execute",
            content=exec_raw,
            headers=sign_internal(
                "POST", "/internal/v1/calls/execute", exec_raw, nonce="nonce_term_init_01"
            ),
        )
        assert init_res.status_code == 200
        assert init_res.json()["lifecycleState"] == "answered"
        initial_events_count = len(init_res.json()["telephonyEvents"])

        # 1) First termination request cancels the call cleanly
        term_path = f"/internal/v1/calls/{call_session_id}/terminate"
        body_cancel = json.dumps({"correlationId": "corr_term_1", "reason": "campaign_paused"}).encode(
            "utf-8"
        )
        t1 = client.post(
            term_path,
            content=body_cancel,
            headers=sign_internal("POST", term_path, body_cancel, nonce="nonce_term_seq_01"),
        )
        assert t1.status_code == 200
        d1 = t1.json()
        assert d1["lifecycleState"] == "cancelled"
        assert len(d1["telephonyEvents"]) == initial_events_count + 1
        terminal_evt_id = d1["telephonyEvents"][-1]["eventId"]
        terminal_seq = d1["telephonyEvents"][-1]["sequenceNumber"]

        # 2) Repeated sequential termination (even with different reason) preserves first outcome
        body_completed = json.dumps({"correlationId": "corr_term_2", "reason": "completed"}).encode(
            "utf-8"
        )
        t2 = client.post(
            term_path,
            content=body_completed,
            headers=sign_internal("POST", term_path, body_completed, nonce="nonce_term_seq_02"),
        )
        assert t2.status_code == 200
        d2 = t2.json()
        assert d2["lifecycleState"] == "cancelled"
        assert len(d2["telephonyEvents"]) == initial_events_count + 1
        assert d2["telephonyEvents"][-1]["eventId"] == terminal_evt_id
        assert d2["telephonyEvents"][-1]["sequenceNumber"] == terminal_seq

    # 3) Repeated concurrent termination requests serialize cleanly with no duplicate events
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as async_client:
        b3 = json.dumps({"correlationId": "corr_term_3", "reason": "cancelled"}).encode("utf-8")
        b4 = json.dumps({"correlationId": "corr_term_4", "reason": "opted_out"}).encode("utf-8")
        r3, r4 = await asyncio.gather(
            async_client.post(
                term_path,
                content=b3,
                headers=sign_internal("POST", term_path, b3, nonce="nonce_term_conc_03"),
            ),
            async_client.post(
                term_path,
                content=b4,
                headers=sign_internal("POST", term_path, b4, nonce="nonce_term_conc_04"),
            ),
        )
        assert r3.status_code == 200
        assert r4.status_code == 200
        for body in (r3.json(), r4.json()):
            assert body["lifecycleState"] == "cancelled"
            assert len(body["telephonyEvents"]) == initial_events_count + 1
            assert body["telephonyEvents"][-1]["eventId"] == terminal_evt_id
            assert body["telephonyEvents"][-1]["sequenceNumber"] == terminal_seq


def test_h7_sync_legacy_and_before_vs_post_dial_idempotency_recovery(monkeypatch):
    app = make_stage1b_app()

    with TestClient(app, raise_server_exceptions=False) as client:
        service = app.state.call_execution_service
        adapter = app.state.telephony_adapter

        # 1) Failure BEFORE dial is created -> pops in_progress so retry can execute normally (1 dial)
        before_calls = {"count": 0}
        orig_outbound = adapter.outbound_dial

        async def fail_once_before_dial(*args, **kwargs):
            before_calls["count"] += 1
            if before_calls["count"] == 1:
                raise RuntimeError("transient before-dial failure")
            return await orig_outbound(*args, **kwargs)

        monkeypatch.setattr(adapter, "outbound_dial", fail_once_before_dial)
        p1 = build_exec_payload(
            idempotency_key="h7_before_dial_001",
            call_session_id="sess_h7_before_001",
            dispatch_mode="async_webhook",
        )
        raw1 = json.dumps(p1).encode("utf-8")
        r1_fail = client.post(
            "/internal/v1/calls/execute",
            content=raw1,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw1, nonce="nonce_h7_test_001"),
        )
        assert r1_fail.status_code == 500
        assert "h7_before_dial_001" not in service._idempotency
        assert len(adapter._calls) == 0

        r1_ok = client.post(
            "/internal/v1/calls/execute",
            content=raw1,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw1, nonce="nonce_h7_test_002"),
        )
        assert r1_ok.status_code == 200
        d1 = r1_ok.json()
        assert d1["idempotentReplay"] is False
        assert d1["existingCallReused"] is False
        assert len(adapter._calls) == 1

        # 2) Failure AFTER initiate_call (during sync_legacy simulate_ringing) -> marked partial_post_dial & never dials twice
        orig_ring = adapter.simulate_ringing
        ring_calls = {"count": 0}

        async def fail_after_initiate(*args, **kwargs):
            ring_calls["count"] += 1
            if ring_calls["count"] == 1:
                raise RuntimeError("transient post-dial ringing error")
            return await orig_ring(*args, **kwargs)

        monkeypatch.setattr(adapter, "simulate_ringing", fail_after_initiate)
        p2 = build_exec_payload(
            idempotency_key="h7_during_dial_002",
            call_session_id="sess_h7_during_002",
            dispatch_mode="sync_legacy",
        )
        raw2 = json.dumps(p2).encode("utf-8")
        r2_fail = client.post(
            "/internal/v1/calls/execute",
            content=raw2,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw2, nonce="nonce_h7_test_003"),
        )
        assert r2_fail.status_code == 500
        assert service._idempotency["h7_during_dial_002"]["status"] == "partial_post_dial"
        assert len(adapter._calls) == 2

        monkeypatch.setattr(adapter, "simulate_ringing", orig_ring)
        r2_ok = client.post(
            "/internal/v1/calls/execute",
            content=raw2,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw2, nonce="nonce_h7_test_004"),
        )
        assert r2_ok.status_code == 200
        d2 = r2_ok.json()
        assert d2["idempotentReplay"] is True
        assert d2["existingCallReused"] is True
        assert len(adapter._calls) == 2

        # 3) sync_legacy failure during terminate_session -> partial_post_dial -> retry completes cleanly once
        orig_terminate = service.terminate_session
        term_calls = {"count": 0}

        async def fail_first_sync_terminate(*args, **kwargs):
            term_calls["count"] += 1
            if term_calls["count"] == 1:
                raise RuntimeError("sync_legacy terminate_session interrupted")
            return await orig_terminate(*args, **kwargs)

        monkeypatch.setattr(service, "terminate_session", fail_first_sync_terminate)
        p3 = build_exec_payload(
            idempotency_key="h7_sync_legacy_003",
            call_session_id="sess_h7_sync_003",
            dispatch_mode="sync_legacy",
        )
        p3["terminateAfterSimulatedGreeting"] = True
        raw3 = json.dumps(p3).encode("utf-8")
        r3_fail = client.post(
            "/internal/v1/calls/execute",
            content=raw3,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw3, nonce="nonce_h7_test_005"),
        )
        assert r3_fail.status_code == 500
        assert service._idempotency["h7_sync_legacy_003"]["status"] == "partial_post_dial"
        assert len(adapter._calls) == 3

        monkeypatch.setattr(service, "terminate_session", orig_terminate)
        r3_ok = client.post(
            "/internal/v1/calls/execute",
            content=raw3,
            headers=sign_internal("POST", "/internal/v1/calls/execute", raw3, nonce="nonce_h7_test_006"),
        )
        assert r3_ok.status_code == 200
        d3 = r3_ok.json()
        assert d3["idempotentReplay"] is True
        assert d3["existingCallReused"] is True
        assert d3["lifecycleState"] == "completed"
        assert len(adapter._calls) == 3
        assert service._idempotency["h7_sync_legacy_003"]["status"] == "completed"
