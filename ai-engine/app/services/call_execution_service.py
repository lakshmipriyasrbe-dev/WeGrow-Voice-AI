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
from app.schemas.telephony import SimulatedFailureMode, TelephonyCallRecord
from app.speech.base import BaseSpeechProcessor
from app.telephony.base import BaseTelephonyAdapter
from app.utils.exceptions import AiEngineError
from app.utils.logging import get_logger

logger = get_logger("wegrow.ai_engine.call_execution")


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
    ) -> None:
        self._telephony = telephony_adapter
        self._conversation = conversation_engine
        self._speech = speech_processor
        self._lock = asyncio.Lock()
        self._sessions: dict[str, dict] = {}
        self._idempotency: dict[str, dict] = {}

    async def initialize_session(
        self, req: InitializeSimulatedSessionRequest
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
        )

        # Simulate standard ringing / pre-answer failure transitions if initiation didn't already fail.
        if record.lifecycleState == "initiated":
            if req.simulationFailureMode in ("busy", "no_answer", "rejected"):
                await self._telephony.simulate_ringing(record.providerCallId)
                await self._telephony.simulate_failure(
                    record.providerCallId, failure_mode=req.simulationFailureMode
                )
            elif req.autoConnect:
                await self._telephony.simulate_ringing(record.providerCallId)
                await self._telephony.simulate_answer(record.providerCallId)
                if req.simulationFailureMode == "mid_call_disconnect":
                    await self._telephony.simulate_failure(
                        record.providerCallId, failure_mode="mid_call_disconnect"
                    )

            record = await self._telephony.get_call_record(record.providerCallId)

        now = datetime.now(timezone.utc)
        turns: list[PlaceholderConversationTurn] = []
        if record.lifecycleState == "answered":
            opening = await self._conversation.generate_placeholder_turn(
                turn_index=1,
                event_type="opening_greeting",
                language=req.language,
                agent_config=req.agentConfig,
                approved_knowledge=req.approvedKnowledge,
                simulated_input_tag="session_connected",
            )
            turns.append(opening)

        session_state = {
            "request": req,
            "providerCallId": record.providerCallId,
            "turns": turns,
            "createdAt": now,
        }

        async with self._lock:
            self._sessions[req.callSessionId] = session_state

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
        self, call_session_id: str, term_req: TerminateSimulatedSessionRequest
    ) -> SimulatedExecutionSessionResponse:
        session = await self._get_session_raw(call_session_id)
        provider_call_id = session["providerCallId"]

        failure_mode: SimulatedFailureMode = term_req.failureMode
        if failure_mode != "none":
            await self._telephony.simulate_failure(
                provider_call_id,
                failure_mode=failure_mode,
                reason=term_req.reason,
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
        Node.js -> FastAPI HMAC-authenticated execution entrypoint (Step 4).
        Enforces strict idempotency, pinned configuration consistency, and simulation-only execution.
        """
        payload_hash = _compute_internal_payload_hash(req)

        async with self._lock:
            existing = self._idempotency.get(req.idempotencyKey)
            if existing is not None:
                if existing["status"] == "in_progress":
                    raise AiEngineError(
                        "An internal execution request with this idempotencyKey is already in progress.",
                        status_code=409,
                        code="IDEMPOTENCY_IN_PROGRESS",
                    )
                if existing["payload_hash"] != payload_hash:
                    raise AiEngineError(
                        "Idempotency key already used with a different execution payload.",
                        status_code=409,
                        code="IDEMPOTENCY_CONFLICT",
                    )
                cached: InternalExecutionResultResponse = existing["response"]
                return cached.model_copy(
                    update={"idempotentReplay": True, "correlationId": req.correlationId}
                )

            self._idempotency[req.idempotencyKey] = {
                "status": "in_progress",
                "payload_hash": payload_hash,
                "response": None,
            }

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

            session_result = await self.initialize_session(sim_req)
            if (
                req.terminateAfterSimulatedGreeting
                and session_result.lifecycleState == "answered"
            ):
                session_result = await self.terminate_session(
                    req.callSessionId,
                    TerminateSimulatedSessionRequest(
                        reason="simulation_completed", failureMode="none"
                    ),
                )

            response = InternalExecutionResultResponse(
                idempotencyKey=req.idempotencyKey,
                idempotentReplay=False,
                correlationId=req.correlationId,
                **session_result.model_dump(),
            )

            async with self._lock:
                self._idempotency[req.idempotencyKey] = {
                    "status": "completed",
                    "payload_hash": payload_hash,
                    "response": response,
                }

            return response
        except Exception:
            async with self._lock:
                current = self._idempotency.get(req.idempotencyKey)
                if current and current.get("status") == "in_progress":
                    self._idempotency.pop(req.idempotencyKey, None)
            raise

    async def terminate_internal_call(
        self, call_session_id: str, req: InternalTerminateCallRequest
    ) -> InternalExecutionResultResponse:
        session_result = await self.terminate_session(
            call_session_id,
            TerminateSimulatedSessionRequest(reason=req.reason, failureMode=req.failureMode),
        )
        return InternalExecutionResultResponse(
            idempotencyKey=f"term:{call_session_id}:{req.correlationId}",
            idempotentReplay=False,
            correlationId=req.correlationId,
            **session_result.model_dump(),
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

