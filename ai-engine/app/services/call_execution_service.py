import asyncio
import hashlib
import json
from datetime import datetime, timezone

from app.ai.base import BaseConversationEngine
from app.schemas.execution import (
    InitializeSimulatedSessionRequest,
    InternalExecuteCallRequest,
    InternalExecutionResultResponse,
    InternalTerminateCallRequest,
    PlaceholderConversationTurn,
    SimulatedConversationEventRequest,
    SimulatedExecutionSessionResponse,
    TerminateSimulatedSessionRequest,
)
from app.schemas.telephony import (
    CANONICAL_TELEPHONY_STATES,
    DispatchStatusCallbackRequest,
    NormalizedTelephonyEvent,
    OutboundDialCommand,
    ProviderCallStatusResponse,
    SimulatedFailureMode,
    TelephonyCallRecord,
    TelephonyEvent,
)
from app.services.node_callback_client import NodeCallbackClient
from app.speech.base import BaseSpeechProcessor
from app.telephony.base import BaseTelephonyAdapter
from app.utils.exceptions import AiEngineError
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.call_execution")


def classify_restart_dispatch_lookup(
    *,
    previous_engine_instance_id: str | None,
    current_engine_instance_id: str,
    known_provider_call_id: str | None,
    status_found: bool,
) -> dict[str, object]:
    """
    Classifies lookup outcomes across potential single-instance Python restarts.
    Because simulation state resides in process memory (no Redis/DB persistence in Python),
    recovery after a crash between simulated call creation and HTTP response is explicitly
    NOT duplicate-free and is classified as UNCERTAIN_DISPATCH_PYTHON_RESTART.
    """
    instance_changed = bool(
        previous_engine_instance_id
        and previous_engine_instance_id != current_engine_instance_id
    )
    if status_found:
        return {
            "classification": "ACTIVE_SIMULATED_CALL",
            "restarted": instance_changed,
            "duplicateFreeGuaranteed": False,
        }
    if not known_provider_call_id:
        return {
            "classification": (
                "UNCERTAIN_DISPATCH_PYTHON_RESTART"
                if instance_changed or previous_engine_instance_id
                else "UNKNOWN_PROVIDER_CALL"
            ),
            "restarted": instance_changed,
            "duplicateFreeGuaranteed": False,
        }
    return {
        "classification": (
            "PROVIDER_SESSION_LOST_ON_RESTART"
            if instance_changed
            else "UNKNOWN_PROVIDER_CALL"
        ),
        "restarted": instance_changed,
        "duplicateFreeGuaranteed": False,
    }


def _compute_internal_payload_hash(req: InternalExecuteCallRequest) -> str:
    """
    Hashes the immutable logical operation payload so a transport retry after a lost HTTP
    response produces an identical hash even if Node.js issues a new CallSession / attemptNumber,
    while any change to target queue/campaign/lead/agent/knowledge/mode still conflicts (409).

    NOTE (Single-Instance Limitation): _idempotency and _sessions reside in FastAPI process
    memory in Step 3-4. Process restarts reset in-memory stores; Step 5+/production horizontal
    scaling must back idempotency with Redis or a persistent Node-side execution ledger.
    """
    canonical_data = req.model_dump(
        exclude={"idempotencyKey", "correlationId", "callSessionId", "attemptNumber"},
        mode="json",
    )
    serialized = json.dumps(canonical_data, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class CallExecutionService:
    """
    Async call execution orchestrator (Step 3).
    Manages ephemeral simulated session state without touching MongoDB or external APIs.
    """

    def __init__(
        self,
        *,
        telephony_adapter: BaseTelephonyAdapter,
        conversation_engine: BaseConversationEngine,
        speech_processor: BaseSpeechProcessor,
        callback_client: NodeCallbackClient | None = None,
    ) -> None:
        self._telephony = telephony_adapter
        self._conversation = conversation_engine
        self._speech = speech_processor
        self._callback_client = callback_client
        self._lock = asyncio.Lock()
        self._key_locks: dict[str, asyncio.Lock] = {}
        self._sessions: dict[str, dict] = {}
        self._idempotency: dict[str, dict] = {}

    async def _get_key_lock(self, idempotency_key: str) -> asyncio.Lock:
        async with self._lock:
            key_lock = self._key_locks.get(idempotency_key)
            if key_lock is None:
                key_lock = asyncio.Lock()
                self._key_locks[idempotency_key] = key_lock
            return key_lock

    async def initialize_session(
        self,
        req: InitializeSimulatedSessionRequest,
        *,
        legacy_failure_state: bool = False,
    ) -> SimulatedExecutionSessionResponse:
        if req.language not in req.agentConfig.supportedLanguages:
            raise AiEngineError(
                f"Requested call language '{req.language}' is not supported by Agent '{req.agentConfig.agentId}'.",
                status_code=422,
                code="UNSUPPORTED_AGENT_LANGUAGE",
            )

        async with self._lock:
            if req.callSessionId in self._sessions:
                raise AiEngineError(
                    f"Simulated session '{req.callSessionId}' is already initialized.",
                    status_code=409,
                    code="DUPLICATE_SESSION_ID",
                )

        record: TelephonyCallRecord = await self._telephony.initiate_call(
            call_session_id=req.callSessionId,
            attempt_number=req.attemptNumber,
            language=req.language,
            simulation_failure=req.simulationFailureMode,
            legacy_failure_state=legacy_failure_state,
        )

        now = datetime.now(timezone.utc)
        session_state = {
            "request": req,
            "providerCallId": record.providerCallId,
            "turns": [],
            "createdAt": now,
        }
        async with self._lock:
            self._sessions[req.callSessionId] = session_state

        # Simulate standard ringing / pre-answer failure transitions if initiation didn't already fail.
        if record.lifecycleState == "initiated":
            if req.simulationFailureMode in ("busy", "no_answer", "rejected"):
                await self._telephony.simulate_ringing(record.providerCallId)
                await self._telephony.simulate_failure(
                    record.providerCallId,
                    failure_mode=req.simulationFailureMode,
                    legacy_failure_state=legacy_failure_state,
                )
            elif req.autoConnect:
                await self._telephony.simulate_ringing(record.providerCallId)
                await self._telephony.simulate_answer(record.providerCallId)
                if req.simulationFailureMode == "mid_call_disconnect":
                    await self._telephony.simulate_failure(
                        record.providerCallId,
                        failure_mode="mid_call_disconnect",
                        legacy_failure_state=legacy_failure_state,
                    )

            record = await self._telephony.get_call_record(record.providerCallId)

        if record.lifecycleState == "answered":
            opening = await self._conversation.generate_placeholder_turn(
                turn_index=1,
                event_type="opening_greeting",
                language=req.language,
                agent_config=req.agentConfig,
                approved_knowledge=req.approvedKnowledge,
                simulated_input_tag="session_connected",
            )
            async with self._lock:
                if req.callSessionId in self._sessions:
                    self._sessions[req.callSessionId]["turns"] = [opening]

        return await self._build_response(req.callSessionId)

        logger.info(
            "Initialized simulated call session",
            extra={
                "correlation_id": req.callSessionId,
                "details": {
                    "callSessionId": req.callSessionId,
                    "campaignId": req.campaignId,
                    "leadId": req.leadId,
                    "agentId": req.agentConfig.agentId,
                    "agentVersion": req.agentConfig.agentVersion,
                    "language": req.language,
                    "mode": "simulated",
                    "lifecycleState": record.lifecycleState,
                    "maskedMobile": req.complianceContext.maskedMobile,
                    "consentSource": req.complianceContext.consentSource,
                    "consentEvidenceRef": req.complianceContext.consentEvidenceRef,
                },
            },
        )

        return await self._build_response(req.callSessionId)

    async def process_conversation_event(
        self, call_session_id: str, event_req: SimulatedConversationEventRequest
    ) -> SimulatedExecutionSessionResponse:
        session = await self._get_session_raw(call_session_id)
        record = await self._telephony.get_call_record(session["providerCallId"])

        if record.lifecycleState != "answered":
            raise AiEngineError(
                f"Cannot process conversation event while call is in '{record.lifecycleState}' state.",
                status_code=409,
                code="CALL_NOT_CONNECTED",
            )

        req: InitializeSimulatedSessionRequest = session["request"]
        turn = await self._conversation.generate_placeholder_turn(
            turn_index=len(session["turns"]) + 1,
            event_type=event_req.eventType,
            language=req.language,
            agent_config=req.agentConfig,
            approved_knowledge=req.approvedKnowledge,
            simulated_input_tag=event_req.simulatedInputTag,
        )

        async with self._lock:
            self._sessions[call_session_id]["turns"].append(turn)

        logger.info(
            "Processed simulated placeholder conversation event",
            extra={
                "correlation_id": call_session_id,
                "details": {
                    "callSessionId": call_session_id,
                    "eventType": event_req.eventType,
                    "turnIndex": turn.turnIndex,
                    "language": req.language,
                },
            },
        )

        return await self._build_response(call_session_id)

    async def terminate_session(
        self,
        call_session_id: str,
        term_req: TerminateSimulatedSessionRequest,
        *,
        legacy_failure_state: bool = False,
    ) -> SimulatedExecutionSessionResponse:
        session = await self._get_session_raw(call_session_id)
        provider_call_id = session["providerCallId"]

        failure_mode: SimulatedFailureMode = term_req.failureMode
        if failure_mode != "none":
            await self._telephony.simulate_failure(
                provider_call_id,
                failure_mode=failure_mode,
                reason=term_req.reason,
                legacy_failure_state=legacy_failure_state,
            )
        else:
            await self._telephony.terminate_call(provider_call_id, reason=term_req.reason)

        logger.info(
            "Terminated simulated call session",
            extra={
                "correlation_id": call_session_id,
                "details": {
                    "callSessionId": call_session_id,
                    "failureMode": failure_mode,
                },
            },
        )

        return await self._build_response(call_session_id)

    async def execute_internal_call(
        self, req: InternalExecuteCallRequest
    ) -> InternalExecutionResultResponse:
        """
        Node.js -> FastAPI HMAC-authenticated execution entrypoint (Step 4 & Stage 1B/2A).
        Enforces per-key serialized idempotency, pinned configuration consistency, and safe
        callback retry reuse without creating duplicate dials inside the same process.
        """
        payload_hash = _compute_internal_payload_hash(req)
        key_lock = await self._get_key_lock(req.idempotencyKey)

        async with key_lock:
            async with self._lock:
                existing = self._idempotency.get(req.idempotencyKey)

            if existing is not None:
                if existing["payload_hash"] != payload_hash:
                    raise AiEngineError(
                        "Idempotency key already used with a different execution payload.",
                        status_code=409,
                        code="IDEMPOTENCY_CONFLICT",
                    )

                if existing["status"] == "completed" and existing.get("response") is not None:
                    cached: InternalExecutionResultResponse = existing["response"]
                    return cached.model_copy(
                        update={
                            "idempotentReplay": True,
                            "existingCallReused": True,
                            "correlationId": req.correlationId,
                        }
                    )

                if existing["status"] == "partial_post_dial" or (
                    existing["status"] == "in_progress"
                    and existing.get("provider_call_id") is not None
                ):
                    existing_session_id = existing["call_session_id"]
                    session_result = await self._build_response(existing_session_id)
                    if (
                        req.dispatchMode != "async_webhook"
                        and req.terminateAfterSimulatedGreeting
                        and session_result.lifecycleState == "answered"
                    ):
                        session_result = await self.terminate_session(
                            existing_session_id,
                            TerminateSimulatedSessionRequest(
                                reason="simulation_completed", failureMode="none"
                            ),
                            legacy_failure_state=False,
                        )
                    max_seq = (
                        session_result.telephonyEvents[-1].sequenceNumber
                        if session_result.telephonyEvents
                        else 1
                    )
                    callback_flag: bool | None = (
                        True
                        if (
                            req.dispatchMode == "async_webhook"
                            and req.callbackUrl
                            and self._callback_client is not None
                        )
                        else None
                    )
                    reused_response = InternalExecutionResultResponse(
                        idempotencyKey=req.idempotencyKey,
                        idempotentReplay=True,
                        existingCallReused=True,
                        callbackDelivered=callback_flag,
                        correlationId=req.correlationId,
                        dispatchMode=req.dispatchMode,
                        engineProcessInstanceId=self._telephony.engine_process_instance_id,
                        engineStartedAt=self._telephony.engine_started_at,
                        sequenceNumber=max_seq,
                        **session_result.model_dump(),
                    )
                    async with self._lock:
                        self._idempotency[req.idempotencyKey] = {
                            "status": "completed",
                            "payload_hash": payload_hash,
                            "call_session_id": existing_session_id,
                            "provider_call_id": session_result.providerCallId,
                            "callback_event": existing.get("callback_event"),
                            "callback_error": None,
                            "response": reused_response,
                        }
                    return reused_response

                if existing["status"] == "callback_failed":
                    # Preserve and reuse existing provider call/session; NEVER initiate a second call.
                    existing_event: NormalizedTelephonyEvent | None = existing.get(
                        "callback_event"
                    )
                    if req.callbackUrl and self._callback_client is not None and existing_event is not None:
                        retry_event = existing_event.model_copy(
                            update={"correlationId": req.correlationId}
                        )
                        try:
                            await self._callback_client.send_event(
                                retry_event, callback_url=req.callbackUrl
                            )
                        except Exception as exc:
                            async with self._lock:
                                existing["callback_error"] = getattr(exc, "code", type(exc).__name__)
                            raise

                    existing_session_id = existing["call_session_id"]
                    session_result = await self._build_response(existing_session_id)
                    max_seq = (
                        session_result.telephonyEvents[-1].sequenceNumber
                        if session_result.telephonyEvents
                        else 1
                    )
                    callback_flag: bool | None = (
                        True if (req.callbackUrl and self._callback_client is not None) else None
                    )
                    reused_response = InternalExecutionResultResponse(
                        idempotencyKey=req.idempotencyKey,
                        idempotentReplay=True,
                        existingCallReused=True,
                        callbackDelivered=callback_flag,
                        correlationId=req.correlationId,
                        dispatchMode=req.dispatchMode,
                        engineProcessInstanceId=self._telephony.engine_process_instance_id,
                        engineStartedAt=self._telephony.engine_started_at,
                        sequenceNumber=max_seq,
                        **session_result.model_dump(),
                    )
                    async with self._lock:
                        self._idempotency[req.idempotencyKey] = {
                            "status": "completed",
                            "payload_hash": payload_hash,
                            "call_session_id": existing_session_id,
                            "provider_call_id": session_result.providerCallId,
                            "callback_event": existing_event,
                            "callback_error": None,
                            "response": reused_response,
                        }
                    return reused_response

            async with self._lock:
                self._idempotency[req.idempotencyKey] = {
                    "status": "in_progress",
                    "payload_hash": payload_hash,
                    "call_session_id": req.callSessionId,
                    "provider_call_id": None,
                    "callback_event": None,
                    "callback_error": None,
                    "response": None,
                }

            dial_created = False
            created_callback_event: NormalizedTelephonyEvent | None = None
            try:
                sim_req = InitializeSimulatedSessionRequest(
                    callSessionId=req.callSessionId,
                    callQueueId=req.callQueueId,
                    campaignId=req.campaignId,
                    leadId=req.leadId,
                    attemptNumber=req.attemptNumber,
                    language=req.language,
                    agentConfig=req.agentConfig,
                    approvedKnowledge=req.approvedKnowledge,
                    complianceContext=req.complianceMetadata,
                    simulationFailureMode=req.simulationFailureMode,
                    autoConnect=req.autoConnect,
                )

                if req.dispatchMode == "async_webhook":
                    if req.language not in req.agentConfig.supportedLanguages:
                        raise AiEngineError(
                            f"Requested call language '{req.language}' is not supported by Agent '{req.agentConfig.agentId}'.",
                            status_code=422,
                            code="UNSUPPORTED_AGENT_LANGUAGE",
                        )

                    async with self._lock:
                        if req.callSessionId in self._sessions:
                            raise AiEngineError(
                                f"Simulated session '{req.callSessionId}' is already initialized.",
                                status_code=409,
                                code="DUPLICATE_SESSION_ID",
                            )

                    dial_result = await self._telephony.outbound_dial(
                        OutboundDialCommand(
                            callSessionId=req.callSessionId,
                            callQueueId=req.callQueueId,
                            campaignId=req.campaignId,
                            leadId=req.leadId,
                            attemptNumber=req.attemptNumber,
                            language=req.language,
                            maskedMobile=req.complianceMetadata.maskedMobile,
                            correlationId=req.correlationId,
                            idempotencyKey=req.idempotencyKey,
                            simulationFailureMode=req.simulationFailureMode,
                            autoConnect=req.autoConnect,
                            dispatchMode="async_webhook",
                            callbackUrl=req.callbackUrl,
                        )
                    )
                    async with self._lock:
                        self._sessions[req.callSessionId] = {
                            "request": sim_req,
                            "providerCallId": dial_result.providerCallId,
                            "turns": [],
                            "createdAt": dial_result.startedAt,
                        }
                    dial_created = True

                    if req.callbackUrl and self._callback_client is not None and dial_result.events:
                        latest_evt = dial_result.events[-1]
                        created_callback_event = self._event_to_normalized(
                            latest_evt, correlation_id=req.correlationId
                        )
                        try:
                            await self._callback_client.send_event(
                                created_callback_event, callback_url=req.callbackUrl
                            )
                        except Exception as cb_exc:
                            # Preserve created call/session and record callback_failed so retry reuses
                            # the exact existing providerCallId without placing a duplicate dial.
                            partial_session_result = await self._build_response(req.callSessionId)
                            async with self._lock:
                                self._idempotency[req.idempotencyKey] = {
                                    "status": "callback_failed",
                                    "payload_hash": payload_hash,
                                    "call_session_id": req.callSessionId,
                                    "provider_call_id": partial_session_result.providerCallId,
                                    "callback_event": created_callback_event,
                                    "callback_error": getattr(
                                        cb_exc, "code", type(cb_exc).__name__
                                    ),
                                    "response": None,
                                }
                            raise

                    session_result = await self._build_response(req.callSessionId)
                else:
                    session_result = await self.initialize_session(sim_req, legacy_failure_state=False)
                    dial_created = True
                    if (
                        req.terminateAfterSimulatedGreeting
                        and session_result.lifecycleState == "answered"
                    ):
                        session_result = await self.terminate_session(
                            req.callSessionId,
                            TerminateSimulatedSessionRequest(
                                reason="simulation_completed", failureMode="none"
                            ),
                            legacy_failure_state=False,
                        )

                max_seq = (
                    session_result.telephonyEvents[-1].sequenceNumber
                    if session_result.telephonyEvents
                    else 1
                )
                callback_flag = (
                    True
                    if (req.dispatchMode == "async_webhook" and req.callbackUrl and self._callback_client is not None)
                    else None
                )
                response = InternalExecutionResultResponse(
                    idempotencyKey=req.idempotencyKey,
                    idempotentReplay=False,
                    existingCallReused=False,
                    callbackDelivered=callback_flag,
                    correlationId=req.correlationId,
                    dispatchMode=req.dispatchMode,
                    engineProcessInstanceId=self._telephony.engine_process_instance_id,
                    engineStartedAt=self._telephony.engine_started_at,
                    sequenceNumber=max_seq,
                    **session_result.model_dump(),
                )

                async with self._lock:
                    self._idempotency[req.idempotencyKey] = {
                        "status": "completed",
                        "payload_hash": payload_hash,
                        "call_session_id": req.callSessionId,
                        "provider_call_id": session_result.providerCallId,
                        "callback_event": created_callback_event,
                        "callback_error": None,
                        "response": response,
                    }

                return response
            except Exception as exc:
                async with self._lock:
                    current = self._idempotency.get(req.idempotencyKey)
                    existing_sess = self._sessions.get(req.callSessionId)
                    has_created_dial = bool(dial_created or existing_sess is not None)
                    if current and current.get("status") == "in_progress":
                        if not has_created_dial:
                            self._idempotency.pop(req.idempotencyKey, None)
                        else:
                            self._idempotency[req.idempotencyKey] = {
                                **current,
                                "status": "partial_post_dial",
                                "provider_call_id": (
                                    existing_sess.get("providerCallId")
                                    if existing_sess is not None
                                    else current.get("provider_call_id")
                                ),
                                "callback_error": getattr(exc, "code", type(exc).__name__),
                                "response": None,
                            }
                raise

    async def terminate_internal_call(
        self, call_session_id: str, req: InternalTerminateCallRequest
    ) -> InternalExecutionResultResponse:
        session_result = await self.terminate_session(
            call_session_id,
            TerminateSimulatedSessionRequest(reason=req.reason, failureMode=req.failureMode),
            legacy_failure_state=False,
        )
        max_seq = (
            session_result.telephonyEvents[-1].sequenceNumber
            if session_result.telephonyEvents
            else 1
        )
        return InternalExecutionResultResponse(
            idempotencyKey=f"term:{call_session_id}:{req.correlationId}",
            idempotentReplay=False,
            correlationId=req.correlationId,
            dispatchMode="async_webhook",
            engineProcessInstanceId=self._telephony.engine_process_instance_id,
            engineStartedAt=self._telephony.engine_started_at,
            sequenceNumber=max_seq,
            **session_result.model_dump(),
        )

    async def fetch_call_status(self, provider_call_id: str) -> ProviderCallStatusResponse:
        return await self._telephony.fetch_call_status(provider_call_id)

    async def fetch_call_status_by_session(
        self, call_session_id: str
    ) -> ProviderCallStatusResponse:
        return await self._telephony.fetch_call_status_by_session(call_session_id)

    async def dispatch_status_callback(
        self,
        call_session_id: str,
        callback_req: DispatchStatusCallbackRequest,
    ) -> dict[str, object]:
        if callback_req.providerCallId:
            record = await self._telephony.get_call_record(callback_req.providerCallId)
            if record.callSessionId != call_session_id:
                raise AiEngineError(
                    "Path callSessionId does not match providerCallId session.",
                    status_code=400,
                    code="SESSION_ID_MISMATCH",
                )
        else:
            session = await self._get_session_raw(call_session_id)
            record = await self._telephony.get_call_record(session["providerCallId"])

        target_event = record.events[-1]
        if callback_req.sequenceNumber is not None:
            matched = [e for e in record.events if e.sequenceNumber == callback_req.sequenceNumber]
            if not matched:
                raise AiEngineError(
                    f"Sequence number {callback_req.sequenceNumber} not found for call '{record.providerCallId}'.",
                    status_code=404,
                    code="SIMULATED_EVENT_NOT_FOUND",
                )
            target_event = matched[-1]

        normalized = self._event_to_normalized(
            target_event,
            correlation_id=callback_req.correlationId,
            duration_seconds=record.durationSeconds,
            hangup_cause=record.hangupCause,
        )

        if self._callback_client is None:
            raise AiEngineError(
                "Node callback client is not initialized.",
                status_code=503,
                code="NODE_CALLBACK_UNAVAILABLE",
            )

        delivery = await self._callback_client.send_event(
            normalized,
            callback_url=callback_req.callbackUrl,
        )
        return {
            "accepted": True,
            "callSessionId": call_session_id,
            "providerCallId": record.providerCallId,
            "sequenceNumber": normalized.sequenceNumber,
            "telephonyState": normalized.telephonyState,
            "delivery": delivery,
        }

    def _event_to_normalized(
        self,
        evt: TelephonyEvent,
        *,
        correlation_id: str = "",
        duration_seconds: int | None = None,
        hangup_cause: str | None = None,
    ) -> NormalizedTelephonyEvent:
        state = evt.lifecycleState if evt.lifecycleState in CANONICAL_TELEPHONY_STATES else "cancelled"
        return NormalizedTelephonyEvent(
            providerName=evt.providerName,
            providerEventId=evt.eventId,
            providerCallId=evt.providerCallId,
            callSessionId=evt.callSessionId,
            correlationId=correlation_id,
            engineProcessInstanceId=self._telephony.engine_process_instance_id,
            engineStartedAt=self._telephony.engine_started_at,
            executionMode="simulated",
            isSimulated=True,
            liveCallingEnabled=False,
            recordingEnabled=False,
            eventType=evt.eventType,
            telephonyState=state,  # type: ignore[arg-type]
            sequenceNumber=evt.sequenceNumber,
            eventTimestamp=evt.timestamp,
            durationSeconds=duration_seconds,
            hangupCause=hangup_cause,
            failureCode=evt.failureCode,
            failureReason=evt.failureReason,
        )

    async def get_session(self, call_session_id: str) -> SimulatedExecutionSessionResponse:
        await self._get_session_raw(call_session_id)
        return await self._build_response(call_session_id)

    async def _get_session_raw(self, call_session_id: str) -> dict:
        async with self._lock:
            session = self._sessions.get(call_session_id)
        if not session:
            raise AiEngineError(
                f"Simulated execution session '{call_session_id}' not found.",
                status_code=404,
                code="SESSION_NOT_FOUND",
            )
        return session

    async def _build_response(self, call_session_id: str) -> SimulatedExecutionSessionResponse:
        session = await self._get_session_raw(call_session_id)
        req: InitializeSimulatedSessionRequest = session["request"]
        record = await self._telephony.get_call_record(session["providerCallId"])

        return SimulatedExecutionSessionResponse(
            callSessionId=req.callSessionId,
            callQueueId=req.callQueueId,
            campaignId=req.campaignId,
            leadId=req.leadId,
            agentId=req.agentConfig.agentId,
            agentVersion=req.agentConfig.agentVersion,
            language=req.language,
            providerCallId=record.providerCallId,
            lifecycleState=record.lifecycleState,
            maskedMobile=req.complianceContext.maskedMobile,
            approvedKnowledgeCount=len(req.approvedKnowledge),
            telephonyEvents=record.events,
            conversationTurns=list(session["turns"]),
            failureCode=record.failureCode,
            failureReason=record.failureReason,
            createdAt=session["createdAt"],
            endedAt=record.endedAt,
        )

