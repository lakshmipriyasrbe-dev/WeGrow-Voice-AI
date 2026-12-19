import json
import logging
import socket
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.ai.base import BaseConversationEngine, PlaceholderConversationEngine
from app.config.settings import Settings
from app.main import create_app
from app.schemas.execution import InitializeSimulatedSessionRequest
from app.telephony.base import BaseTelephonyAdapter
from app.telephony.simulated_adapter import SimulatedTelephonyAdapter
from app.utils.exceptions import AiEngineError
from app.utils.logging import JsonRedactingFormatter
from app.utils.privacy import mask_mobile_number, redact_pii_from_text, sanitize_log_payload


def build_valid_init_payload(
    *,
    session_id: str = "sess_sim_001",
    language: str = "ta-en",
    failure_mode: str = "none",
    kb_status: str = "approved",
) -> dict:
    return {
        "callSessionId": session_id,
        "callQueueId": "queue_001",
        "campaignId": "camp_001",
        "leadId": "lead_001",
        "attemptNumber": 1,
        "language": language,
        "agentConfig": {
            "agentId": "agent_001",
            "agentVersion": 1,
            "name": "WeGrow Counsellor AI",
            "identity": "WeGrow Admissions Assistant",
            "roleTitle": "Admissions Counsellor AI",
            "personalityStyle": "Warm and respectful",
            "welcomeGreeting": "Vanakkam! I am the WeGrow Skill Campus AI assistant.",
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
                "title": "Full Stack Web Development",
                "summary": "6 month course overview",
                "content": "Course duration is 6 months at WeGrow Skill Campus.",
                "language": "ta-en",
                "status": kb_status,
            }
        ],
        "complianceContext": {
            "consentVerifiedByNode": True,
            "consentSource": "web_enquiry_form",
            "consentEvidenceRef": "FORM-2026-991",
            "maskedMobile": "+91XXXXXX3210",
        },
        "simulationFailureMode": failure_mode,
        "autoConnect": True,
    }


def test_settings_validation_enforces_step3_safety_locks():
    default_settings = Settings(_env_file=None)
    assert default_settings.telephony_provider == "simulated"
    assert default_settings.default_calling_timezone == "Asia/Kolkata"
    assert default_settings.live_calling_enabled is False
    assert default_settings.recording_enabled is False
    assert default_settings.stt_enabled is False
    assert default_settings.tts_enabled is False
    assert default_settings.llm_enabled is False
    assert default_settings.openai_enabled is False
    assert default_settings.sarvam_enabled is False
    assert default_settings.direct_db_access_enabled is False

    for locked_env in (
        {"LIVE_CALLING_ENABLED": "true"},
        {"RECORDING_ENABLED": "true"},
        {"STT_ENABLED": "true"},
        {"TTS_ENABLED": "true"},
        {"LLM_ENABLED": "true"},
        {"OPENAI_ENABLED": "true"},
        {"SARVAM_ENABLED": "true"},
        {"DIRECT_DB_ACCESS_ENABLED": "true"},
        {"TELEPHONY_PROVIDER": "exotel"},
        {"DEFAULT_CALLING_TIMEZONE": "Invalid/Zone"},
        {"DEFAULT_CALLING_START_HOUR": "20", "DEFAULT_CALLING_END_HOUR": "10"},
    ):
        with pytest.raises((ValidationError, ValueError)):
            Settings(_env_file=None, **locked_env)


def test_fastapi_startup_health_and_readiness_endpoints():
    settings = Settings(_env_file=None, APP_ENV="test")
    app = create_app(settings_override=settings)

    with TestClient(app) as client:
        health_res = client.get("/health")
        assert health_res.status_code == 200
        health_body = health_res.json()
        assert health_body["status"] == "ok"
        assert health_body["service"] == "wegrow-voice-ai-engine"
        assert health_body["mode"] == "simulated"
        assert health_body["featureFlags"]["liveCallingEnabled"] is False
        assert health_body["featureFlags"]["recordingEnabled"] is False
        assert health_body["featureFlags"]["directDbAccessEnabled"] is False
        assert health_body["featureFlags"]["simulationEndpointsEnabled"] is False
        assert health_body["featureFlags"]["simulationEndpointsActive"] is False

        ready_res = client.get("/ready")
        assert ready_res.status_code == 200
        ready_body = ready_res.json()
        assert ready_body["ready"] is True
        assert ready_body["adapter"]["provider"] == "simulated_local_adapter"
        assert ready_body["adapter"]["mode"] == "simulated"
        assert ready_body["adapter"]["networkCallsEnabled"] is False
        assert ready_body["adapter"]["realTelephonyEnabled"] is False
        assert ready_body["simulation"]["configuredEnabled"] is False
        assert ready_body["simulation"]["active"] is False
        assert ready_body["simulation"]["loopbackOnly"] is True


def test_simulation_endpoints_default_disabled_and_fail_closed():
    # Default config has APP_ENV=unconfigured and SIMULATION_ENDPOINTS_ENABLED=False
    default_settings = Settings(_env_file=None)
    assert default_settings.simulation_endpoints_enabled is False
    assert default_settings.is_simulation_endpoints_active() is False

    app = create_app(settings_override=default_settings)
    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        for method, url, body in (
            ("POST", "/simulation/v1/sessions", build_valid_init_payload()),
            ("POST", "/simulation/v1/sessions/sess_1/events", {"eventType": "opening_greeting"}),
            ("POST", "/simulation/v1/sessions/sess_1/terminate", {"reason": "done"}),
            ("GET", "/simulation/v1/sessions/sess_1", None),
        ):
            res = client.request(method, url, json=body)
            assert res.status_code == 403
            assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"


def test_simulation_guard_enforces_local_dev_enabled_and_loopback_only():
    # 1. Explicit development + enabled + IPv4 loopback -> permitted
    dev_enabled = Settings(
        _env_file=None, APP_ENV="development", SIMULATION_ENDPOINTS_ENABLED=True
    )
    app_dev = create_app(settings_override=dev_enabled)
    with TestClient(app_dev, client=("127.0.0.1", 50000)) as client:
        res_v4 = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_loopback_v4"),
        )
        assert res_v4.status_code == 201

    # 2. Explicit development + enabled + IPv6 loopback (::1) -> permitted
    with TestClient(app_dev, client=("::1", 50000)) as client_v6:
        res_v6 = client_v6.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_loopback_v6"),
        )
        assert res_v6.status_code == 201

    # 3. Local development + disabled setting + loopback -> rejected 403
    dev_disabled = Settings(
        _env_file=None, APP_ENV="development", SIMULATION_ENDPOINTS_ENABLED=False
    )
    with TestClient(
        create_app(settings_override=dev_disabled), client=("127.0.0.1", 50000)
    ) as client_disabled:
        res = client_disabled.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    # 4. Production + enabled setting + loopback -> rejected 403
    prod_enabled = Settings(
        _env_file=None, APP_ENV="production", SIMULATION_ENDPOINTS_ENABLED=True
    )
    assert prod_enabled.is_simulation_endpoints_active() is False
    with TestClient(
        create_app(settings_override=prod_enabled), client=("127.0.0.1", 50000)
    ) as client_prod:
        res = client_prod.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    # 5. Staging environment + enabled setting + loopback -> rejected 403
    staging_enabled = Settings(
        _env_file=None, APP_ENV="staging", SIMULATION_ENDPOINTS_ENABLED=True
    )
    assert staging_enabled.is_simulation_endpoints_active() is False
    with TestClient(
        create_app(settings_override=staging_enabled), client=("127.0.0.1", 50000)
    ) as client_staging:
        res = client_staging.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    # 6. Unknown / invalid APP_ENV or SIMULATION_ENDPOINTS_ENABLED fails Settings validation
    with pytest.raises(ValidationError):
        Settings(_env_file=None, APP_ENV="unknown_env", SIMULATION_ENDPOINTS_ENABLED=True)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, APP_ENV="development", SIMULATION_ENDPOINTS_ENABLED="not_a_bool")

    # 7. Missing/invalid runtime settings or tampered unknown app_env fails closed with 403
    app_broken = create_app(settings_override=dev_enabled)
    app_broken.state.settings = None
    with TestClient(app_broken, client=("127.0.0.1", 50000)) as client_broken:
        res = client_broken.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    app_unknown = create_app(settings_override=dev_enabled)
    tampered_settings = Settings(
        _env_file=None, APP_ENV="development", SIMULATION_ENDPOINTS_ENABLED=True
    )
    object.__setattr__(tampered_settings, "app_env", "qa_unknown")
    app_unknown.state.settings = tampered_settings
    with TestClient(app_unknown, client=("127.0.0.1", 50000)) as client_unknown:
        res = client_unknown.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res.status_code == 403
        assert res.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

    # 8. Non-loopback client IP -> rejected 403
    with TestClient(app_dev, client=("203.0.113.45", 50000)) as client_remote:
        res_remote = client_remote.post("/simulation/v1/sessions", json=build_valid_init_payload())
        assert res_remote.status_code == 403
        assert res_remote.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"

        # 9. Spoofed X-Forwarded-For: 127.0.0.1 cannot bypass non-loopback peer check -> rejected 403
        res_spoofed = client_remote.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(),
            headers={"X-Forwarded-For": "127.0.0.1", "X-Real-IP": "::1"},
        )
        assert res_spoofed.status_code == 403
        assert res_spoofed.json()["error"]["code"] == "SIMULATION_ACCESS_FORBIDDEN"


def test_simulated_call_lifecycle_and_languages_across_ta_en_ta_en():
    settings = Settings(_env_file=None, APP_ENV="test", SIMULATION_ENDPOINTS_ENABLED=True)
    app = create_app(settings_override=settings)

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        for idx, lang in enumerate(("ta", "en", "ta-en"), start=1):
            session_id = f"sess_lang_{idx}"
            init_res = client.post(
                "/simulation/v1/sessions",
                json=build_valid_init_payload(session_id=session_id, language=lang),
            )
            assert init_res.status_code == 201
            body = init_res.json()
            assert body["mode"] == "simulated"
            assert body["isSimulated"] is True
            assert body["placeholderConversation"] is True
            assert body["liveCallingEnabled"] is False
            assert body["recordingEnabled"] is False
            assert body["llmUsed"] is False
            assert body["sttUsed"] is False
            assert body["ttsUsed"] is False
            assert body["language"] == lang
            assert body["lifecycleState"] == "answered"
            assert [e["lifecycleState"] for e in body["telephonyEvents"]] == [
                "initiated",
                "ringing",
                "answered",
            ]
            assert len(body["conversationTurns"]) == 1
            assert "[SIMULATED PLACEHOLDER - NO LLM]" in body["conversationTurns"][0]["placeholderOutput"]

            evt_res = client.post(
                f"/simulation/v1/sessions/{session_id}/events",
                json={"eventType": "knowledge_lookup_check", "simulatedInputTag": "fee_check"},
            )
            assert evt_res.status_code == 200
            assert len(evt_res.json()["conversationTurns"]) == 2

            term_res = client.post(
                f"/simulation/v1/sessions/{session_id}/terminate",
                json={"reason": "simulation_completed", "failureMode": "none"},
            )
            assert term_res.status_code == 200
            term_body = term_res.json()
            assert term_body["lifecycleState"] == "completed"
            assert term_body["endedAt"] is not None

            get_res = client.get(f"/simulation/v1/sessions/{session_id}")
            assert get_res.status_code == 200
            assert get_res.json()["lifecycleState"] == "completed"


@pytest.mark.parametrize(
    "failure_mode,expected_code",
    [
        ("busy", "SIMULATED_LINE_BUSY"),
        ("no_answer", "SIMULATED_NO_ANSWER"),
        ("rejected", "SIMULATED_CALL_REJECTED"),
        ("invalid_number", "SIMULATED_INVALID_NUMBER"),
        ("network_error", "SIMULATED_NETWORK_ERROR"),
        ("provider_timeout", "SIMULATED_PROVIDER_TIMEOUT"),
        ("mid_call_disconnect", "SIMULATED_MID_CALL_DISCONNECT"),
    ],
)
def test_simulated_failure_scenarios(failure_mode: str, expected_code: str):
    settings = Settings(_env_file=None, APP_ENV="test", SIMULATION_ENDPOINTS_ENABLED=True)
    app = create_app(settings_override=settings)

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        session_id = f"sess_fail_{failure_mode}"
        res = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id=session_id, failure_mode=failure_mode),
        )
        assert res.status_code == 201
        body = res.json()
        assert body["lifecycleState"] == "failed"
        assert body["failureCode"] == expected_code
        assert body["endedAt"] is not None

        # Cannot process conversation turns on a failed call
        evt_res = client.post(
            f"/simulation/v1/sessions/{session_id}/events",
            json={"eventType": "opening_greeting"},
        )
        assert evt_res.status_code == 409
        assert evt_res.json()["error"]["code"] == "CALL_NOT_CONNECTED"


def test_validation_rejects_invalid_language_unapproved_kb_and_disabled_guardrails():
    settings = Settings(_env_file=None, APP_ENV="test", SIMULATION_ENDPOINTS_ENABLED=True)
    app = create_app(settings_override=settings)

    with TestClient(app, client=("127.0.0.1", 50000)) as client:
        # Invalid language
        res_lang = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_bad_lang", language="fr"),
        )
        assert res_lang.status_code == 422
        assert res_lang.json()["error"]["code"] == "VALIDATION_ERROR"

        # Unapproved knowledge version rejected
        res_kb = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_bad_kb", kb_status="draft"),
        )
        assert res_kb.status_code == 422
        assert res_kb.json()["error"]["code"] == "VALIDATION_ERROR"

        # Disabled compliance guardrail rejected
        bad_guard_payload = build_valid_init_payload(session_id="sess_bad_guard")
        bad_guard_payload["agentConfig"]["complianceGuardrails"]["enforceDoNotCall"] = False
        res_guard = client.post("/simulation/v1/sessions", json=bad_guard_payload)
        assert res_guard.status_code == 422

        # Duplicate session id returns structured 409 AiEngineError
        first = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_dup_01"),
        )
        assert first.status_code == 201
        dup = client.post(
            "/simulation/v1/sessions",
            json=build_valid_init_payload(session_id="sess_dup_01"),
        )
        assert dup.status_code == 409
        assert dup.json()["error"]["code"] == "DUPLICATE_SESSION_ID"


def test_centralized_exception_handler_masks_unexpected_errors():
    settings = Settings(_env_file=None, APP_ENV="test")
    app = create_app(settings_override=settings)

    @app.get("/_test/crash")
    async def crash_route():
        raise RuntimeError("Database secret sk-abc1234567890XYZ leaked for +919876543210")

    with TestClient(app, raise_server_exceptions=False) as client:
        res = client.get("/_test/crash")
        assert res.status_code == 500
        body = res.json()
        assert body["error"]["code"] == "INTERNAL_SERVER_ERROR"
        assert "9876543210" not in res.text
        assert "sk-abc1234567890XYZ" not in res.text


def test_pii_redaction_and_structured_json_logging():
    assert mask_mobile_number("+919876543210") == "+91XXXXXX3210"
    redacted_text = redact_pii_from_text(
        "Failed calling +919876543210 student@example.com using sk-testsecret12345678"
    )
    assert "9876543210" not in redacted_text
    assert "student@example.com" not in redacted_text
    assert "sk-testsecret12345678" not in redacted_text

    sanitized = sanitize_log_payload(
        {
            "normalizedMobile": "+919876543210",
            "studentName": "Priya Natarajan",
            "notes": "Sensitive admission note",
            "consentEvidenceRef": "FORM-2026-991",
            "OPENAI_API_KEY": "sk-live-secret-99999999999",
        }
    )
    assert sanitized["normalizedMobile"] == "+91XXXXXX3210"
    assert sanitized["studentName"] == "[REDACTED]"
    assert sanitized["notes"] == "[REDACTED]"
    assert sanitized["OPENAI_API_KEY"] == "[REDACTED]"
    assert sanitized["consentEvidenceRef"] == "FORM-2026-991"

    formatter = JsonRedactingFormatter()
    record = logging.LogRecord(
        name="wegrow.ai_engine.test",
        level=logging.INFO,
        pathname=__file__,
        lineno=1,
        msg="Dialed +919876543210",
        args=(),
        exc_info=None,
    )
    record.details = {"studentName": "Arjun", "consentSource": "web_form"}
    formatted = json.loads(formatter.format(record))
    assert "9876543210" not in formatted["message"]
    assert formatted["details"]["studentName"] == "[REDACTED]"
    assert formatted["details"]["consentSource"] == "web_form"


@pytest.mark.asyncio
async def test_simulated_adapter_and_execution_make_zero_real_network_calls(monkeypatch):
    def fail_network(*_args, **_kwargs):
        raise AssertionError("Simulated adapter/service attempted a real network connection!")

    monkeypatch.setattr(socket, "create_connection", fail_network)

    adapter = SimulatedTelephonyAdapter()
    engine = PlaceholderConversationEngine()
    assert isinstance(adapter, BaseTelephonyAdapter)
    assert isinstance(engine, BaseConversationEngine)
    assert adapter.mode == "simulated"
    assert engine.is_llm_enabled is False

    rec = await adapter.initiate_call(
        call_session_id="sess_net_guard",
        attempt_number=1,
        language="ta",
    )
    assert rec.isSimulated is True
    assert rec.realCallPlaced is False
    assert rec.recordingEnabled is False

    await adapter.simulate_ringing(rec.providerCallId)
    await adapter.simulate_answer(rec.providerCallId)
    await adapter.terminate_call(rec.providerCallId, reason="completed")

    final_rec = await adapter.get_call_record(rec.providerCallId)
    assert final_rec.lifecycleState == "completed"
    assert len(final_rec.events) == 4

