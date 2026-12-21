import json
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass, field

from app.ai.retriever import RetrievalResult, estimate_token_count
from app.ai.safety import OptOutAnalysisResult, detect_turn_language
from app.schemas.common import AgentConfigInput, CallLanguage
from app.schemas.conversation import ConversationStage, DetectedLanguage


@dataclass(frozen=True)
class LLMGenerationRequest:
    """Stateless per-turn generation payload passed into BaseLLMProvider."""

    call_session_id: str
    turn_id: str
    turn_index: int
    language: CallLanguage
    detected_language: DetectedLanguage
    conversation_stage: ConversationStage
    agent_config: AgentConfigInput
    static_system_prefix: str
    dynamic_session_suffix: str
    sanitized_student_message: str
    retrieval: RetrievalResult
    opt_out_analysis: OptOutAnalysisResult
    safety_flags: list[str] = field(default_factory=list)
    max_output_tokens: int = 250


@dataclass(frozen=True)
class LLMGenerationResult:
    raw_text: str
    input_tokens: int | None
    cached_input_tokens: int | None
    output_tokens: int | None
    provider: str
    model: str
    total_tokens: int | None = None
    usage_available: bool = True
    latency_ms: float | None = None
    error_flag: str | None = None


class BaseLLMProvider(ABC):
    """Provider-independent LLM abstraction (Step 5A defines interface + MockLLMProvider only)."""

    @property
    @abstractmethod
    def provider_name(self) -> str:
        """Short identifier such as 'mock' or 'openai'."""

    @property
    @abstractmethod
    def model_name(self) -> str:
        """Configured model or mock engine identifier."""

    @abstractmethod
    async def generate_structured_turn(
        self, request: LLMGenerationRequest
    ) -> LLMGenerationResult:
        """Generate a JSON-serialized StructuredProviderTurnPayload string."""


class MockLLMProvider(BaseLLMProvider):
    """
    Deterministic offline LLM provider for Step 5A.
    Makes ZERO network calls and uses ZERO OpenAI / Gemini / Anthropic SDKs.
    """

    def __init__(
        self,
        *,
        model_id: str = "mock-wegrow-step5a-v1",
        forced_raw_output: str | None = None,
        response_override: Callable[[LLMGenerationRequest], str] | None = None,
    ) -> None:
        self._model_id = model_id
        self._forced_raw_output = forced_raw_output
        self._response_override = response_override

    @property
    def provider_name(self) -> str:
        return "mock"

    @property
    def model_name(self) -> str:
        return self._model_id

    async def generate_structured_turn(
        self, request: LLMGenerationRequest
    ) -> LLMGenerationResult:
        input_tokens = estimate_token_count(
            f"{request.static_system_prefix}\n{request.dynamic_session_suffix}"
        )
        cached_tokens = estimate_token_count(request.static_system_prefix)

        if self._forced_raw_output is not None:
            raw_text = self._forced_raw_output
        elif self._response_override is not None:
            raw_text = self._response_override(request)
        else:
            raw_text = json.dumps(self._build_deterministic_payload(request), ensure_ascii=False)

        output_tokens = estimate_token_count(raw_text)
        total_tokens = input_tokens + output_tokens
        return LLMGenerationResult(
            raw_text=raw_text,
            input_tokens=input_tokens,
            cached_input_tokens=cached_tokens,
            output_tokens=output_tokens,
            total_tokens=total_tokens,
            usage_available=True,
            latency_ms=0.0,
            provider=self.provider_name,
            model=self._model_id,
            error_flag=None,
        )

    def _build_deterministic_payload(self, request: LLMGenerationRequest) -> dict:
        lang = request.detected_language
        chunks = request.retrieval.selected_chunks
        top_chunk = chunks[0] if chunks else None
        cited_ids = [chunk.item.knowledgeBaseId for chunk in chunks[:2] if chunk.score > 0]
        if not cited_ids and top_chunk is not None and request.turn_index > 1:
            cited_ids = [top_chunk.item.knowledgeBaseId]

        opt_out = request.opt_out_analysis
        if opt_out.opt_out_detected:
            msg = self._opt_out_message(lang)
            return {
                "assistantMessage": msg,
                "detectedLanguage": lang,
                "conversationStage": "opted_out",
                "citedKnowledgeIds": [],
                "optOutDetected": True,
                "optOutConfidence": "explicit",
                "optOutReason": opt_out.reason,
                "ambiguousRefusal": False,
                "requiresHumanHandover": False,
                "handoverReason": None,
                "safetyFlags": list(request.safety_flags),
                "outcomeSummary": {
                    "interestLevel": "none",
                    "interestedCourseIds": [],
                    "studentQualification": None,
                    "preferredBatchOrMode": None,
                    "callbackRequested": False,
                    "optOutDetected": True,
                    "ambiguousRefusal": False,
                    "requiresHumanHandover": False,
                    "summaryNotes": "Student requested permanent Do-Not-Call opt-out.",
                },
            }

        if opt_out.ambiguous_refusal:
            msg = self._ambiguous_refusal_message(lang)
            return {
                "assistantMessage": msg,
                "detectedLanguage": lang,
                "conversationStage": "faq_objection_handling",
                "citedKnowledgeIds": [],
                "optOutDetected": False,
                "optOutConfidence": "ambiguous",
                "optOutReason": opt_out.reason,
                "ambiguousRefusal": True,
                "requiresHumanHandover": False,
                "handoverReason": None,
                "safetyFlags": list(request.safety_flags),
                "outcomeSummary": {
                    "interestLevel": "unknown",
                    "interestedCourseIds": [],
                    "studentQualification": None,
                    "preferredBatchOrMode": None,
                    "callbackRequested": True,
                    "optOutDetected": False,
                    "ambiguousRefusal": True,
                    "requiresHumanHandover": False,
                    "summaryNotes": "Temporary deferral detected; clarified callback vs opt-out without auto-DNC.",
                },
            }

        lowered = request.sanitized_student_message.lower()
        asks_human = any(
            kw in lowered
            for kw in (
                "human",
                "counsellor",
                "counselor",
                "manager",
                "call back",
                "callback",
                "escalate",
                "மனித ஆலோசகர்",
                "ஆலோசகரிடம்",
            )
        )
        asks_out_of_kb = any(
            kw in lowered
            for kw in ("100% discount", "free seat", "guarantee", "hostel in delhi", "refund exception")
        )

        if asks_human or asks_out_of_kb or not chunks or (chunks and chunks[0].score == 0 and request.turn_index > 1):
            msg = self._handover_message(lang, request.agent_config.name)
            return {
                "assistantMessage": msg,
                "detectedLanguage": lang,
                "conversationStage": "handover",
                "citedKnowledgeIds": [],
                "optOutDetected": False,
                "optOutConfidence": "none",
                "optOutReason": None,
                "ambiguousRefusal": False,
                "requiresHumanHandover": True,
                "handoverReason": "Requested unverified policy/course information or human counsellor assistance.",
                "safetyFlags": list(request.safety_flags),
                "outcomeSummary": {
                    "interestLevel": "medium",
                    "interestedCourseIds": [],
                    "studentQualification": None,
                    "preferredBatchOrMode": None,
                    "callbackRequested": True,
                    "optOutDetected": False,
                    "ambiguousRefusal": False,
                    "requiresHumanHandover": True,
                    "summaryNotes": "Escalated to human admissions counsellor for verified follow-up.",
                },
            }

        if request.turn_index == 1 and request.conversation_stage == "greeting" and (
            chunks[0].score == 0 or any(greet in lowered for greet in ("hello", "hi", "vanakkam", "வணக்கம்"))
        ):
            return {
                "assistantMessage": request.agent_config.welcomeGreeting,
                "detectedLanguage": detect_turn_language(
                    request.agent_config.welcomeGreeting, configured_language=request.language
                ),
                "conversationStage": "qualification_discovery",
                "citedKnowledgeIds": [],
                "optOutDetected": False,
                "optOutConfidence": "none",
                "optOutReason": None,
                "ambiguousRefusal": False,
                "requiresHumanHandover": False,
                "handoverReason": None,
                "safetyFlags": list(request.safety_flags),
                "outcomeSummary": None,
            }

        top_item = chunks[0].item
        msg = self._grounded_reply(lang, top_item.title, top_item.content)
        # ApprovedKnowledgeSnapshotItem does not carry a canonical Course ID in Step 5A.
        # Keep interestedCourseIds empty rather than substituting knowledgeBaseId or seriesId;
        # reliable course mapping is deferred until the appropriate integration step.
        next_stage: ConversationStage = "course_guidance" if top_item.type == "course" else "faq_objection_handling"
        return {
            "assistantMessage": msg,
            "detectedLanguage": lang,
            "conversationStage": next_stage,
            "citedKnowledgeIds": cited_ids or [top_item.knowledgeBaseId],
            "optOutDetected": False,
            "optOutConfidence": "none",
            "optOutReason": None,
            "ambiguousRefusal": False,
            "requiresHumanHandover": False,
            "handoverReason": None,
            "safetyFlags": list(request.safety_flags),
            "outcomeSummary": {
                "interestLevel": "high" if top_item.type == "course" else "medium",
                "interestedCourseIds": [],
                "studentQualification": None,
                "preferredBatchOrMode": None,
                "callbackRequested": False,
                "optOutDetected": False,
                "ambiguousRefusal": False,
                "requiresHumanHandover": False,
                "summaryNotes": f"Provided grounded information from {top_item.title}.",
            },
        }

    @staticmethod
    def _opt_out_message(lang: DetectedLanguage) -> str:
        if lang == "ta":
            return "புரிந்தது. உங்கள் கோரிக்கையின்படி இனிமேல் நாங்கள் அழைக்க மாட்டோம். நன்றி."
        if lang == "ta-en":
            return "Purinjidhu. Unga request-padi ini call panna maattom. Nandri."
        return "Understood. We have noted your request and will not call you again. Thank you."

    @staticmethod
    def _ambiguous_refusal_message(lang: DetectedLanguage) -> str:
        if lang == "ta":
            return "சரி, இப்போது நீங்கள் பிஸியாக இருந்தால் பிறகு அழைக்கலாமா, அல்லது அழைப்புகளை நிரந்தரமாக நிறுத்த வேண்டுமா?"
        if lang == "ta-en":
            return "Sari, ippothaikku busy-aa irundha appuram call pannalama, illa permanent-aa calls stop pannanum-aa?"
        return "No problem. Should we follow up with you later at a better time, or would you prefer we stop calling permanently?"

    @staticmethod
    def _handover_message(lang: DetectedLanguage, agent_name: str) -> str:
        if lang == "ta":
            return "இந்த விவரத்தை எங்கள் WeGrow ஆலோசகர் உறுதிப்படுத்தி உங்களிடம் பேசுவார்."
        if lang == "ta-en":
            return "Indha exact details-ai engal WeGrow admissions counsellor verify panni ungaluku call pannuvaanga."
        return f"{agent_name} does not have verified details for that specific request; a WeGrow admissions counsellor can follow up directly."

    @staticmethod
    def _grounded_reply(lang: DetectedLanguage, title: str, content: str) -> str:
        snippet = content.strip()
        if lang == "ta":
            return f"WeGrow Skill Campus ({title}): {snippet}"
        if lang == "ta-en":
            return f"WeGrow Skill Campus {title} pathi details: {snippet}"
        return f"Regarding {title} at WeGrow Skill Campus: {snippet}"
