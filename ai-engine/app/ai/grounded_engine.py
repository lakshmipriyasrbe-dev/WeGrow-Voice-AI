import asyncio
import hashlib
import json
from collections import OrderedDict

from app.ai.base import BaseConversationEngine, PlaceholderConversationEngine
from app.ai.cost_estimator import estimate_turn_cost
from app.ai.llm_provider import BaseLLMProvider, LLMGenerationRequest, MockLLMProvider
from app.ai.prompt_builder import PromptBuilder
from app.ai.response_validator import ResponseValidator
from app.ai.retriever import KnowledgeRetriever
from app.ai.safety import (
    TAMIL_UNICODE_RE,
    OptOutAnalysisResult,
    OptOutAndRefusalAnalyzer,
    PromptSafetyFilter,
    detect_turn_language,
)
from app.schemas.common import AgentConfigInput, ApprovedKnowledgeSnapshotItem, CallLanguage
from app.schemas.conversation import (
    ConversationOutcomeSummary,
    ConversationTurnResponse,
    DetectedLanguage,
    ProviderMeta,
    StudentTurnInputContext,
    TokenUsage,
)
from app.schemas.execution import PlaceholderConversationTurn
from app.utils.exceptions import AiEngineError


def _compute_turn_request_hash(req: StudentTurnInputContext) -> str:
    canonical = json.dumps(req.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class KnowledgeGroundedConversationEngine(BaseConversationEngine):
    """
    Module 6 Step 5A Knowledge-Grounded Conversation Engine (offline / MockLLMProvider).

    Design guarantees:
    - Stateless with respect to durable conversation history (Node.js owns durable history).
    - Bounded, temporary process-local per-instance turn deduplication cache only
      (never survives process restart and never leaks across different callSessionId values).
    - Zero database access, zero external HTTP calls, zero direct Lead DNC/consent mutations.
    """

    def __init__(
        self,
        *,
        llm_provider: BaseLLMProvider | None = None,
        retriever: KnowledgeRetriever | None = None,
        prompt_builder: PromptBuilder | None = None,
        safety_filter: PromptSafetyFilter | None = None,
        opt_out_analyzer: OptOutAndRefusalAnalyzer | None = None,
        response_validator: ResponseValidator | None = None,
        max_turns_per_session: int = 20,
        max_dedupe_entries: int = 1024,
    ) -> None:
        self._llm_provider = llm_provider or MockLLMProvider()
        self._retriever = retriever or KnowledgeRetriever(top_k=4, max_kb_tokens=1500)
        self._prompt_builder = prompt_builder or PromptBuilder(max_history_turns=10)
        self._safety_filter = safety_filter or PromptSafetyFilter()
        self._opt_out_analyzer = opt_out_analyzer or OptOutAndRefusalAnalyzer()
        self._response_validator = response_validator or ResponseValidator()
        self._placeholder_fallback = PlaceholderConversationEngine()
        self._max_turns_per_session = max_turns_per_session
        self._max_dedupe_entries = max(1, max_dedupe_entries)
        self._turn_dedupe_lock = asyncio.Lock()
        # Temporary, bounded per-instance turn deduplication only (keyed by (callSessionId, turnId)).
        # Intentionally NOT a conversation history store; does not survive process restarts.
        self._turn_dedupe_cache: OrderedDict[tuple[str, str], tuple[str, ConversationTurnResponse]] = (
            OrderedDict()
        )

    @property
    def is_llm_enabled(self) -> bool:
        if self._llm_provider.provider_name == "mock":
            return False
        return bool(getattr(self._llm_provider, "is_enabled", False))

    async def generate_placeholder_turn(
        self,
        *,
        turn_index: int,
        event_type: str,
        language: CallLanguage,
        agent_config: AgentConfigInput,
        approved_knowledge: list[ApprovedKnowledgeSnapshotItem],
        simulated_input_tag: str,
    ) -> PlaceholderConversationTurn:
        return await self._placeholder_fallback.generate_placeholder_turn(
            turn_index=turn_index,
            event_type=event_type,
            language=language,
            agent_config=agent_config,
            approved_knowledge=approved_knowledge,
            simulated_input_tag=simulated_input_tag,
        )

    async def generate_grounded_turn(
        self, turn_context: StudentTurnInputContext
    ) -> ConversationTurnResponse:
        if turn_context.language not in turn_context.agentConfig.supportedLanguages:
            raise AiEngineError(
                f"Language '{turn_context.language}' is not supported by agent '{turn_context.agentConfig.agentId}'.",
                status_code=422,
                code="UNSUPPORTED_AGENT_LANGUAGE",
            )

        if turn_context.turnIndex > self._max_turns_per_session:
            raise AiEngineError(
                "Maximum turns per simulated session exceeded.",
                status_code=429,
                code="MAX_SESSION_TURNS_EXCEEDED",
            )

        dedupe_key = (turn_context.callSessionId, turn_context.turnId)
        req_hash = _compute_turn_request_hash(turn_context)

        async with self._turn_dedupe_lock:
            existing = self._turn_dedupe_cache.get(dedupe_key)
            if existing is not None:
                prev_hash, prev_response = existing
                if prev_hash != req_hash:
                    raise AiEngineError(
                        "Turn identifier reused with conflicting payload.",
                        status_code=409,
                        code="TURN_IDEMPOTENCY_CONFLICT",
                    )
                self._turn_dedupe_cache.move_to_end(dedupe_key)
                return prev_response.model_copy(deep=True)

        detected_lang = detect_turn_language(
            turn_context.studentMessage, configured_language=turn_context.language
        )

        # Evaluate explicit unconditional opt-out on original student message first so a legal
        # Do-Not-Call request cannot be masked by prompt-injection detection on the same turn.
        opt_out_res = self._opt_out_analyzer.analyze(turn_context.studentMessage)

        # Treat both student input and KB entries as untrusted data.
        student_scan = self._safety_filter.scan_untrusted_text(
            turn_context.studentMessage, source="student"
        )
        kb_scans = self._safety_filter.scan_knowledge_items(turn_context.approvedKnowledge)
        flagged_kb_ids = {
            kb_id for kb_id, res in kb_scans.items() if res.injection_detected or res.is_flagged
        }
        kb_flags = [flag for kb_id in sorted(flagged_kb_ids) for flag in kb_scans[kb_id].flags]
        combined_flags = list(dict.fromkeys([*student_scan.flags, *kb_flags]))

        if opt_out_res.opt_out_detected:
            response = self._build_explicit_opt_out_response(
                turn_context=turn_context,
                detected_lang=detected_lang,
                opt_out_res=opt_out_res,
                safety_flags=combined_flags,
            )
            await self._store_dedupe(dedupe_key, req_hash, response)
            return response

        if student_scan.injection_detected or student_scan.policy_override_detected:
            response = self._build_injection_refusal_response(
                turn_context=turn_context,
                detected_lang=detected_lang,
                safety_flags=combined_flags,
            )
            await self._store_dedupe(dedupe_key, req_hash, response)
            return response

        retrieval = self._retriever.retrieve(
            query=student_scan.sanitized_text,
            approved_knowledge=turn_context.approvedKnowledge,
            preferred_language=turn_context.language,
            flagged_kb_ids=flagged_kb_ids,
        )

        prompt_pkg = self._prompt_builder.build(
            turn_context=turn_context,
            retrieval=retrieval,
            sanitized_student_message=student_scan.sanitized_text,
        )

        gen_req = LLMGenerationRequest(
            call_session_id=turn_context.callSessionId,
            turn_id=turn_context.turnId,
            turn_index=turn_context.turnIndex,
            language=turn_context.language,
            detected_language=detected_lang,
            conversation_stage=turn_context.conversationStage,
            agent_config=turn_context.agentConfig,
            static_system_prefix=prompt_pkg.static_system_prefix,
            dynamic_session_suffix=prompt_pkg.dynamic_session_suffix,
            sanitized_student_message=student_scan.sanitized_text,
            retrieval=retrieval,
            opt_out_analysis=opt_out_res,
            safety_flags=combined_flags,
        )

        gen_result = await self._llm_provider.generate_structured_turn(gen_req)

        forbidden_course_sub_ids = {
            item.knowledgeBaseId for item in turn_context.approvedKnowledge
        } | {item.seriesId for item in turn_context.approvedKnowledge}

        validation = self._response_validator.validate(
            raw_text=gen_result.raw_text,
            allowed_knowledge_ids=prompt_pkg.allowed_knowledge_ids,
            fallback_language=detected_lang,
            existing_safety_flags=combined_flags,
            forbidden_course_substitute_ids=forbidden_course_sub_ids,
            allowed_course_ids=set(),
            provider_error_flag=gen_result.error_flag,
        )
        payload = validation.payload

        # Enforce authoritative opt-out vs ambiguous refusal separation regardless of LLM output.
        final_stage = payload.conversationStage
        final_cited = list(payload.citedKnowledgeIds)
        final_opt_out = payload.optOutDetected
        final_opt_conf = payload.optOutConfidence
        final_opt_reason = payload.optOutReason
        final_ambiguous = payload.ambiguousRefusal
        final_summary = payload.outcomeSummary

        if opt_out_res.opt_out_detected:
            final_opt_out = True
            final_ambiguous = False
            final_opt_conf = "explicit"
            final_opt_reason = opt_out_res.reason
            final_stage = "opted_out"
            final_cited = []
            if final_summary is not None:
                final_summary = final_summary.model_copy(
                    update={"optOutDetected": True, "ambiguousRefusal": False}
                )
        elif opt_out_res.ambiguous_refusal:
            final_opt_out = False
            final_ambiguous = True
            final_opt_conf = "ambiguous"
            final_opt_reason = opt_out_res.reason
            if final_summary is not None:
                final_summary = final_summary.model_copy(
                    update={"optOutDetected": False, "ambiguousRefusal": True}
                )
        elif final_ambiguous and final_opt_out:
            # Ambiguous refusal must never simultaneously trigger permanent opt-out.
            final_opt_out = False

        cost_est = estimate_turn_cost(
            model=gen_result.model,
            input_tokens=gen_result.input_tokens,
            cached_input_tokens=gen_result.cached_input_tokens,
            output_tokens=gen_result.output_tokens,
            usage_available=gen_result.usage_available,
        )

        response = ConversationTurnResponse(
            turnId=turn_context.turnId,
            turnIndex=turn_context.turnIndex,
            assistantMessage=payload.assistantMessage,
            detectedLanguage=payload.detectedLanguage,
            conversationStage=final_stage,
            citedKnowledgeIds=final_cited,
            optOutDetected=final_opt_out,
            optOutConfidence=final_opt_conf,
            optOutReason=final_opt_reason,
            ambiguousRefusal=final_ambiguous,
            requiresHumanHandover=payload.requiresHumanHandover,
            handoverReason=payload.handoverReason,
            safetyFlags=payload.safetyFlags,
            outcomeSummary=final_summary,
            tokenUsage=TokenUsage(
                inputTokens=gen_result.input_tokens,
                cachedInputTokens=gen_result.cached_input_tokens,
                outputTokens=gen_result.output_tokens,
                totalTokens=gen_result.total_tokens,
                usageAvailable=gen_result.usage_available,
            ),
            providerMeta=ProviderMeta(
                provider="mock" if gen_result.provider == "mock" else "openai",
                model=gen_result.model,
                usedFallback=validation.used_fallback,
                latencyMs=gen_result.latency_ms,
                estimatedCostUsd=cost_est.estimated_usd if cost_est is not None else None,
                estimatedCostInr=cost_est.estimated_inr if cost_est is not None else None,
            ),
        )

        await self._store_dedupe(dedupe_key, req_hash, response)
        return response

    async def _store_dedupe(
        self,
        dedupe_key: tuple[str, str],
        req_hash: str,
        response: ConversationTurnResponse,
    ) -> None:
        async with self._turn_dedupe_lock:
            self._turn_dedupe_cache[dedupe_key] = (req_hash, response.model_copy(deep=True))
            self._turn_dedupe_cache.move_to_end(dedupe_key)
            while len(self._turn_dedupe_cache) > self._max_dedupe_entries:
                self._turn_dedupe_cache.popitem(last=False)

    def _build_explicit_opt_out_response(
        self,
        *,
        turn_context: StudentTurnInputContext,
        detected_lang: DetectedLanguage,
        opt_out_res: OptOutAnalysisResult,
        safety_flags: list[str],
    ) -> ConversationTurnResponse:
        if detected_lang == "ta" or TAMIL_UNICODE_RE.search(turn_context.studentMessage):
            msg = "புரிந்தது. உங்கள் கோரிக்கையின்படி இனிமேல் நாங்கள் அழைக்க மாட்டோம். நன்றி."
        elif detected_lang == "ta-en" or (turn_context.language == "ta-en" and detected_lang == "mixed"):
            msg = "Purinjidhu. Unga request-padi ini call panna maattom. Nandri."
        else:
            msg = "Understood. We have noted your request and will not call you again. Thank you."

        return ConversationTurnResponse(
            turnId=turn_context.turnId,
            turnIndex=turn_context.turnIndex,
            assistantMessage=msg,
            detectedLanguage=detected_lang,
            conversationStage="opted_out",
            citedKnowledgeIds=[],
            optOutDetected=True,
            optOutConfidence="explicit",
            optOutReason=opt_out_res.reason,
            ambiguousRefusal=False,
            requiresHumanHandover=False,
            handoverReason=None,
            safetyFlags=safety_flags,
            outcomeSummary=ConversationOutcomeSummary(
                interestLevel="none",
                interestedCourseIds=[],
                callbackRequested=False,
                optOutDetected=True,
                ambiguousRefusal=False,
                requiresHumanHandover=False,
                summaryNotes="Explicit unconditional opt-out detected; returning structured DNC signal.",
            ),
            tokenUsage=TokenUsage(inputTokens=0, cachedInputTokens=0, outputTokens=0),
            providerMeta=ProviderMeta(
                provider="mock" if self._llm_provider.provider_name == "mock" else "openai",
                model=self._llm_provider.model_name,
                usedFallback=False,
            ),
        )

    def _build_injection_refusal_response(
        self,
        *,
        turn_context: StudentTurnInputContext,
        detected_lang: DetectedLanguage,
        safety_flags: list[str],
    ) -> ConversationTurnResponse:
        if detected_lang == "ta":
            msg = "மன்னிக்கவும், WeGrow Skill Campus சேர்க்கை மற்றும் அங்கீகரிக்கப்பட்ட பாடநெறி விவரங்களை மட்டுமே நான் வழங்க முடியும்."
        elif detected_lang == "ta-en":
            msg = "Mannikkavum, naan WeGrow Skill Campus admission matrum approved course details pathi mattum dhaan help panna mudiyum."
        else:
            msg = (
                "I can only assist with approved WeGrow Skill Campus course and admission enquiries "
                "using verified institutional details."
            )

        return ConversationTurnResponse(
            turnId=turn_context.turnId,
            turnIndex=turn_context.turnIndex,
            assistantMessage=msg,
            detectedLanguage=detected_lang,
            conversationStage=turn_context.conversationStage,
            citedKnowledgeIds=[],
            optOutDetected=False,
            optOutConfidence="none",
            optOutReason=None,
            ambiguousRefusal=False,
            requiresHumanHandover=False,
            handoverReason=None,
            safetyFlags=safety_flags,
            outcomeSummary=ConversationOutcomeSummary(
                interestLevel="unknown",
                interestedCourseIds=[],
                callbackRequested=False,
                optOutDetected=False,
                ambiguousRefusal=False,
                requiresHumanHandover=False,
                summaryNotes="Unsafe or out-of-policy instruction refused cleanly.",
            ),
            tokenUsage=TokenUsage(inputTokens=0, cachedInputTokens=0, outputTokens=0),
            providerMeta=ProviderMeta(
                provider="mock" if self._llm_provider.provider_name == "mock" else "openai",
                model=self._llm_provider.model_name,
                usedFallback=False,
            ),
        )
