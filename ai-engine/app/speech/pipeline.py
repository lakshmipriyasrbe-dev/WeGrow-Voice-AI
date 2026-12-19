import hashlib
import time

from app.ai.grounded_engine import KnowledgeGroundedConversationEngine
from app.schemas.conversation import ConversationTurnResponse, StudentTurnInputContext
from app.speech.audio_validation import (
    validate_audio_input,
    validate_speech_recognition_request,
)
from app.speech.exceptions import (
    InvalidAudioError,
    InvalidTtsInputError,
    SpeechError,
    TranscriptValidationError,
    TtsProviderError,
)
from app.speech.pipeline_schemas import (
    MAX_PIPELINE_STUDENT_MESSAGE_LENGTH,
    SimulatedMediaInput,
    SimulatedSpeechTurnRequest,
    SimulatedSpeechTurnResult,
    SpeechPipelineMetadata,
    SpeechPipelineSttSummary,
)
from app.speech.schemas import (
    ALLOWED_TTS_LANGUAGES,
    MAX_TTS_DURATION_MS,
    MAX_TTS_TEXT_LENGTH,
    SpeechRecognitionRequest,
    SpeechRecognitionResult,
    SpeechSynthesisRequest,
    SpeechSynthesisResult,
    TtsLanguage,
)
from app.speech.stt.base import BaseSpeechToTextProvider
from app.speech.tts.base import BaseTextToSpeechProvider
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.speech.pipeline")


class SpeechConversationPipelineService:
    """
    Offline internal Python speech pipeline orchestrating:

        Simulated Audio -> Inbound Audio Validation -> BaseSpeechToTextProvider
        -> Transcript Validation (1..2000 chars, zero silent truncation)
        -> KnowledgeGroundedConversationEngine (Step 5)
        -> BaseTextToSpeechProvider -> Output Audio Validation -> SimulatedSpeechTurnResult

    Architecture & Security Boundary (Step 6C Option A):
    - Internal service class only; not exposed on any public or internal HTTP route.
    - Never opens network connections, never mutates Step 5 deduplication semantics,
      never enables live calling/recording/external vendor flags, and never accesses MongoDB.
    - Keeps media payload strictly separate from `trusted_context`, constructing Step 5
      `StudentTurnInputContext` solely from validated STT text and `trusted_context`.
    - Logs operational metrics and IDs only; never logs raw audio, transcripts, assistant
      responses, student names, or knowledge base contents.
    """

    def __init__(
        self,
        *,
        stt_provider: BaseSpeechToTextProvider,
        conversation_engine: KnowledgeGroundedConversationEngine,
        tts_provider: BaseTextToSpeechProvider,
    ) -> None:
        if not isinstance(stt_provider, BaseSpeechToTextProvider):
            raise TypeError("stt_provider must implement BaseSpeechToTextProvider.")
        if not isinstance(conversation_engine, KnowledgeGroundedConversationEngine):
            raise TypeError(
                "conversation_engine must be a KnowledgeGroundedConversationEngine instance."
            )
        if not isinstance(tts_provider, BaseTextToSpeechProvider):
            raise TypeError("tts_provider must implement BaseTextToSpeechProvider.")

        self._stt_provider = stt_provider
        self._conversation_engine = conversation_engine
        self._tts_provider = tts_provider

    def _validate_recognized_transcript(
        self,
        *,
        stt_result: SpeechRecognitionResult,
        request_id: str,
    ) -> str:
        """
        Fail-closed transcript gate executed strictly before Step 5:
        - Rejects no-speech or whitespace-only transcripts (`EMPTY_STT_TRANSCRIPT`).
        - Rejects transcripts exceeding 2000 characters (`TRANSCRIPT_TOO_LONG`) without
          silent truncation or partial forwarding.
        """
        raw_transcript = stt_result.transcript if isinstance(stt_result.transcript, str) else ""
        normalized = raw_transcript.strip()

        if stt_result.status == "no_speech" or not normalized:
            logger.warning(
                "Step 6C pipeline rejected empty STT transcript",
                extra={
                    "details": {
                        "requestId": request_id,
                        "sttStatus": stt_result.status,
                        "errorCode": "EMPTY_STT_TRANSCRIPT",
                    }
                },
            )
            raise TranscriptValidationError(
                "Recognized speech transcript is empty.",
                status_code=422,
                code="EMPTY_STT_TRANSCRIPT",
                details={
                    "requestId": request_id,
                    "sttStatus": stt_result.status,
                },
            )

        transcript_len = len(normalized)
        if transcript_len > MAX_PIPELINE_STUDENT_MESSAGE_LENGTH:
            logger.warning(
                "Step 6C pipeline rejected over-length STT transcript without truncation",
                extra={
                    "details": {
                        "requestId": request_id,
                        "transcriptLength": transcript_len,
                        "maxLength": MAX_PIPELINE_STUDENT_MESSAGE_LENGTH,
                        "errorCode": "TRANSCRIPT_TOO_LONG",
                    }
                },
            )
            raise TranscriptValidationError(
                f"Recognized transcript length ({transcript_len}) exceeds maximum permitted "
                f"limit of {MAX_PIPELINE_STUDENT_MESSAGE_LENGTH} characters.",
                status_code=422,
                code="TRANSCRIPT_TOO_LONG",
                details={
                    "requestId": request_id,
                    "transcriptLength": transcript_len,
                    "maxLength": MAX_PIPELINE_STUDENT_MESSAGE_LENGTH,
                },
            )

        return normalized

    def _validate_output_audio(
        self,
        *,
        tts_result: SpeechSynthesisResult,
        media: SimulatedMediaInput,
    ) -> str:
        """
        Verifies synthesized TTS audio bytes, format, sample rate, channels, and structural
        container headers before returning the pipeline result, returning SHA-256 digest.
        """
        if not isinstance(tts_result, SpeechSynthesisResult):
            raise TtsProviderError(
                "TTS provider did not return a valid SpeechSynthesisResult.",
                details={"requestId": media.request_id},
            )

        if (
            tts_result.audio_format != media.output_audio_format
            or tts_result.sample_rate != media.output_sample_rate
            or tts_result.channels != media.output_channels
        ):
            raise TtsProviderError(
                "Synthesized audio parameters do not match requested output format settings.",
                details={
                    "requestId": media.request_id,
                    "expectedFormat": media.output_audio_format,
                    "actualFormat": tts_result.audio_format,
                    "expectedSampleRate": media.output_sample_rate,
                    "actualSampleRate": tts_result.sample_rate,
                    "expectedChannels": media.output_channels,
                    "actualChannels": tts_result.channels,
                },
            )

        try:
            validate_audio_input(
                audio_data=tts_result.audio_data,
                audio_format=tts_result.audio_format,
                sample_rate=tts_result.sample_rate,
                channels=tts_result.channels,
                max_duration_ms=MAX_TTS_DURATION_MS,
            )
        except InvalidAudioError as exc:
            logger.warning(
                "Step 6C output audio validation failed",
                extra={
                    "details": {
                        "requestId": media.request_id,
                        "provider": tts_result.provider,
                        "validationErrorCode": exc.code,
                    }
                },
            )
            raise TtsProviderError(
                f"Synthesized output audio failed validation ({exc.code}).",
                details={
                    "requestId": media.request_id,
                    "provider": tts_result.provider,
                    "validationErrorCode": exc.code,
                },
            ) from exc

        return hashlib.sha256(tts_result.audio_data).hexdigest()

    async def process_simulated_speech_turn(
        self,
        request: SimulatedSpeechTurnRequest,
    ) -> SimulatedSpeechTurnResult:
        """Executes a single offline simulated speech turn from audio input to validated audio output."""
        if not isinstance(request, SimulatedSpeechTurnRequest):
            raise SpeechError(
                "Expected a validated SimulatedSpeechTurnRequest instance.",
                status_code=400,
                code="INVALID_PIPELINE_REQUEST",
            )

        pipeline_start = time.perf_counter()
        media = request.media
        trusted = request.trusted_context

        logger.info(
            "Step 6C simulated speech turn started",
            extra={"details": request.to_safe_log_dict()},
        )

        # 1. Construct STT request strictly from `media` and pre-validate inbound audio payload.
        stt_request = SpeechRecognitionRequest(
            request_id=media.request_id,
            audio_data=media.audio_data,
            audio_format=media.audio_format,
            sample_rate=media.sample_rate,
            channels=media.channels,
            language_hint=media.language_hint,
            metadata=media.metadata,
        )
        validated_in_meta = validate_speech_recognition_request(stt_request)

        # 2. Run STT adapter.
        stt_start = time.perf_counter()
        stt_result = await self._stt_provider.transcribe(stt_request)
        stt_latency_ms = round((time.perf_counter() - stt_start) * 1000.0, 3)

        if not isinstance(stt_result, SpeechRecognitionResult):
            raise SpeechError(
                "STT provider did not return a valid SpeechRecognitionResult.",
                status_code=502,
                code="STT_PROVIDER_ERROR",
                details={"requestId": media.request_id},
            )

        # 3. Fail-closed transcript validation (1..2000 chars, zero silent truncation).
        validated_transcript = self._validate_recognized_transcript(
            stt_result=stt_result,
            request_id=media.request_id,
        )

        # 4. Assemble Step 5 StudentTurnInputContext from trusted_context + validated transcript only.
        turn_context = StudentTurnInputContext(
            callSessionId=trusted.callSessionId,
            turnId=trusted.turnId,
            turnIndex=trusted.turnIndex,
            studentMessage=validated_transcript,
            language=trusted.language,
            conversationStage=trusted.conversationStage,
            studentFirstName=trusted.studentFirstName,
            qualificationHint=trusted.qualificationHint,
            recentHistory=trusted.recentHistory,
            agentConfig=trusted.agentConfig,
            approvedKnowledge=trusted.approvedKnowledge,
        )

        # 5. Execute Step 5 KnowledgeGroundedConversationEngine (propagates 409 conflict before TTS).
        conv_start = time.perf_counter()
        turn_response = await self._conversation_engine.generate_grounded_turn(turn_context)
        conversation_latency_ms = round((time.perf_counter() - conv_start) * 1000.0, 3)

        if not isinstance(turn_response, ConversationTurnResponse):
            raise SpeechError(
                "Conversation engine returned an unexpected response type.",
                status_code=500,
                code="CONVERSATION_ENGINE_ERROR",
                details={"requestId": media.request_id},
            )

        # 6. Prepare and execute TTS synthesis on the approved Step 5 assistant response.
        assistant_text = (turn_response.assistantMessage or "").strip()
        if not assistant_text or len(assistant_text) > MAX_TTS_TEXT_LENGTH:
            raise InvalidTtsInputError(
                "Assistant response text length is outside supported TTS bounds.",
                details={
                    "requestId": media.request_id,
                    "textLength": len(assistant_text),
                    "maxLength": MAX_TTS_TEXT_LENGTH,
                },
            )

        tts_language: TtsLanguage = (
            turn_response.detectedLanguage
            if turn_response.detectedLanguage in ALLOWED_TTS_LANGUAGES
            else trusted.language
        )

        tts_request = SpeechSynthesisRequest(
            request_id=media.request_id,
            text=assistant_text,
            language=tts_language,
            voice_id=media.voice_id,
            audio_format=media.output_audio_format,
            sample_rate=media.output_sample_rate,
            channels=media.output_channels,
            speaking_rate=media.speaking_rate,
            metadata=media.tts_metadata,
        )

        tts_start = time.perf_counter()
        tts_result = await self._tts_provider.synthesize(tts_request)
        tts_latency_ms = round((time.perf_counter() - tts_start) * 1000.0, 3)

        # 7. Independent pipeline-level output audio validation.
        output_audio_sha256 = self._validate_output_audio(
            tts_result=tts_result,
            media=media,
        )

        total_latency_ms = round((time.perf_counter() - pipeline_start) * 1000.0, 3)

        result = SimulatedSpeechTurnResult(
            callSessionId=trusted.callSessionId,
            turnId=trusted.turnId,
            turnIndex=trusted.turnIndex,
            stt=SpeechPipelineSttSummary(
                request_id=stt_result.request_id,
                provider=stt_result.provider,
                status=stt_result.status,
                detected_language=stt_result.detected_language,
                confidence=stt_result.confidence,
                transcript_length=len(validated_transcript),
                transcript=validated_transcript,
                is_final=stt_result.is_final,
                input_audio_bytes=validated_in_meta.payload_bytes,
                input_duration_ms=validated_in_meta.duration_ms,
                duration_validated=validated_in_meta.duration_validated,
                metadata=stt_result.metadata,
            ),
            conversation=turn_response,
            tts=tts_result,
            pipeline_meta=SpeechPipelineMetadata(
                execution_mode="offline_simulated",
                stt_provider=self._stt_provider.provider_name,
                llm_provider=turn_response.providerMeta.provider,
                tts_provider=self._tts_provider.provider_name,
                stt_latency_ms=stt_latency_ms,
                conversation_latency_ms=conversation_latency_ms,
                tts_latency_ms=tts_latency_ms,
                total_latency_ms=total_latency_ms,
                output_audio_validated=True,
                output_audio_sha256=output_audio_sha256,
                tts_executed=True,
            ),
        )

        logger.info(
            "Step 6C simulated speech turn completed",
            extra={"details": result.to_safe_log_dict()},
        )
        return result
