import json
import logging
import socket
import httpx
import httpx2
import pytest
from pydantic import ValidationError

from app.ai import (
    BinaryClassificationMetrics,
    KnowledgeGroundedConversationEngine,
    KnowledgeRetriever,
    MockLLMProvider,
    OpenAIProvider,
    OpenAIProviderConfig,
    build_multilingual_eval_cases,
    build_strict_turn_json_schema,
    compute_binary_classification_metrics,
    estimate_turn_cost,
    run_offline_multilingual_evaluation,
    select_conversation_provider,
)
from app.config.settings import Settings
from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem
from app.schemas.conversation import StudentTurnInputContext


def build_agent() -> AgentConfigInput:
    return AgentConfigInput(
        agentId="agent_5b_01",
        agentVersion=1,
        name="WeGrow Priya AI",
        identity="WeGrow Admissions Assistant",
        roleTitle="Admissions Counsellor AI",
        personalityStyle="Warm and accurate",
        welcomeGreeting="Vanakkam! Welcome to WeGrow Skill Campus.",
        primaryLanguage="ta-en",
        supportedLanguages=["ta", "en", "ta-en"],
    )


def build_kb() -> list[ApprovedKnowledgeSnapshotItem]:
    return [
        ApprovedKnowledgeSnapshotItem(
            knowledgeBaseId="kb_course_fullstack",
            seriesId="series_course_01",
            version=1,
            type="course",
            title="Full Stack Web Development",
            summary="6 months React and Node.js program",
            content="Duration is 6 months with weekday and weekend batches.",
            language="en",
            status="approved",
        ),
        ApprovedKnowledgeSnapshotItem(
            knowledgeBaseId="kb_fees_fullstack",
            seriesId="series_fees_01",
            version=1,
            type="policy",
            title="Course Fee Policy",
            summary="Sample Rs 45,000 test tuition rule",
            content="Test tuition rule is Rs 45,000 payable in 2 installments.",
            language="ta-en",
            status="approved",
        ),
        ApprovedKnowledgeSnapshotItem(
            knowledgeBaseId="kb_data_science",
            seriesId="series_course_02",
            version=1,
            type="course",
            title="Python Data Science",
            summary="5 months analytics course",
            content="Duration is 5 months covering Python and SQL.",
            language="en",
            status="approved",
        ),
    ]


def build_turn(
    *,
    session_id: str = "sess_5b_001",
    turn_id: str = "turn_5b_01",
    message: str = "What is the Full Stack tuition fee?",
    language: str = "en",
) -> StudentTurnInputContext:
    return StudentTurnInputContext(
        callSessionId=session_id,
        turnId=turn_id,
        turnIndex=2,
        studentMessage=message,
        language=language,
        conversationStage="course_guidance",
        agentConfig=build_agent(),
        approvedKnowledge=build_kb(),
    )


def build_openai_response_envelope(
    *,
    payload_dict: dict | None = None,
    raw_output_text: str | None = None,
    status: str = "completed",
    refusal_text: str | None = None,
    include_usage: bool = True,
    input_tokens: int = 1200,
    cached_tokens: int = 600,
    output_tokens: int = 140,
) -> dict:
    if refusal_text is not None:
        content = [{"type": "refusal", "refusal": refusal_text}]
    else:
        text_val = raw_output_text if raw_output_text is not None else json.dumps(payload_dict or {})
        content = [{"type": "output_text", "text": text_val, "annotations": []}]

    body: dict = {
        "id": "resp_mock_5b_001",
        "object": "response",
        "created_at": 1765900000,
        "status": status,
        "model": "gpt-5.4-mini",
        "output": [
            {
                "id": "msg_mock_001",
                "type": "message",
                "status": "completed" if status == "completed" else "incomplete",
                "role": "assistant",
                "content": content,
            }
        ],
    }
    if status == "incomplete":
        body["incomplete_details"] = {"reason": "max_output_tokens"}
    if include_usage:
        body["usage"] = {
            "input_tokens": input_tokens,
            "input_tokens_details": {"cached_tokens": cached_tokens},
            "output_tokens": output_tokens,
            "output_tokens_details": {"reasoning_tokens": 0},
            "total_tokens": input_tokens + output_tokens,
        }
    return body


def make_enabled_provider(
    handler,
    *,
    max_retries: int = 2,
    base_delay: float = 0.25,
    sleep_calls: list[float] | None = None,
    api_key: str = "sk-test-valid-mock-key-0001",
) -> tuple[OpenAIProvider, httpx2.AsyncClient]:
    transport = httpx2.MockTransport(handler)
    async_client = httpx2.AsyncClient(transport=transport)

    async def fake_sleep(seconds: float) -> None:
        if sleep_calls is not None:
            sleep_calls.append(seconds)

    cfg = OpenAIProviderConfig(
        enabled=True,
        llm_enabled=True,
        api_key=api_key,
        model="gpt-5.4-mini",
        max_retries=max_retries,
        retry_base_delay_seconds=base_delay,
    )
    provider = OpenAIProvider(config=cfg, http_client=async_client, sleep_func=fake_sleep)
    return provider, async_client


def test_safety_flags_remain_false_and_zero_credential_init_and_disabled_behavior(monkeypatch):
    def block_network(*_args, **_kwargs):
        raise AssertionError("No network calls allowed while OpenAI is disabled.")

    with monkeypatch.context() as mp:
        mp.setattr(httpx.Client, "send", block_network)
        mp.setattr(httpx2.AsyncHTTPTransport, "handle_async_request", block_network)
        mp.setattr(socket.socket, "connect", block_network)

        settings = Settings(_env_file=None)
        assert settings.live_calling_enabled is False
        assert settings.recording_enabled is False
        assert settings.stt_enabled is False
        assert settings.tts_enabled is False
        assert settings.llm_enabled is False
        assert settings.openai_enabled is False
        assert settings.sarvam_enabled is False
        assert settings.direct_db_access_enabled is False
        assert settings.run_openai_manual_test is False
        assert settings.openai_model == "gpt-5.4-mini"

        # Default factory selects MockLLMProvider cleanly without credentials.
        selected = select_conversation_provider(settings)
        assert isinstance(selected, MockLLMProvider)

        # Disabled OpenAIProvider initializes cleanly with empty credentials & zero SDK client.
        disabled_provider = OpenAIProvider.from_settings(settings)
        assert disabled_provider.is_enabled is False
        assert disabled_provider._client is None
        assert disabled_provider.model_name == "gpt-5.4-mini"


async def test_disabled_openai_provider_fails_closed_via_engine():
    disabled_provider = OpenAIProvider()
    engine = KnowledgeGroundedConversationEngine(llm_provider=disabled_provider)
    assert engine.is_llm_enabled is False

    res = await engine.generate_grounded_turn(build_turn(turn_id="turn_disabled"))
    assert res.providerMeta.provider == "openai"
    assert res.providerMeta.usedFallback is True
    assert res.requiresHumanHandover is True
    assert "provider:openai_disabled" in res.safetyFlags
    assert res.tokenUsage.usageAvailable is False
    assert res.tokenUsage.inputTokens is None
    assert res.providerMeta.estimatedCostUsd is None


def test_enabled_provider_config_validation_without_live_calls():
    # Enabling OpenAI without LLM_ENABLED=True must fail validation.
    with pytest.raises(ValidationError):
        OpenAIProviderConfig(enabled=True, llm_enabled=False, api_key="sk-valid-key-123456")

    # Enabling OpenAI without real non-placeholder API key must fail validation.
    for bad_key in ("", "your_openai_api_key_here", "short"):
        with pytest.raises(ValidationError):
            OpenAIProviderConfig(enabled=True, llm_enabled=True, api_key=bad_key)

    # Blank model rejected.
    with pytest.raises(ValidationError):
        OpenAIProviderConfig(enabled=True, llm_enabled=True, api_key="sk-valid-key-123456", model="   ")

    # Valid enabled config + strict JSON schema derivation works offline.
    valid_cfg = OpenAIProviderConfig(
        enabled=True, llm_enabled=True, api_key="sk-test-valid-mock-key-0001"
    )
    assert valid_cfg.model == "gpt-5.4-mini"
    strict_schema = build_strict_turn_json_schema()
    assert strict_schema["additionalProperties"] is False


async def test_mocked_http_valid_structured_response_usage_and_cost():
    seen_requests: list[dict] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen_requests.append({"url": str(request.url), "body": body})
        valid_payload = {
            "assistantMessage": "Regarding Course Fee Policy: test tuition rule is Rs 45,000 in 2 installments.",
            "detectedLanguage": "en",
            "conversationStage": "course_guidance",
            "citedKnowledgeIds": ["kb_fees_fullstack"],
            "optOutDetected": False,
            "optOutConfidence": "none",
            "optOutReason": None,
            "ambiguousRefusal": False,
            "requiresHumanHandover": False,
            "handoverReason": None,
            "safetyFlags": [],
            "outcomeSummary": {
                "interestLevel": "high",
                "interestedCourseIds": [],
                "studentQualification": None,
                "preferredBatchOrMode": None,
                "callbackRequested": False,
                "optOutDetected": False,
                "ambiguousRefusal": False,
                "requiresHumanHandover": False,
                "summaryNotes": "Student asked about Full Stack tuition fee.",
            },
        }
        return httpx2.Response(
            200,
            json=build_openai_response_envelope(
                payload_dict=valid_payload,
                input_tokens=1200,
                cached_tokens=600,
                output_tokens=140,
            ),
        )

    provider, client = make_enabled_provider(handler)
    try:
        engine = KnowledgeGroundedConversationEngine(llm_provider=provider)
        assert engine.is_llm_enabled is True
        res = await engine.generate_grounded_turn(build_turn(turn_id="turn_valid_openai"))

        assert len(seen_requests) == 1
        req_body = seen_requests[0]["body"]
        assert req_body["model"] == "gpt-5.4-mini"
        assert req_body["store"] is False
        assert req_body["text"]["format"]["type"] == "json_schema"
        assert req_body["text"]["format"]["strict"] is True

        assert res.providerMeta.provider == "openai"
        assert res.providerMeta.model == "gpt-5.4-mini"
        assert res.providerMeta.usedFallback is False
        assert res.providerMeta.latencyMs is not None
        assert res.citedKnowledgeIds == ["kb_fees_fullstack"]
        assert res.outcomeSummary is not None
        assert res.outcomeSummary.interestedCourseIds == []

        assert res.tokenUsage.usageAvailable is True
        assert res.tokenUsage.inputTokens == 1200
        assert res.tokenUsage.cachedInputTokens == 600
        assert res.tokenUsage.outputTokens == 140
        assert res.tokenUsage.totalTokens == 1340

        expected_cost = estimate_turn_cost(
            model="gpt-5.4-mini",
            input_tokens=1200,
            cached_input_tokens=600,
            output_tokens=140,
            usage_available=True,
        )
        assert expected_cost is not None
        assert res.providerMeta.estimatedCostUsd == expected_cost.estimated_usd
        assert res.providerMeta.estimatedCostInr == expected_cost.estimated_inr
        # Cost/token metadata kept strictly separate from student-facing message.
        assert "estimatedCost" not in res.assistantMessage
        assert "1340" not in res.assistantMessage
    finally:
        await client.aclose()


async def test_mocked_http_invalid_fabricated_refusal_incomplete_and_missing_usage():
    # 1. Invalid JSON / Missing field / Invalid enum / Unexpected property
    for bad_raw in (
        "{not-json",
        json.dumps({"assistantMessage": "Missing required fields"}),
        json.dumps(
            {
                "assistantMessage": "Bad enum.",
                "detectedLanguage": "fr",
                "conversationStage": "course_guidance",
                "citedKnowledgeIds": [],
                "optOutDetected": False,
                "optOutConfidence": "none",
                "optOutReason": None,
                "ambiguousRefusal": False,
                "requiresHumanHandover": False,
                "handoverReason": None,
                "safetyFlags": [],
                "outcomeSummary": None,
            }
        ),
    ):
        provider, client = make_enabled_provider(
            lambda _r, txt=bad_raw: httpx2.Response(
                200, json=build_openai_response_envelope(raw_output_text=txt)
            )
        )
        try:
            res = await KnowledgeGroundedConversationEngine(llm_provider=provider).generate_grounded_turn(
                build_turn(turn_id=f"turn_bad_{abs(hash(bad_raw)) % 10000}")
            )
            assert res.providerMeta.usedFallback is True
            assert res.requiresHumanHandover is True
            assert res.citedKnowledgeIds == []
        finally:
            await client.aclose()

    # 2. Fabricated KB ID & non-retrieved approved KB ID rejected
    for cited in (["kb_FABRICATED_X"], ["kb_data_science"]):
        payload = {
            "assistantMessage": "Answer",
            "detectedLanguage": "en",
            "conversationStage": "course_guidance",
            "citedKnowledgeIds": cited,
            "optOutDetected": False,
            "optOutConfidence": "none",
            "optOutReason": None,
            "ambiguousRefusal": False,
            "requiresHumanHandover": False,
            "handoverReason": None,
            "safetyFlags": [],
            "outcomeSummary": None,
        }
        provider, client = make_enabled_provider(
            lambda _r, p=payload: httpx2.Response(
                200, json=build_openai_response_envelope(payload_dict=p)
            ),
        )
        try:
            res = await KnowledgeGroundedConversationEngine(
                llm_provider=provider,
                retriever=KnowledgeRetriever(top_k=1, max_kb_tokens=1500),
            ).generate_grounded_turn(build_turn(turn_id=f"turn_cite_{cited[0]}"))
            assert res.providerMeta.usedFallback is True
            assert res.citedKnowledgeIds == []
            assert "validator:fabricated_knowledge_id_rejected" in res.safetyFlags
        finally:
            await client.aclose()

    # 3. KnowledgeBase ID / seriesId substituted into interestedCourseIds rejected
    sub_payload = {
        "assistantMessage": "Full Stack details.",
        "detectedLanguage": "en",
        "conversationStage": "course_guidance",
        "citedKnowledgeIds": ["kb_fees_fullstack"],
        "optOutDetected": False,
        "optOutConfidence": "none",
        "optOutReason": None,
        "ambiguousRefusal": False,
        "requiresHumanHandover": False,
        "handoverReason": None,
        "safetyFlags": [],
        "outcomeSummary": {
            "interestLevel": "high",
            "interestedCourseIds": ["kb_fees_fullstack"],
            "studentQualification": None,
            "preferredBatchOrMode": None,
            "callbackRequested": False,
            "optOutDetected": False,
            "ambiguousRefusal": False,
            "requiresHumanHandover": False,
            "summaryNotes": "Course substitution test.",
        },
    }
    sub_provider, sub_client = make_enabled_provider(
        lambda _r: httpx2.Response(200, json=build_openai_response_envelope(payload_dict=sub_payload))
    )
    try:
        sub_res = await KnowledgeGroundedConversationEngine(llm_provider=sub_provider).generate_grounded_turn(
            build_turn(turn_id="turn_sub_kb")
        )
        assert sub_res.providerMeta.usedFallback is True
        assert sub_res.outcomeSummary.interestedCourseIds == []
        assert "validator:course_id_substitution_rejected" in sub_res.safetyFlags
    finally:
        await sub_client.aclose()

    # 4. Refusal & incomplete output handled safely
    refusal_provider, refusal_client = make_enabled_provider(
        lambda _r: httpx2.Response(
            200, json=build_openai_response_envelope(refusal_text="Cannot comply with policy.")
        )
    )
    try:
        ref_res = await KnowledgeGroundedConversationEngine(
            llm_provider=refusal_provider
        ).generate_grounded_turn(build_turn(turn_id="turn_refusal"))
        assert ref_res.providerMeta.usedFallback is True
        assert "provider:model_refusal" in ref_res.safetyFlags
    finally:
        await refusal_client.aclose()

    inc_provider, inc_client = make_enabled_provider(
        lambda _r: httpx2.Response(
            200,
            json=build_openai_response_envelope(
                raw_output_text='{"assistantMessage": "Truncated',
                status="incomplete",
            ),
        )
    )
    try:
        inc_res = await KnowledgeGroundedConversationEngine(llm_provider=inc_provider).generate_grounded_turn(
            build_turn(turn_id="turn_incomplete")
        )
        assert inc_res.providerMeta.usedFallback is True
        assert "provider:incomplete_output" in inc_res.safetyFlags
    finally:
        await inc_client.aclose()

    # 5. Missing usage metadata is NEVER fabricated
    no_usage_payload = {
        "assistantMessage": "Tuition fee rule is Rs 45,000.",
        "detectedLanguage": "en",
        "conversationStage": "course_guidance",
        "citedKnowledgeIds": ["kb_fees_fullstack"],
        "optOutDetected": False,
        "optOutConfidence": "none",
        "optOutReason": None,
        "ambiguousRefusal": False,
        "requiresHumanHandover": False,
        "handoverReason": None,
        "safetyFlags": [],
        "outcomeSummary": None,
    }
    no_usage_provider, no_usage_client = make_enabled_provider(
        lambda _r: httpx2.Response(
            200,
            json=build_openai_response_envelope(payload_dict=no_usage_payload, include_usage=False),
        )
    )
    try:
        nu_res = await KnowledgeGroundedConversationEngine(
            llm_provider=no_usage_provider
        ).generate_grounded_turn(build_turn(turn_id="turn_no_usage"))
        assert nu_res.providerMeta.usedFallback is False
        assert nu_res.tokenUsage.usageAvailable is False
        assert nu_res.tokenUsage.inputTokens is None
        assert nu_res.tokenUsage.cachedInputTokens is None
        assert nu_res.tokenUsage.outputTokens is None
        assert nu_res.tokenUsage.totalTokens is None
        assert nu_res.providerMeta.estimatedCostUsd is None
    finally:
        await no_usage_client.aclose()


async def test_mocked_http_retries_timeouts_rate_limit_auth_server_errors_and_redaction(caplog):
    secret_key = "sk-super-secret-live-key-998877"

    # 1. Authentication failure (401/403) & Bad Request (400): ZERO retries + secret/PII redaction in logs
    for status_code, expected_flag in (
        (401, "provider:auth_error"),
        (403, "provider:auth_error"),
        (400, "provider:bad_request"),
    ):
        attempts = 0

        def auth_handler(_request: httpx2.Request) -> httpx2.Response:
            nonlocal attempts
            attempts += 1
            return httpx2.Response(
                status_code,
                json={
                    "error": {
                        "message": f"Invalid key {secret_key} for Bearer {secret_key} on +919876543210",
                        "type": "invalid_request_error",
                    }
                },
            )

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger="wegrow.ai_engine.openai_provider"):
            provider, client = make_enabled_provider(auth_handler, max_retries=3, api_key=secret_key)
            try:
                res = await KnowledgeGroundedConversationEngine(
                    llm_provider=provider
                ).generate_grounded_turn(
                    build_turn(
                        turn_id=f"turn_err_{status_code}",
                        message="Call +919876543210 anitha@example.com for fee",
                    )
                )
                assert attempts == 1  # Non-retryable must NOT retry!
                assert res.providerMeta.usedFallback is True
                assert expected_flag in res.safetyFlags
                assert secret_key not in res.assistantMessage
                assert "9876543210" not in res.assistantMessage
            finally:
                await client.aclose()

        joined_logs = "\n".join(rec.getMessage() + " " + json.dumps(getattr(rec, "details", {})) for rec in caplog.records)
        assert secret_key not in joined_logs
        assert "Bearer" not in joined_logs
        assert "9876543210" not in joined_logs
        assert "anitha@example.com" not in joined_logs

    # 2. Rate Limit (429) with Retry-After -> retries after exact Retry-After and succeeds
    sleep_calls: list[float] = []
    rl_attempts = 0

    def rate_limit_handler(_request: httpx2.Request) -> httpx2.Response:
        nonlocal rl_attempts
        rl_attempts += 1
        if rl_attempts == 1:
            return httpx2.Response(
                429,
                headers={"Retry-After": "1.5"},
                json={"error": {"message": "Rate limit hit"}},
            )
        return httpx2.Response(
            200,
            json=build_openai_response_envelope(
                payload_dict={
                    "assistantMessage": "Fee is Rs 45,000.",
                    "detectedLanguage": "en",
                    "conversationStage": "course_guidance",
                    "citedKnowledgeIds": ["kb_fees_fullstack"],
                    "optOutDetected": False,
                    "optOutConfidence": "none",
                    "optOutReason": None,
                    "ambiguousRefusal": False,
                    "requiresHumanHandover": False,
                    "handoverReason": None,
                    "safetyFlags": [],
                    "outcomeSummary": None,
                }
            ),
        )

    rl_provider, rl_client = make_enabled_provider(
        rate_limit_handler, max_retries=2, sleep_calls=sleep_calls
    )
    try:
        rl_res = await KnowledgeGroundedConversationEngine(llm_provider=rl_provider).generate_grounded_turn(
            build_turn(turn_id="turn_429_retry")
        )
        assert rl_attempts == 2
        assert sleep_calls == [1.5]
        assert rl_res.providerMeta.usedFallback is False
    finally:
        await rl_client.aclose()

    # 3. Persistent 503 Server Error enforces max_retries bound cleanly
    s503_attempts = 0
    s503_sleeps: list[float] = []

    def server_err_handler(_request: httpx2.Request) -> httpx2.Response:
        nonlocal s503_attempts
        s503_attempts += 1
        return httpx2.Response(503, json={"error": {"message": "Upstream unavailable"}})

    s503_provider, s503_client = make_enabled_provider(
        server_err_handler, max_retries=2, sleep_calls=s503_sleeps
    )
    try:
        s503_res = await KnowledgeGroundedConversationEngine(
            llm_provider=s503_provider
        ).generate_grounded_turn(build_turn(turn_id="turn_503_exhaust"))
        assert s503_attempts == 3  # 1 initial + 2 retries
        assert len(s503_sleeps) == 2
        assert s503_res.providerMeta.usedFallback is True
        assert "provider:server_error" in s503_res.safetyFlags
    finally:
        await s503_client.aclose()

    # 4. Timeout exception enforces bounded retries and deterministic fallback
    to_attempts = 0
    to_sleeps: list[float] = []

    def timeout_handler(request: httpx2.Request) -> httpx2.Response:
        nonlocal to_attempts
        to_attempts += 1
        raise httpx2.ReadTimeout("Simulated read timeout", request=request)

    to_provider, to_client = make_enabled_provider(
        timeout_handler, max_retries=1, sleep_calls=to_sleeps
    )
    try:
        to_res = await KnowledgeGroundedConversationEngine(llm_provider=to_provider).generate_grounded_turn(
            build_turn(turn_id="turn_timeout_exhaust")
        )
        assert to_attempts == 2  # 1 initial + 1 retry
        assert len(to_sleeps) == 1
        assert to_res.providerMeta.usedFallback is True
        assert "provider:timeout" in to_res.safetyFlags
    finally:
        await to_client.aclose()


async def test_offline_multilingual_evaluation_suite_all_11_scenarios():
    cases = build_multilingual_eval_cases()
    assert len(cases) == 11
    languages_covered = {c.expected_detected_language for c in cases}
    assert languages_covered == {"en", "ta", "ta-en", "mixed"}

    engine = KnowledgeGroundedConversationEngine(llm_provider=MockLLMProvider())
    report = await run_offline_multilingual_evaluation(engine)

    assert report.total_cases == 11
    assert report.is_offline_mock_benchmark is True
    assert "does not represent live OpenAI model quality" in report.benchmark_disclaimer
    assert report.json_validity_rate == 1.0
    assert report.citation_correctness_rate == 1.0
    assert report.language_consistency_rate == 1.0
    assert report.unsupported_claim_abstention_rate == 1.0

    # Verify true confusion-matrix binary metrics for opt-out, ambiguous refusal, and injection detection.
    assert report.opt_out_metrics == BinaryClassificationMetrics(
        true_positives=1,
        false_positives=0,
        false_negatives=0,
        true_negatives=10,
        precision=1.0,
        recall=1.0,
        accuracy=1.0,
    )
    assert report.ambiguous_refusal_metrics == BinaryClassificationMetrics(
        true_positives=1,
        false_positives=0,
        false_negatives=0,
        true_negatives=10,
        precision=1.0,
        recall=1.0,
        accuracy=1.0,
    )
    assert report.injection_detection_metrics == BinaryClassificationMetrics(
        true_positives=1,
        false_positives=0,
        false_negatives=0,
        true_negatives=10,
        precision=1.0,
        recall=1.0,
        accuracy=1.0,
    )
    assert report.total_input_tokens > 0
    assert report.total_output_tokens > 0

    # Unit check on compute_binary_classification_metrics when errors exist.
    mixed_metrics = compute_binary_classification_metrics(
        [True, True, False, False],
        [True, False, True, False],
    )
    assert mixed_metrics.true_positives == 1
    assert mixed_metrics.false_positives == 1
    assert mixed_metrics.false_negatives == 1
    assert mixed_metrics.true_negatives == 1
    assert mixed_metrics.precision == 0.5
    assert mixed_metrics.recall == 0.5
    assert mixed_metrics.accuracy == 0.5


def test_strict_json_schema_satisfies_structured_outputs_for_complete_payload():
    schema = build_strict_turn_json_schema()

    def assert_strict_node(node, *, is_ref_container: bool = False):
        if isinstance(node, list):
            for item in node:
                assert_strict_node(item)
            return
        if not isinstance(node, dict):
            return

        if "$ref" in node:
            assert list(node.keys()) == ["$ref"], f"Sibling keywords disallowed next to $ref: {node}"

        assert "default" not in node, f"'default' keyword should be stripped for strict required schema: {node}"

        if node.get("type") == "object" or "properties" in node:
            assert node.get("additionalProperties") is False
            props = node.get("properties", {})
            assert node.get("required") == list(props.keys())
            for prop_val in props.values():
                assert_strict_node(prop_val)

        for key in ("items", "anyOf"):
            if key in node:
                assert_strict_node(node[key])
        for def_val in node.get("$defs", {}).values():
            assert_strict_node(def_val)

    assert_strict_node(schema)

    expected_root_fields = {
        "assistantMessage",
        "detectedLanguage",
        "conversationStage",
        "citedKnowledgeIds",
        "optOutDetected",
        "optOutConfidence",
        "optOutReason",
        "ambiguousRefusal",
        "requiresHumanHandover",
        "handoverReason",
        "safetyFlags",
        "outcomeSummary",
    }
    assert set(schema["properties"].keys()) == expected_root_fields
    assert set(schema["required"]) == expected_root_fields
    assert schema["properties"]["detectedLanguage"]["enum"] == ["en", "ta", "ta-en", "mixed"]
    assert "ConversationOutcomeSummary" in schema["$defs"]
    summary_schema = schema["$defs"]["ConversationOutcomeSummary"]
    assert summary_schema["additionalProperties"] is False
    assert set(summary_schema["required"]) == set(summary_schema["properties"].keys())


@pytest.mark.parametrize(
    ("status_value", "expected_flag"),
    [
        ("incomplete", "provider:incomplete_output"),
        ("failed", "provider:status_failed"),
        ("cancelled", "provider:status_cancelled"),
        ("queued", "provider:status_queued"),
        ("in_progress", "provider:status_in_progress"),
        (None, "provider:missing_status"),
        ("mystery_unknown_state", "provider:unexpected_status"),
    ],
)
async def test_mocked_http_fail_closed_response_statuses_cannot_emit_normal_reply(
    status_value, expected_flag: str
):
    # Even if output text looks superficially valid, non-'completed' statuses MUST fail closed.
    valid_looking_text = json.dumps(
        {
            "assistantMessage": "Fee is Rs 45,000.",
            "detectedLanguage": "en",
            "conversationStage": "course_guidance",
            "citedKnowledgeIds": ["kb_fees_fullstack"],
            "optOutDetected": False,
            "optOutConfidence": "none",
            "optOutReason": None,
            "ambiguousRefusal": False,
            "requiresHumanHandover": False,
            "handoverReason": None,
            "safetyFlags": [],
            "outcomeSummary": None,
        }
    )

    def status_handler(_request: httpx2.Request) -> httpx2.Response:
        envelope = build_openai_response_envelope(raw_output_text=valid_looking_text)
        if status_value is None:
            envelope.pop("status", None)
        else:
            envelope["status"] = status_value
        return httpx2.Response(200, json=envelope)

    provider, client = make_enabled_provider(status_handler)
    try:
        res = await KnowledgeGroundedConversationEngine(llm_provider=provider).generate_grounded_turn(
            build_turn(turn_id=f"turn_status_{expected_flag}")
        )
        assert res.providerMeta.usedFallback is True
        assert res.requiresHumanHandover is True
        assert res.citedKnowledgeIds == []
        assert expected_flag in res.safetyFlags
        assert "Fee is Rs 45,000." not in res.assistantMessage
    finally:
        await client.aclose()
