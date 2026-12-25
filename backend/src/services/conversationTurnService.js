const crypto = require('crypto');
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const AiAgent = require('../models/AiAgent');
const AiAgentVersion = require('../models/AiAgentVersion');
const KnowledgeBase = require('../models/KnowledgeBase');
const CallSession = require('../models/CallSession');
const ConversationTurn = require('../models/ConversationTurn');
const { ROLES, PERMISSIONS } = require('../config/permissions');
const { computePayloadHash, computeAgentSnapshotHash } = require('../utils/operationFencing');
const { isValidNormalizedIndianMobile } = require('../utils/phone');
const {
  redactPiiFromText,
  sanitizeCallingLogDetails,
} = require('../utils/callingPrivacy');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
  CallingError,
} = require('../utils/callingCompliance');
const {
  assertCanDispatchCalls,
  propagateLeadOptOutInTx,
  flushPendingProviderTerminations,
} = require('./callingComplianceService');
const {
  aiEngineBridgeService,
  buildInternalTurnPayload,
} = require('./aiEngineBridgeService');
const { recordAuditLog, recordIdempotentAuditLog } = require('./auditService');
const {
  TransactionsUnsupportedError,
  ensureTransactionSupportOrThrow,
  runInMongoTransaction,
} = require('../utils/mongoTransaction');
const {
  processConversationTurnSchema,
  listConversationTurnsQuerySchema,
} = require('../validators/callingValidator');

const MAX_TURNS_PER_SESSION = 20;
const MAX_HISTORY_TURNS = 10;
const TURN_LEASE_DURATION_MS = 30000;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 10000;

function validateObjectIdOrThrow(id, label = 'identifier') {
  if (!mongoose.isValidObjectId(id)) {
    throw new CallingError(`Invalid ${label}.`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }
}

function parseOrThrow(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    throw new CallingError(firstIssue?.message || 'Validation failed.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: sanitizeCallingLogDetails(result.error.issues),
    });
  }
  return result.data;
}

async function recordSanitizedTurnAudit({
  req = null,
  actor = null,
  action,
  resourceType = 'call_session',
  resourceId = null,
  status = 'success',
  details = {},
  auditIdempotencyKey = '',
  session = null,
}) {
  const sanitizedDetails = sanitizeCallingLogDetails(details);
  if (auditIdempotencyKey) {
    return recordIdempotentAuditLog({
      req,
      actor,
      action,
      resourceType,
      resourceId,
      status,
      details: sanitizedDetails,
      auditIdempotencyKey,
      session,
    });
  }

  return recordAuditLog({
    req,
    actor,
    action,
    resourceType,
    resourceId,
    status,
    details: sanitizedDetails,
    session,
  });
}

function buildHandoverRejectionError(callSession) {
  const handoverDetails = {
    requiresHumanHandover: true,
    handoverReason: callSession.handoverReason || '',
    handoverFlaggedAt: callSession.handoverFlaggedAt || null,
  };
  return new CallingError(
    'Conversation session requires human counsellor handover and cannot generate further AI turns.',
    {
      statusCode: 409,
      code: 'SESSION_HANDOVER_REQUIRED',
      details: handoverDetails,
      extra: handoverDetails,
    }
  );
}

const AI_ELIGIBLE_TELEPHONY_STATES = ['not_applicable', 'answered', 'in_progress'];

function assertSessionTurnStateEligible(callSession) {
  if (
    callSession.optOutDetected === true ||
    callSession.conversationStage === 'opted_out' ||
    callSession.telephonyState === 'opted_out'
  ) {
    throw new CallingError('Conversation session is already opted out and closed.', {
      statusCode: 409,
      code: 'SESSION_OPTED_OUT',
    });
  }

  if (
    callSession.requiresHumanHandover === true ||
    callSession.conversationStage === 'handover' ||
    callSession.telephonyState === 'handover'
  ) {
    throw buildHandoverRejectionError(callSession);
  }

  if (
    callSession.status !== 'prepared' ||
    (callSession.telephonyState &&
      callSession.telephonyState !== 'not_applicable' &&
      !['answered', 'in_progress'].includes(callSession.telephonyState))
  ) {
    throw new CallingError(
      `CallSession in status "${callSession.status}" (telephonyState "${callSession.telephonyState || 'not_applicable'}") is not eligible for conversation turns.`,
      {
        statusCode: 409,
        code: 'SESSION_NOT_ELIGIBLE',
      }
    );
  }
}

function assertSessionActiveEligibility({
  callSession,
  lead,
  campaign,
  agent,
  agentVersionDoc,
}) {
  assertSessionTurnStateEligible(callSession);

  if (
    lead.doNotCall === true ||
    lead.status === 'opted_out' ||
    lead.consentStatus === 'opted_out'
  ) {
    throw new CallingError('Lead is Do-Not-Call / opted out and cannot receive turns.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
    });
  }

  if (lead.consentStatus !== 'granted') {
    throw new CallingError('Lead calling consent is not granted.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.CONSENT_NOT_GRANTED,
    });
  }

  if (!isValidNormalizedIndianMobile(lead.normalizedMobile)) {
    throw new CallingError('Lead mobile number is invalid.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.LEAD_INVALID_MOBILE,
    });
  }

  if (campaign.status !== 'active') {
    throw new CallingError(
      `Campaign in status "${campaign.status}" cannot run conversation turns.`,
      {
        statusCode: 422,
        code: CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE,
      }
    );
  }

  if (agent.status !== 'active' || agent.syncStatus !== 'synced') {
    throw new CallingError('Pinned AiAgent must remain active and synced.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.AGENT_NOT_OPERATIONAL,
    });
  }

  if (
    agentVersionDoc.commitState !== 'committed' ||
    agentVersionDoc.version !== callSession.agentVersion ||
    agentVersionDoc.snapshotHash !== callSession.agentSnapshotHash
  ) {
    throw new CallingError('Pinned AiAgentVersion snapshot integrity check failed.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.AGENT_SNAPSHOT_MISMATCH,
    });
  }

  const computedLiveHash = computeAgentSnapshotHash({
    agentId: agent._id,
    version: callSession.agentVersion,
    status: agent.status,
    name: agent.name,
    identity: agent.identity,
    roleTitle: agent.roleTitle,
    personalityStyle: agent.personalityStyle,
    welcomeGreeting: agent.welcomeGreeting,
    primaryLanguage: agent.primaryLanguage,
    supportedLanguages: agent.supportedLanguages,
    languageSwitchingMode: agent.languageSwitchingMode,
    instructions: agent.instructions,
    escalationRules: agent.escalationRules,
    complianceGuardrails: agent.complianceGuardrails,
    linkedKnowledgeVersions: agent.linkedKnowledgeVersions,
  });
  if (computedLiveHash !== callSession.agentSnapshotHash) {
    throw new CallingError('Pinned AiAgentVersion live snapshot hash mismatch.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.AGENT_SNAPSHOT_INVALID,
    });
  }
}

async function loadAndValidateTurnSessionContext({ callSessionId, checkActiveEligibility = true }) {
  validateObjectIdOrThrow(callSessionId, 'callSessionId');

  const callSession = await CallSession.findById(callSessionId);
  if (!callSession) {
    throw new CallingError('CallSession not found.', {
      statusCode: 404,
      code: 'CALL_SESSION_NOT_FOUND',
    });
  }

  if (
    callSession.isSimulated !== true ||
    callSession.liveCallingEnabled !== false ||
    callSession.recordingEnabled !== false
  ) {
    throw new CallingError('CallSession violates simulation-only safety invariants.', {
      statusCode: 422,
      code: 'SAFETY_LOCK_VIOLATION',
    });
  }

  const [lead, campaign, agent, agentVersionDoc] = await Promise.all([
    Lead.findById(callSession.leadId),
    Campaign.findById(callSession.campaignId),
    AiAgent.findById(callSession.agentId),
    AiAgentVersion.findById(callSession.agentVersionId),
  ]);

  if (!lead) {
    throw new CallingError('Target Lead not found.', {
      statusCode: 404,
      code: CALLING_COMPLIANCE_ERRORS.LEAD_NOT_FOUND,
    });
  }
  if (!campaign) {
    throw new CallingError('Target Campaign not found.', {
      statusCode: 404,
      code: CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_FOUND,
    });
  }
  if (!agent) {
    throw new CallingError('Pinned AiAgent not found.', {
      statusCode: 404,
      code: CALLING_COMPLIANCE_ERRORS.AGENT_NOT_FOUND,
    });
  }
  if (!agentVersionDoc) {
    throw new CallingError('Pinned AiAgentVersion not found.', {
      statusCode: 404,
      code: CALLING_COMPLIANCE_ERRORS.AGENT_VERSION_MISSING,
    });
  }

  if (checkActiveEligibility) {
    assertSessionActiveEligibility({
      callSession,
      lead,
      campaign,
      agent,
      agentVersionDoc,
    });
  }

  const pinnedVersions = Array.isArray(callSession.linkedKnowledgeVersions)
    ? callSession.linkedKnowledgeVersions
    : [];
  if (pinnedVersions.length === 0) {
    throw new CallingError('CallSession has no pinned approved KnowledgeBase versions.', {
      statusCode: 422,
      code: CALLING_COMPLIANCE_ERRORS.KNOWLEDGE_NOT_APPROVED,
    });
  }

  const kbIds = pinnedVersions.map((entry) => entry.knowledgeBaseId);
  const rawKbDocs = await KnowledgeBase.find({ _id: { $in: kbIds } });
  const kbMap = new Map(rawKbDocs.map((doc) => [String(doc._id), doc]));
  const approvedKnowledgeDocs = [];

  for (const pinned of pinnedVersions) {
    const doc = kbMap.get(String(pinned.knowledgeBaseId));
    if (!doc || doc.status !== 'approved' || doc.version !== pinned.version) {
      throw new CallingError(
        `Pinned KnowledgeBase entry "${pinned.knowledgeBaseId}" v${pinned.version} is missing or no longer approved.`,
        {
          statusCode: 422,
          code: CALLING_COMPLIANCE_ERRORS.KNOWLEDGE_NOT_APPROVED,
        }
      );
    }
    approvedKnowledgeDocs.push(doc);
  }

  return {
    callSession,
    lead,
    campaign,
    agent,
    agentVersionDoc,
    approvedKnowledgeDocs,
  };
}

function buildSanitizedProviderMetadata(turnResult) {
  const usage = turnResult.tokenUsage || {};
  const meta = turnResult.providerMeta || {};
  return {
    provider: meta.provider === 'openai' ? 'openai' : 'mock',
    model: String(meta.model || '').slice(0, 120),
    latencyMs: typeof meta.latencyMs === 'number' ? meta.latencyMs : null,
    usageAvailable: usage.usageAvailable !== false,
    tokenUsage: {
      inputTokens: typeof usage.inputTokens === 'number' ? usage.inputTokens : null,
      cachedInputTokens: typeof usage.cachedInputTokens === 'number' ? usage.cachedInputTokens : null,
      outputTokens: typeof usage.outputTokens === 'number' ? usage.outputTokens : null,
      totalTokens: typeof usage.totalTokens === 'number' ? usage.totalTokens : null,
    },
    estimatedCostUsd: typeof meta.estimatedCostUsd === 'number' ? meta.estimatedCostUsd : null,
    estimatedCostInr: typeof meta.estimatedCostInr === 'number' ? meta.estimatedCostInr : null,
  };
}

async function processSimulatedTurn({
  actor,
  callSessionId,
  payload,
  req = null,
  bridgeClient = aiEngineBridgeService,
  now = new Date(),
  leaseDurationMs = TURN_LEASE_DURATION_MS,
  leaseRenewIntervalMs = DEFAULT_LEASE_RENEW_INTERVAL_MS,
  enableLeaseHeartbeat = true,
  _testHooks = null,
}) {
  await assertCanDispatchCalls(actor, { req, action: 'CONVERSATION_TURN_PROCESS' });
  const input = parseOrThrow(processConversationTurnSchema, payload);

  // Fail closed immediately if MongoDB does not support transactions.
  // Executed before loading session state, acquiring leases, persisting turns, or calling Python.
  await ensureTransactionSupportOrThrow();

  const startWallMs = Date.now();
  const baseNow = typeof now === 'function' ? now() : now instanceof Date ? now : new Date();
  const getCurrentTime = () => {
    if (typeof now === 'function') {
      return now();
    }
    const elapsed = Math.max(0, Date.now() - startWallMs);
    return new Date(baseNow.getTime() + elapsed);
  };

  const effectiveLeaseDurationMs =
    Number.isFinite(leaseDurationMs) && leaseDurationMs >= 20
      ? Number(leaseDurationMs)
      : TURN_LEASE_DURATION_MS;
  const effectiveRenewIntervalMs =
    Number.isFinite(leaseRenewIntervalMs) && leaseRenewIntervalMs >= 10
      ? Math.min(Number(leaseRenewIntervalMs), Math.max(10, Math.floor(effectiveLeaseDurationMs / 2)))
      : Math.max(10, Math.floor(effectiveLeaseDurationMs / 3));

  // Load context first with checkActiveEligibility=false so completed idempotent replays and
  // partial post-assistant recoveries (even for handover/opt-out turns) inspect existing turns safely.
  const ctx = await loadAndValidateTurnSessionContext({
    callSessionId,
    checkActiveEligibility: false,
  });
  const {
    callSession,
    lead,
    campaign,
    agent,
    agentVersionDoc,
    approvedKnowledgeDocs,
  } = ctx;

  const supportedLangs = agentVersionDoc.configSnapshot?.supportedLanguages || agent.supportedLanguages || [];
  const defaultLang =
    supportedLangs.includes(campaign.language)
      ? campaign.language
      : agentVersionDoc.configSnapshot?.primaryLanguage || agent.primaryLanguage;
  const effectiveLanguage = input.language || defaultLang;

  if (!supportedLangs.includes(effectiveLanguage)) {
    throw new CallingError(
      `Language "${effectiveLanguage}" is not supported by pinned Agent v${agentVersionDoc.version}.`,
      {
        statusCode: 422,
        code: CALLING_COMPLIANCE_ERRORS.AGENT_LANGUAGE_UNSUPPORTED,
      }
    );
  }

  const sanitizedStudentMessage = redactPiiFromText(input.studentMessage).trim();
  const requestPayloadHash = computePayloadHash({
    callSessionId: String(callSession._id),
    turnId: input.turnId,
    studentMessage: sanitizedStudentMessage,
    language: effectiveLanguage,
  });

  // 1. Check existing idempotency before acquiring turn lease
  const [existingStudentTurn, existingAssistantTurn] = await Promise.all([
    ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: input.turnId,
      role: 'student',
    }),
    ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: input.turnId,
      role: 'assistant',
    }),
  ]);

  if (existingStudentTurn) {
    if (existingStudentTurn.requestPayloadHash !== requestPayloadHash) {
      throw new CallingError('turnId reused with a conflicting request payload.', {
        statusCode: 409,
        code: 'TURN_IDEMPOTENCY_CONFLICT',
      });
    }
    if (existingAssistantTurn && existingAssistantTurn.processingStatus === 'completed') {
      return {
        idempotentReplay: true,
        recoveredPartialFailure: false,
        correlationId: existingAssistantTurn.correlationId || existingStudentTurn.correlationId,
        callSession: callSession.toJSON(),
        studentTurn: existingStudentTurn.toJSON(),
        assistantTurn: existingAssistantTurn.toJSON(),
      };
    }
  }

  const isRecoveringExistingAssistant = Boolean(
    existingStudentTurn &&
      existingAssistantTurn &&
      existingAssistantTurn.processingStatus !== 'completed'
  );

  // Enforce active eligibility & handover gate before acquiring lock when not recovering an already-persisted assistantTurn
  if (!isRecoveringExistingAssistant) {
    assertSessionActiveEligibility({
      callSession,
      lead,
      campaign,
      agent,
      agentVersionDoc,
    });
  }

  // 2. Acquire fenced per-session turn serialization lease cleanly on standalone MongoDB
  const lockNow = getCurrentTime();
  const leaseToken = `lease_${crypto.randomUUID()}`;
  const leaseExpiresAt = new Date(lockNow.getTime() + effectiveLeaseDurationMs);
  const lockFilter = {
    _id: callSession._id,
    $or: [
      { pendingTurnLeaseToken: '' },
      { pendingTurnLeaseToken: null },
      { pendingTurnLeaseExpiresAt: { $lte: lockNow } },
    ],
  };

  if (!isRecoveringExistingAssistant) {
    lockFilter.status = 'prepared';
    lockFilter.telephonyState = { $in: AI_ELIGIBLE_TELEPHONY_STATES };
    lockFilter.optOutDetected = false;
    lockFilter.conversationStage = { $ne: 'opted_out' };
    lockFilter.requiresHumanHandover = { $ne: true };
  }

  const lockedSession = await CallSession.findOneAndUpdate(
    lockFilter,
    {
      $set: {
        pendingTurnId: input.turnId,
        pendingTurnLeaseToken: leaseToken,
        pendingTurnLeaseExpiresAt: leaseExpiresAt,
        heartbeatAt: lockNow,
      },
      $inc: {
        pendingTurnFenceToken: 1,
      },
    },
    { new: true }
  );

  if (!lockedSession) {
    // Distinguish whether another turn is actively in flight vs session transitioned (opt-out/handover/ineligible)
    const latestSession = await CallSession.findById(callSession._id).lean();
    if (latestSession && !isRecoveringExistingAssistant) {
      assertSessionTurnStateEligible(latestSession);
    }
    throw new CallingError('Another conversation turn is currently in progress for this CallSession.', {
      statusCode: 409,
      code: 'CONCURRENT_TURN_IN_PROGRESS',
    });
  }

  const leaseFence = lockedSession.pendingTurnFenceToken;
  const correlationId =
    existingAssistantTurn?.correlationId ||
    existingStudentTurn?.correlationId ||
    `corr_${crypto.randomUUID()}`;

  let heartbeatTimer = null;
  let leaseLost = false;
  let leaseReleased = false;

  function buildStaleLeaseError(stageLabel) {
    return new CallingError(
      `Turn execution lease expired or superseded during ${stageLabel}.`,
      {
        statusCode: 409,
        code: 'STALE_TURN_LEASE',
        details: {
          callSessionId: String(callSession._id),
          turnId: input.turnId,
          leaseFence,
          stageLabel,
        },
        extra: {
          leaseFence,
          stageLabel,
        },
      }
    );
  }

  function stopHeartbeatTimer() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  async function renewOwnedLease(stageLabel = 'heartbeat_renewal') {
    if (leaseLost) {
      throw buildStaleLeaseError(stageLabel);
    }

    const renewNow = getCurrentTime();
    const renewed = await CallSession.findOneAndUpdate(
      {
        _id: callSession._id,
        pendingTurnId: input.turnId,
        pendingTurnLeaseToken: leaseToken,
        pendingTurnFenceToken: leaseFence,
        pendingTurnLeaseExpiresAt: { $gt: renewNow },
      },
      {
        $set: {
          pendingTurnLeaseExpiresAt: new Date(renewNow.getTime() + effectiveLeaseDurationMs),
          heartbeatAt: renewNow,
        },
      },
      { new: true }
    );

    if (!renewed) {
      leaseLost = true;
      stopHeartbeatTimer();
      throw buildStaleLeaseError(stageLabel);
    }
    return renewed;
  }

  if (enableLeaseHeartbeat) {
    heartbeatTimer = setInterval(async () => {
      try {
        await renewOwnedLease('heartbeat_renewal');
      } catch {
        // Lease expiry or takeover stops renewal cleanly; explicit assertions reject further writes.
      }
    }, effectiveRenewIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  }

  async function assertOwnsTurnLease(stageLabel = 'turn_processing') {
    if (leaseLost) {
      throw buildStaleLeaseError(stageLabel);
    }

    const checkNow = getCurrentTime();
    const owned = await CallSession.findOneAndUpdate(
      {
        _id: callSession._id,
        pendingTurnId: input.turnId,
        pendingTurnLeaseToken: leaseToken,
        pendingTurnFenceToken: leaseFence,
        pendingTurnLeaseExpiresAt: { $gt: checkNow },
      },
      {
        $set: {
          heartbeatAt: checkNow,
        },
      },
      { new: true }
    )
      .select('_id pendingTurnLeaseExpiresAt pendingTurnFenceToken')
      .lean();

    if (!owned) {
      leaseLost = true;
      stopHeartbeatTimer();
      throw buildStaleLeaseError(stageLabel);
    }
    return owned;
  }

  async function releaseOwnedLease() {
    if (leaseLost) {
      return null;
    }
    const releaseNow = getCurrentTime();
    return CallSession.findOneAndUpdate(
      {
        _id: callSession._id,
        pendingTurnId: input.turnId,
        pendingTurnLeaseToken: leaseToken,
        pendingTurnFenceToken: leaseFence,
        pendingTurnLeaseExpiresAt: { $gt: releaseNow },
      },
      {
        $set: {
          pendingTurnId: '',
          pendingTurnLeaseToken: '',
          pendingTurnLeaseExpiresAt: null,
        },
      },
      { new: true }
    );
  }

  async function acquireFencedSessionWriteInTx(stageLabel, session, txNow) {
    if (!session) {
      throw new TransactionsUnsupportedError();
    }
    if (leaseLost) {
      throw buildStaleLeaseError(stageLabel);
    }
    const owned = await CallSession.findOneAndUpdate(
      {
        _id: callSession._id,
        pendingTurnId: input.turnId,
        pendingTurnLeaseToken: leaseToken,
        pendingTurnFenceToken: leaseFence,
        pendingTurnLeaseExpiresAt: { $gt: txNow },
      },
      {
        $set: {
          heartbeatAt: txNow,
        },
      },
      {
        new: true,
        session,
      }
    );
    if (!owned) {
      leaseLost = true;
      stopHeartbeatTimer();
      throw buildStaleLeaseError(stageLabel);
    }
    return owned;
  }

  async function handleTxWriteConflict() {
    leaseLost = true;
    stopHeartbeatTimer();
    return buildStaleLeaseError('tx_write_conflict');
  }

  if (_testHooks && typeof _testHooks.onAfterLeaseAcquired === 'function') {
    try {
      await _testHooks.onAfterLeaseAcquired({
        callSessionId: String(callSession._id),
        turnId: input.turnId,
        leaseToken,
        leaseFence,
        renewLease: () => renewOwnedLease('delayed_heartbeat'),
      });
    } catch (hookErr) {
      stopHeartbeatTimer();
      await CallSession.updateOne(
        {
          _id: callSession._id,
          pendingTurnId: input.turnId,
          pendingTurnLeaseToken: leaseToken,
          pendingTurnFenceToken: leaseFence,
        },
        {
          $set: {
            pendingTurnId: '',
            pendingTurnLeaseToken: '',
            pendingTurnLeaseExpiresAt: null,
          },
        }
      );
      throw hookErr;
    }
  }

  try {
    // Re-check inside lease in case another worker finished this exact turnId right before lease transfer
    const [lockedStudentTurn, lockedAssistantTurn] = await Promise.all([
      ConversationTurn.findOne({
        callSessionId: callSession._id,
        turnId: input.turnId,
        role: 'student',
      }),
      ConversationTurn.findOne({
        callSessionId: callSession._id,
        turnId: input.turnId,
        role: 'assistant',
      }),
    ]);

    if (lockedStudentTurn) {
      if (lockedStudentTurn.requestPayloadHash !== requestPayloadHash) {
        throw new CallingError('turnId reused with a conflicting request payload.', {
          statusCode: 409,
          code: 'TURN_IDEMPOTENCY_CONFLICT',
        });
      }
      if (lockedAssistantTurn && lockedAssistantTurn.processingStatus === 'completed') {
        const releasedSession = await releaseOwnedLease();
    if (releasedSession) {
      leaseReleased = true;
    }
    const cleanSession = releasedSession || lockedSession;
        return {
          idempotentReplay: true,
          recoveredPartialFailure: false,
          correlationId: lockedAssistantTurn.correlationId || lockedStudentTurn.correlationId,
          callSession: cleanSession.toJSON(),
          studentTurn: lockedStudentTurn.toJSON(),
          assistantTurn: lockedAssistantTurn.toJSON(),
        };
      }
    }

    const wasRecoveredPartialFailure = Boolean(
      lockedStudentTurn &&
        lockedAssistantTurn &&
        lockedAssistantTurn.processingStatus !== 'completed'
    );

    if (!wasRecoveredPartialFailure) {
      assertSessionActiveEligibility({
        callSession: lockedSession,
        lead,
        campaign,
        agent,
        agentVersionDoc,
      });
    }

    // Transaction 1: Stage student turn inside fenced MongoDB transaction (before external Python call)
    let studentTurn = lockedStudentTurn;
    if (!studentTurn) {
      try {
        studentTurn = await runInMongoTransaction(
          async (session) => {
            const txNow = getCurrentTime();
            const ownedSession = await acquireFencedSessionWriteInTx(
              'tx_student_turn_create',
              session,
              txNow
            );

            assertSessionActiveEligibility({
              callSession: ownedSession,
              lead,
              campaign,
              agent,
              agentVersionDoc,
            });

            const completedExchanges = await ConversationTurn.countDocuments({
              callSessionId: callSession._id,
              role: 'assistant',
            }).session(session);
            if (completedExchanges >= MAX_TURNS_PER_SESSION) {
              throw new CallingError(
                `Maximum ${MAX_TURNS_PER_SESSION} turns per simulated session exceeded.`,
                {
                  statusCode: 429,
                  code: 'MAX_SESSION_TURNS_EXCEEDED',
                }
              );
            }

            const lastTurnDoc = await ConversationTurn.findOne({ callSessionId: callSession._id })
              .sort({ turnSequence: -1 })
              .select('turnSequence')
              .session(session)
              .lean();
            const nextSequence = (lastTurnDoc?.turnSequence || 0) + 1;

            const studentDoc = {
              callSessionId: callSession._id,
              campaignId: campaign._id,
              leadId: lead._id,
              agentId: agent._id,
              agentVersion: agentVersionDoc.version,
              turnId: input.turnId,
              turnSequence: nextSequence,
              role: 'student',
              content: sanitizedStudentMessage,
              conversationStage: ownedSession.conversationStage || 'greeting',
              language: effectiveLanguage,
              citedKnowledgeIds: [],
              usedFallback: false,
              requiresHumanHandover: false,
              optOutDetected: false,
              ambiguousRefusal: false,
              providerMetadata: { provider: 'node_input', model: '' },
              requestPayloadHash,
              correlationId,
              processingStatus: 'completed',
              leadOptOutApplied: true,
              queueCancelled: true,
              sessionStateUpdated: true,
              auditRecorded: true,
              completedAt: txNow,
              isSimulated: true,
              createdBy: actor._id,
            };

            const created = await ConversationTurn.create([studentDoc], { session });
            return created[0];
          },
          {
            onWriteConflict: handleTxWriteConflict,
          }
        );
      } catch (err) {
        if (err && err.code === 11000) {
          await assertOwnsTurnLease('student_turn_duplicate_check');
        }
        throw err;
      }
    }

    const completedPriorCount = await ConversationTurn.countDocuments({
      callSessionId: callSession._id,
      role: 'assistant',
      turnSequence: { $lt: studentTurn.turnSequence },
    });
    const turnIndex = completedPriorCount + 1;

    // External Python AI execution happens OUTSIDE any DB transaction; Transaction 2A commits assistant turn safely.
    let assistantTurn = lockedAssistantTurn;
    if (!assistantTurn) {
      await assertOwnsTurnLease('before_ai_engine_call');

      const priorDocs = await ConversationTurn.find({
        callSessionId: callSession._id,
        turnSequence: { $lt: studentTurn.turnSequence },
      })
        .sort({ turnSequence: -1 })
        .limit(MAX_HISTORY_TURNS)
        .lean();
      const recentHistory = priorDocs.reverse();

      const bridgePayload = buildInternalTurnPayload({
        correlationId,
        callSession: lockedSession,
        turnId: input.turnId,
        turnIndex,
        studentMessage: sanitizedStudentMessage,
        language: effectiveLanguage,
        conversationStage: lockedSession.conversationStage || 'greeting',
        agent,
        agentVersionDoc,
        knowledgeDocs: approvedKnowledgeDocs,
        recentHistory,
        qualificationHint: lead.qualification || null,
      });

      const bridgeResponse = await bridgeClient.processConversationTurn(
        String(callSession._id),
        bridgePayload,
        { correlationId }
      );
      const turnResult = bridgeResponse.data;

      if (turnResult.turnId !== input.turnId) {
        throw new CallingError('Python AI Engine returned mismatched turnId.', {
          statusCode: 502,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
        });
      }

      if (_testHooks && typeof _testHooks.onAfterPythonCall === 'function') {
        await _testHooks.onAfterPythonCall({
          callSessionId: String(callSession._id),
          turnId: input.turnId,
          leaseToken,
          leaseFence,
          renewLease: () => renewOwnedLease('delayed_heartbeat'),
        });
      }

      if (leaseLost) {
        throw buildStaleLeaseError('before_assistant_turn_tx');
      }

      const allowedKbIdSet = new Set(approvedKnowledgeDocs.map((doc) => String(doc._id)));
      const verifiedCitedIds = (turnResult.citedKnowledgeIds || []).filter((id) =>
        allowedKbIdSet.has(String(id))
      );

      const sanitizedSummary = turnResult.outcomeSummary
        ? {
            interestLevel: turnResult.outcomeSummary.interestLevel || 'unknown',
            interestedCourseIds: [],
            studentQualification: turnResult.outcomeSummary.studentQualification || null,
            preferredBatchOrMode: turnResult.outcomeSummary.preferredBatchOrMode || null,
            callbackRequested: Boolean(turnResult.outcomeSummary.callbackRequested),
            optOutDetected: Boolean(turnResult.optOutDetected),
            ambiguousRefusal: Boolean(turnResult.ambiguousRefusal),
            requiresHumanHandover: Boolean(turnResult.requiresHumanHandover),
            summaryNotes: redactPiiFromText(turnResult.outcomeSummary.summaryNotes || '').slice(0, 600),
          }
        : null;

      try {
        assistantTurn = await runInMongoTransaction(
          async (session) => {
            const txNow = getCurrentTime();
            await acquireFencedSessionWriteInTx('tx_assistant_turn_create', session, txNow);

            if (_testHooks && typeof _testHooks.onBeforeAssistantCommit === 'function') {
              await _testHooks.onBeforeAssistantCommit({
                session,
                leaseToken,
                leaseFence,
                txNow,
              });
            }

            const assistantDoc = {
              callSessionId: callSession._id,
              campaignId: campaign._id,
              leadId: lead._id,
              agentId: agent._id,
              agentVersion: agentVersionDoc.version,
              turnId: input.turnId,
              turnSequence: studentTurn.turnSequence + 1,
              role: 'assistant',
              content: redactPiiFromText(turnResult.assistantMessage).trim(),
              conversationStage: turnResult.conversationStage,
              language: turnResult.detectedLanguage,
              citedKnowledgeIds: verifiedCitedIds,
              usedFallback: Boolean(turnResult.providerMeta?.usedFallback),
              requiresHumanHandover: Boolean(turnResult.requiresHumanHandover),
              handoverReason: redactPiiFromText(turnResult.handoverReason || '').slice(0, 240),
              optOutDetected: Boolean(turnResult.optOutDetected),
              optOutConfidence: turnResult.optOutConfidence || 'none',
              optOutReason: redactPiiFromText(turnResult.optOutReason || '').slice(0, 240),
              ambiguousRefusal: Boolean(turnResult.ambiguousRefusal),
              safetyFlags: Array.isArray(turnResult.safetyFlags)
                ? turnResult.safetyFlags.map((f) => String(f).slice(0, 80)).slice(0, 20)
                : [],
              outcomeSummary: sanitizedSummary,
              providerMetadata: buildSanitizedProviderMetadata(turnResult),
              requestPayloadHash,
              correlationId,
              processingStatus: 'pending_side_effects',
              leadOptOutApplied: false,
              queueCancelled: false,
              sessionStateUpdated: false,
              auditRecorded: false,
              completedAt: null,
              isSimulated: true,
              createdBy: actor._id,
            };

            const created = await ConversationTurn.create([assistantDoc], { session });
            return created[0];
          },
          {
            onWriteConflict: handleTxWriteConflict,
          }
        );
      } catch (err) {
        if (err && err.code === 11000) {
          await assertOwnsTurnLease('assistant_turn_duplicate_check');
        }
        throw err;
      }
    }

    // Critical pre-transaction pause point for deterministic TOCTOU regression tests
    if (_testHooks && typeof _testHooks.onBeforeProtectedTransaction === 'function') {
      await _testHooks.onBeforeProtectedTransaction({
        callSessionId: String(callSession._id),
        turnId: input.turnId,
        leaseToken,
        leaseFence,
        renewLease: () => renewOwnedLease('delayed_heartbeat'),
      });
    }

    if (leaseLost) {
      throw buildStaleLeaseError('before_protected_transaction');
    }

    // Transaction 2B: Protected business side effects (Lead opt-out, CallQueue cancel, CallSession state,
    // idempotent AuditLogs, completion checkpoint, and conditional lease release) inside one fenced tx boundary.
    const txCommitResult = await runInMongoTransaction(
      async (session) => {
        const txNow = getCurrentTime();

        // Atomic conditional fencing write inside the transaction: serializes against takeovers & checks expiry.
        const currentSession = await acquireFencedSessionWriteInTx(
          'tx_protected_side_effects_fencing',
          session,
          txNow
        );

        if (_testHooks && typeof _testHooks.onAfterFencingWriteInTx === 'function') {
          await _testHooks.onAfterFencingWriteInTx({
            session,
            leaseToken,
            leaseFence,
            txNow,
          });
        }

        const txAssistant = await ConversationTurn.findById(assistantTurn._id).session(session);
        if (!txAssistant) {
          throw new CallingError('Assistant turn missing during protected commit.', {
            statusCode: 500,
            code: 'ASSISTANT_TURN_MISSING',
          });
        }

        const optOutReasonText =
          txAssistant.optOutReason || 'Explicit opt-out detected during simulated conversation.';

        let optOutPropagation = null;
        if (txAssistant.optOutDetected) {
          optOutPropagation = await propagateLeadOptOutInTx({
            leadId: lead._id,
            reason: optOutReasonText,
            source: 'conversation_turn',
            actor,
            req,
            now: txNow,
            session,
            sourceCallSessionId: callSession._id,
            sourceCallSessionAlreadyHandled: true,
            auditIdempotencyKey: `conv_turn:${callSession._id}:${input.turnId}:CALL_QUEUE_CANCELLED_OPT_OUT`,
            skipLeadUpdate: Boolean(txAssistant.leadOptOutApplied),
            skipQueueCancel: Boolean(txAssistant.queueCancelled),
            _testHooks,
          });
        } else {
          if (_testHooks && _testHooks.failAtStep === 'lead_opt_out') {
            throw new Error('Injected partial failure before Lead opt-out update.');
          }
          if (_testHooks && _testHooks.failAtStep === 'queue_cancel') {
            throw new Error('Injected partial failure before CallQueue cancellation.');
          }
        }

        // C & D & F. CallSession business state update + conditional lease release inside transaction
        if (_testHooks && _testHooks.failAtStep === 'session_update') {
          throw new Error('Injected partial failure before CallSession state update.');
        }

        const totalCompletedExchanges = await ConversationTurn.countDocuments({
          callSessionId: callSession._id,
          role: 'assistant',
        }).session(session);

        const sessionUpdate = {
          pendingTurnId: '',
          pendingTurnLeaseToken: '',
          pendingTurnLeaseExpiresAt: null,
          heartbeatAt: txNow,
        };

        if (!txAssistant.sessionStateUpdated) {
          sessionUpdate.conversationStage = txAssistant.optOutDetected
            ? 'opted_out'
            : txAssistant.conversationStage;
          sessionUpdate.conversationLanguage = txAssistant.language;
          sessionUpdate.simulatedTurnCount = totalCompletedExchanges;
          sessionUpdate.placeholderConversation = false;
          sessionUpdate.lastTurnId = input.turnId;

          if (currentSession.telephonyState === 'answered') {
            sessionUpdate.telephonyState = 'in_progress';
          }

          if (txAssistant.requiresHumanHandover) {
            sessionUpdate.requiresHumanHandover = true;
            sessionUpdate.handoverReason =
              txAssistant.handoverReason || 'Human counsellor handover requested.';
            sessionUpdate.handoverFlaggedAt = currentSession.handoverFlaggedAt || txNow;
            if (currentSession.telephonyState && currentSession.telephonyState !== 'not_applicable') {
              sessionUpdate.telephonyState = 'handover';
            }
          }

          if (txAssistant.ambiguousRefusal) {
            sessionUpdate.ambiguousRefusalDetected = true;
          }

          if (txAssistant.optOutDetected) {
            sessionUpdate.optOutDetected = true;
            sessionUpdate.status = 'completed';
            sessionUpdate.outcome = 'simulated_completed';
            sessionUpdate.endedAt = currentSession.endedAt || txNow;
            if (
              currentSession.telephonyState &&
              currentSession.telephonyState !== 'not_applicable' &&
              !currentSession.requiresHumanHandover &&
              currentSession.telephonyState !== 'handover'
            ) {
              sessionUpdate.telephonyState = 'opted_out';
            }
          }
        }

        const releasedSession = await CallSession.findOneAndUpdate(
          {
            _id: callSession._id,
            pendingTurnId: input.turnId,
            pendingTurnLeaseToken: leaseToken,
            pendingTurnFenceToken: leaseFence,
            pendingTurnLeaseExpiresAt: { $gt: txNow },
          },
          { $set: sessionUpdate },
          { new: true, session }
        );
        if (!releasedSession) {
          leaseLost = true;
          stopHeartbeatTimer();
          throw buildStaleLeaseError('tx_session_state_and_lease_release');
        }

        // E. Idempotent AuditLog writes inside the exact same fenced transaction
        if (_testHooks && _testHooks.failAtStep === 'audit_log') {
          throw new Error('Injected partial failure before AuditLog persistence.');
        }

        if (!txAssistant.auditRecorded) {
          await recordSanitizedTurnAudit({
            req,
            actor,
            action: 'CONVERSATION_TURN_PROCESSED',
            resourceType: 'call_session',
            resourceId: callSession._id,
            status: 'success',
            auditIdempotencyKey: `conv_turn:${callSession._id}:${input.turnId}:CONVERSATION_TURN_PROCESSED`,
            session,
            details: {
              callSessionId: callSession._id,
              leadId: lead._id,
              campaignId: campaign._id,
              agentId: agent._id,
              agentVersion: agentVersionDoc.version,
              turnId: input.turnId,
              turnIndex,
              conversationStage: releasedSession.conversationStage,
              detectedLanguage: txAssistant.language,
              citedKnowledgeCount: Array.isArray(txAssistant.citedKnowledgeIds)
                ? txAssistant.citedKnowledgeIds.length
                : 0,
              usedFallback: Boolean(txAssistant.usedFallback),
              requiresHumanHandover: Boolean(txAssistant.requiresHumanHandover),
              optOutDetected: Boolean(txAssistant.optOutDetected),
              ambiguousRefusal: Boolean(txAssistant.ambiguousRefusal),
              provider: txAssistant.providerMetadata?.provider || 'mock',
              model: txAssistant.providerMetadata?.model || '',
              correlationId: txAssistant.correlationId || correlationId,
              isSimulated: true,
              liveCallingEnabled: LIVE_CALLING_ENABLED,
              recordingEnabled: RECORDING_ENABLED,
            },
          });

          if (_testHooks && _testHooks.failAtStep === 'audit_log_secondary') {
            throw new Error('Injected partial failure before secondary AuditLog persistence.');
          }

          if (txAssistant.optOutDetected) {
            await recordSanitizedTurnAudit({
              req,
              actor,
              action: 'CONVERSATION_OPT_OUT_RECORDED',
              resourceType: 'lead',
              resourceId: lead._id,
              status: 'success',
              auditIdempotencyKey: `conv_turn:${callSession._id}:${input.turnId}:CONVERSATION_OPT_OUT_RECORDED`,
              session,
              details: {
                callSessionId: callSession._id,
                leadId: lead._id,
                turnId: input.turnId,
                optOutConfidence: txAssistant.optOutConfidence,
                correlationId: txAssistant.correlationId || correlationId,
              },
            });
          }

          if (txAssistant.requiresHumanHandover) {
            await recordSanitizedTurnAudit({
              req,
              actor,
              action: 'CONVERSATION_HANDOVER_FLAGGED',
              resourceType: 'call_session',
              resourceId: callSession._id,
              status: 'success',
              auditIdempotencyKey: `conv_turn:${callSession._id}:${input.turnId}:CONVERSATION_HANDOVER_FLAGGED`,
              session,
              details: {
                callSessionId: callSession._id,
                leadId: lead._id,
                turnId: input.turnId,
                correlationId: txAssistant.correlationId || correlationId,
              },
            });
          }
        }

        // F. Mark side-effect checkpoints + completion atomically inside the same transaction
        const completedAssistantTurn = await ConversationTurn.findOneAndUpdate(
          { _id: txAssistant._id, processingStatus: 'pending_side_effects' },
          {
            $set: {
              leadOptOutApplied: true,
              queueCancelled: true,
              sessionStateUpdated: true,
              auditRecorded: true,
              processingStatus: 'completed',
              completedAt: txNow,
            },
          },
          { new: true, session }
        );

        if (!completedAssistantTurn) {
          throw new CallingError('Failed to finalize ConversationTurn completion checkpoint.', {
            statusCode: 409,
            code: 'STALE_TURN_LEASE',
          });
        }

        if (_testHooks && typeof _testHooks.onBeforeProtectedCommit === 'function') {
          await _testHooks.onBeforeProtectedCommit({
            session,
            leaseToken,
            leaseFence,
            txNow,
          });
        }

        return {
          releasedSession,
          completedAssistantTurn,
          terminationTargets: optOutPropagation?.terminationTargets || [],
        };
      },
      {
        onWriteConflict: handleTxWriteConflict,
      }
    );

    leaseReleased = true;

    if (txCommitResult.terminationTargets && txCommitResult.terminationTargets.length > 0) {
      await flushPendingProviderTerminations({
        terminationTargets: txCommitResult.terminationTargets,
        ...(bridgeClient ? { bridgeService: bridgeClient } : {}),
        req,
        actor,
      });
    }

    return {
      idempotentReplay: false,
      recoveredPartialFailure: wasRecoveredPartialFailure,
      correlationId: txCommitResult.completedAssistantTurn.correlationId || correlationId,
      callSession: txCommitResult.releasedSession.toJSON(),
      studentTurn: studentTurn.toJSON(),
      assistantTurn: txCommitResult.completedAssistantTurn.toJSON(),
    };
  } finally {
    stopHeartbeatTimer();
    if (!leaseLost && !leaseReleased) {
      await CallSession.updateOne(
        {
          _id: callSession._id,
          pendingTurnId: input.turnId,
          pendingTurnLeaseToken: leaseToken,
          pendingTurnFenceToken: leaseFence,
        },
        {
          $set: {
            pendingTurnId: '',
            pendingTurnLeaseToken: '',
            pendingTurnLeaseExpiresAt: null,
          },
        }
      );
    }
  }
}

async function listSessionTurns({ actor, callSessionId, query = {}, req = null }) {
  const perms = Array.isArray(actor?.permissions) ? actor.permissions : [];
  const hasRead =
    Boolean(actor) &&
    actor.isActive !== false &&
    perms.includes(PERMISSIONS.CALLS_READ) &&
    (actor.role === ROLES.ADMIN || actor.role === ROLES.STAFF);

  if (!hasRead) {
    await recordSanitizedTurnAudit({
      req,
      actor: actor || null,
      action: 'CALL_SESSION_READ_ACCESS_DENIED',
      resourceType: 'call_session',
      resourceId: callSessionId,
      status: 'failure',
      details: { reasonCode: 'FORBIDDEN' },
    });
    throw new CallingError('Forbidden: calls:read permission is required.', {
      statusCode: 403,
      code: 'FORBIDDEN',
    });
  }

  validateObjectIdOrThrow(callSessionId, 'callSessionId');
  const parsedQuery = parseOrThrow(listConversationTurnsQuerySchema, query);

  const callSession = await CallSession.findById(callSessionId);
  if (!callSession) {
    throw new CallingError('CallSession not found.', {
      statusCode: 404,
      code: 'CALL_SESSION_NOT_FOUND',
    });
  }

  if (actor.role === ROLES.STAFF) {
    const campaign = await Campaign.findById(callSession.campaignId).select('assignedStaff').lean();
    const isAssigned = Boolean(
      campaign &&
        Array.isArray(campaign.assignedStaff) &&
        campaign.assignedStaff.some((staffId) => String(staffId) === String(actor._id))
    );
    if (!isAssigned) {
      await recordSanitizedTurnAudit({
        req,
        actor,
        action: 'CALL_SESSION_READ_ACCESS_DENIED',
        resourceType: 'call_session',
        resourceId: callSession._id,
        status: 'failure',
        details: { campaignId: callSession.campaignId, reasonCode: 'STAFF_NOT_ASSIGNED' },
      });
      throw new CallingError('Forbidden: Staff is not assigned to this campaign.', {
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    }
  }

  const turns = await ConversationTurn.find({
    callSessionId: callSession._id,
    turnSequence: { $gt: parsedQuery.afterSequence },
  })
    .sort({ turnSequence: 1 })
    .limit(parsedQuery.limit);

  const callSessionJson = callSession.toJSON();
  if (
    actor.role !== ROLES.ADMIN &&
    callSessionJson.consentSnapshot &&
    typeof callSessionJson.consentSnapshot === 'object'
  ) {
    callSessionJson.consentSnapshot = {
      consentStatus: callSessionJson.consentSnapshot.consentStatus || 'unknown',
    };
  }

  return {
    callSession: callSessionJson,
    turns: turns.map((t) => t.toJSON()),
    pagination: {
      limit: parsedQuery.limit,
      afterSequence: parsedQuery.afterSequence,
      returnedCount: turns.length,
    },
  };
}

module.exports = {
  MAX_TURNS_PER_SESSION,
  MAX_HISTORY_TURNS,
  TURN_LEASE_DURATION_MS,
  processSimulatedTurn,
  listSessionTurns,
};
