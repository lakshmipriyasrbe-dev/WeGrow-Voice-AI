"""AI conversation interface, Step 3 placeholder, Step 5A grounded core, and Step 5B disabled-by-default OpenAI provider."""

from app.ai.base import BaseConversationEngine, PlaceholderConversationEngine
from app.ai.cost_estimator import CostEstimate, estimate_turn_cost
from app.ai.evaluation import (
    BinaryClassificationMetrics,
    EvaluationBenchmarkReport,
    EvaluationScenarioCase,
    build_multilingual_eval_cases,
    compute_binary_classification_metrics,
    run_offline_multilingual_evaluation,
)
from app.ai.grounded_engine import KnowledgeGroundedConversationEngine
from app.ai.llm_provider import (
    BaseLLMProvider,
    LLMGenerationRequest,
    LLMGenerationResult,
    MockLLMProvider,
)
from app.ai.openai_provider import (
    OpenAIProvider,
    OpenAIProviderConfig,
    build_strict_turn_json_schema,
    select_conversation_provider,
)
from app.ai.prompt_builder import BuiltPromptPackage, PromptBuilder
from app.ai.response_validator import ResponseValidator, ValidationOutcome
from app.ai.retriever import KnowledgeRetriever, RetrievalResult, RetrievedKnowledgeChunk
from app.ai.safety import (
    OptOutAnalysisResult,
    OptOutAndRefusalAnalyzer,
    PromptSafetyFilter,
    PromptSafetyScanResult,
    detect_turn_language,
)

__all__ = [
    "BaseConversationEngine",
    "PlaceholderConversationEngine",
    "KnowledgeGroundedConversationEngine",
    "BaseLLMProvider",
    "MockLLMProvider",
    "OpenAIProvider",
    "OpenAIProviderConfig",
    "select_conversation_provider",
    "build_strict_turn_json_schema",
    "CostEstimate",
    "estimate_turn_cost",
    "BinaryClassificationMetrics",
    "EvaluationScenarioCase",
    "EvaluationBenchmarkReport",
    "build_multilingual_eval_cases",
    "compute_binary_classification_metrics",
    "run_offline_multilingual_evaluation",
    "LLMGenerationRequest",
    "LLMGenerationResult",
    "KnowledgeRetriever",
    "RetrievalResult",
    "RetrievedKnowledgeChunk",
    "PromptBuilder",
    "BuiltPromptPackage",
    "PromptSafetyFilter",
    "PromptSafetyScanResult",
    "OptOutAndRefusalAnalyzer",
    "OptOutAnalysisResult",
    "ResponseValidator",
    "ValidationOutcome",
    "detect_turn_language",
]
