from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError

from app.ai.base import PlaceholderConversationEngine
from app.ai.grounded_engine import KnowledgeGroundedConversationEngine
from app.ai.openai_provider import select_conversation_provider
from app.ai.prompt_builder import PromptBuilder
from app.ai.retriever import KnowledgeRetriever
from app.config.settings import Settings, get_settings
from app.routers import health, internal, simulation, webhooks
from app.services.call_execution_service import CallExecutionService
from app.services.node_callback_client import NodeCallbackClient
from app.speech import (
    DisabledSpeechPlaceholder,
    MockSTTProvider,
    MockTTSProvider,
    SpeechConversationPipelineService,
)
from app.telephony.registry import TelephonyAdapterRegistry
from app.utils.exceptions import (
    AiEngineError,
    ai_engine_error_handler,
    unhandled_error_handler,
    validation_error_handler,
)
from app.utils.internal_auth import ReplayNonceStore
from app.utils.logging import configure_logging


def create_app(settings_override: Settings | None = None) -> FastAPI:
    """Create and configure the isolated Python FastAPI AI Engine application."""
    settings = settings_override or get_settings()
    logger = configure_logging(settings.log_level)

    replay_nonce_store = ReplayNonceStore(
        max_entries=settings.internal_replay_nonce_max_entries
    )
    telephony_registry = TelephonyAdapterRegistry(
        settings=settings,
        nonce_store=replay_nonce_store,
    )
    telephony_adapter = telephony_registry.resolve_active_adapter()
    conversation_engine = PlaceholderConversationEngine()
    grounded_conversation_engine = KnowledgeGroundedConversationEngine(
        llm_provider=select_conversation_provider(settings),
        retriever=KnowledgeRetriever(
            top_k=settings.conversation_max_retrieval_chunks,
            max_kb_tokens=settings.conversation_max_kb_tokens,
        ),
        prompt_builder=PromptBuilder(max_history_turns=settings.conversation_max_history_turns),
        max_turns_per_session=settings.conversation_max_turns_per_session,
    )
    speech_processor = DisabledSpeechPlaceholder()
    simulated_speech_pipeline = SpeechConversationPipelineService(
        stt_provider=MockSTTProvider(),
        conversation_engine=grounded_conversation_engine,
        tts_provider=MockTTSProvider(),
    )
    node_callback_client = NodeCallbackClient(settings=settings)
    call_execution_service = CallExecutionService(
        telephony_adapter=telephony_adapter,
        conversation_engine=conversation_engine,
        speech_processor=speech_processor,
        callback_client=node_callback_client,
    )

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        logger.info(
            "Starting WeGrow Voice AI FastAPI Engine (Step 3 Simulation Foundation)",
            extra={"details": settings.feature_flags_summary()},
        )
        yield
        logger.info("Shutting down WeGrow Voice AI FastAPI Engine")

    app = FastAPI(
        title="WeGrow Voice AI — Python FastAPI AI Engine",
        version=settings.service_version,
        description=(
            "Execution plane for WeGrow Voice AI (Module 6 Step 3). "
            "Currently runs strictly with SimulatedTelephonyAdapter and deterministic placeholder "
            "responses; live calling, OpenAI LLM, Sarvam STT/TTS, recording, and direct DB access "
            "are disabled."
        ),
        lifespan=lifespan,
    )

    app.state.settings = settings
    app.state.telephony_registry = telephony_registry
    app.state.telephony_adapter = telephony_adapter
    app.state.node_callback_client = node_callback_client
    app.state.conversation_engine = conversation_engine
    app.state.grounded_conversation_engine = grounded_conversation_engine
    app.state.speech_processor = speech_processor
    app.state.simulated_speech_pipeline = simulated_speech_pipeline
    app.state.replay_nonce_store = replay_nonce_store
    app.state.call_execution_service = call_execution_service

    app.add_exception_handler(AiEngineError, ai_engine_error_handler)
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.add_exception_handler(Exception, unhandled_error_handler)

    app.include_router(health.router)
    app.include_router(simulation.router)
    app.include_router(internal.router)
    app.include_router(webhooks.router)

    return app


app = create_app()

