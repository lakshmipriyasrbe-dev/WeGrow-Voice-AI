const crypto = require('crypto');
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const AiAgent = require('../models/AiAgent');
const AiAgentVersion = require('../models/AiAgentVersion');
const KnowledgeBase = require('../models/KnowledgeBase');
const CallSession = require('../models/CallSession');
const ConversationTurn = require('../models/ConversationTurn');
const SpeechTurnStaging = require('../models/SpeechTurnStaging');
const { computeAgentSnapshotHash } = require('../utils/operationFencing');
const { isValidNormalizedIndianMobile } = require('../utils/phone');
const {
  validateAudioBuffer,
  computeSpeechInputHash,
} = require('../utils/audioPreflight');
const {
  redactPiiFromText,
  sanitizeCallingLogDetails,
  safeCallingLogger,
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
  buildInternalSpeechTurnPayload,
} = require('./aiEngineBridgeService');
const { recordAuditLog, recordIdempotentAuditLog } = require('./auditService');
const {
  TransactionsUnsupportedError,
  ensureTransactionSupportOrThrow,
  runInMongoTransaction,
} = require('../utils/mongoTransaction');
const { processSpeechTurnFieldsSchema } = require('../validators/callingValidator');

const MAX_TURNS_PER_SESSION = 20;
const MAX_HISTORY_TURNS = 10;
const TURN_LEASE_DURATION_MS = 30000;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 10000;
const DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS = 24 * 60 * 60 * 1000;

const TERMINAL_PYTHON_ERROR_CODES = new Set([
  'EMPTY_STT_TRANSCRIPT',
  'TRANSCRIPT_TOO_LONG',
  'INVALID_AUDIO',
  'EMPTY_AUDIO',
  'AUDIO_TOO_LARGE',
  'UNSUPPORTED_AUDIO_FORMAT',
  'INVALID_AUDIO_METADATA',
  'AUDIO_DURATION_EXCEEDED',
  'INVALID_TTS_INPUT',
  'UNSUPPORTED_VOICE',
  'VALIDATION_ERROR',
  'SESSION_ID_MISMATCH',
  'TURN_IDEMPOTENCY_CONFLICT',
]);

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

function mapDetectedLanguageToConversation(detectedLanguage, fallbackLang = 'ta-en') {
  if (['en', 'ta', 'ta-en', 'mixed'].includes(detectedLanguage)) {
    return detectedLanguage;
  }
  return fallbackLang;
}

const AI_ELIGIBLE_TELEPHONY_STATES = ['not_applicable', 'answered', 'in_progress'];

function isCallSessionPermanentlyIneligible(callSession) {
  if (!callSession) return true;
  return (
    callSession.status !== 'prepared' ||
    callSession.optOutDetected === true ||
    callSession.conversationStage === 'opted_out' ||
    callSession.telephonyState === 'opted_out' ||
    callSession.requiresHumanHandover === true ||
    callSession.telephonyState === 'handover' ||
    (callSession.telephonyState &&
      callSession.telephonyState !== 'not_applicable' &&
      !['answered', 'in_progress'].includes(callSession.telephonyState))
  );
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
      code: CALLING_COMPLIANCE_ERRORS.SESSION_HANDOVER_REQUIRED,
      details: handoverDetails,
      extra: handoverDetails,
    }
  );
}

function assertSessionSpeechStateEligible(callSession) {
  if (
    callSession.optOutDetected === true ||
    callSession.conversationStage === 'opted_out' ||
    callSession.telephonyState === 'opted_out'
  ) {
    throw new CallingError('Conversation session is already opted out and closed.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.SESSION_OPTED_OUT,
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
      `CallSession in status "${callSession.status}" (telephonyState "${callSession.telephonyState || 'not_applicable'}") is not eligible for speech turns.`,
      {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.SESSION_NOT_ELIGIBLE,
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
  assertSessionSpeechStateEligible(callSession);

  if (
    lead.doNotCall === true ||
    lead.status === 'opted_out' ||
    lead.consentStatus === 'opted_out'
  ) {
    throw new CallingError('Lead is Do-Not-Call / opted out and cannot receive speech turns.', {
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
      `Campaign in status "${campaign.status}" cannot run speech turns.`,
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
      code: CALLING_COMPLIANCE_ERRORS.AGENT_SNAPSHOT_MISMATCH,
    });
  }
}

async function loadAndValidateSpeechSessionContext({
  callSessionId,
  checkActiveEligibility = true,
}) {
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
      code: CALLING_COMPLIANCE_ERRORS.AGENT_VERSION_NOT_FOUND,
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

function buildSanitizedProviderMetadata(speechResult) {
  const usage = speechResult.tokenUsage || {};
  const meta = speechResult.providerMeta || {};
  return {
    provider: 'mock',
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

function buildStudentSpeechMetadata({ speechResult, validatedAudio }) {
  return {
    isSpeechTurn: true,
    executionMode: 'offline_simulated',
    sttProvider: speechResult.stt.provider,
    sttStatus: speechResult.stt.status,
    sttDetectedLanguage: speechResult.stt.detectedLanguage,
    sttConfidence: speechResult.stt.confidence ?? null,
    sttLatencyMs: speechResult.pipelineMeta.stt_latency_ms,
    inputAudioFormat: validatedAudio.audioFormat,
    inputSampleRate: validatedAudio.sampleRate,
    inputChannels: validatedAudio.channels,
    inputAudioBytes: validatedAudio.payloadBytes,
    inputAudioSha256: validatedAudio.sha256,
    inputDurationMs: speechResult.stt.inputDurationMs ?? validatedAudio.durationMs,
    durationValidated: Boolean(speechResult.stt.durationValidated),
    transcriptLength: speechResult.stt.transcriptLength,
  };
}

function buildAssistantSpeechMetadata({ speechResult }) {
  return {
    isSpeechTurn: true,
    executionMode: 'offline_simulated',
    ttsProvider: speechResult.tts.provider,
    ttsVoiceId: speechResult.tts.voiceId,
    ttsAudioFormat: speechResult.tts.audioFormat,
    ttsSampleRate: speechResult.tts.sampleRate,
    ttsChannels: speechResult.tts.channels,
    ttsDurationMs: speechResult.tts.durationMs,
    ttsLatencyMs: speechResult.pipelineMeta.tts_latency_ms,
    outputAudioBytes: speechResult.tts.outputAudioBytes,
    outputAudioSha256: speechResult.pipelineMeta.output_audio_sha256,
    outputAudioValidated: Boolean(speechResult.pipelineMeta.output_audio_validated),
    ttsExecuted: Boolean(speechResult.pipelineMeta.tts_executed),
  };
}

function buildTerminalStagingRejectionError(stagingDoc) {
  return new CallingError(
    `Speech turn "${stagingDoc.turnId}" previously failed with terminal validation error "${stagingDoc.lastErrorCode}".`,
    {
      statusCode: stagingDoc.lastErrorStatus || 422,
      code: stagingDoc.lastErrorCode || CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    }
  );
}

/**
 * Reconciles a single unresolved SpeechTurnStaging document inside a MongoDB transaction
 * when its parent CallSession is permanently ineligible.
 * - Never abandons a turn with an active unexpired lease.
 * - Checks ConversationTurn first; if already persisted, heals staging to 'promoted' cleanly.
 * - Atomically advances CallSession.pendingTurnFenceToken & clears expired leases before abandoning.
 */
async function reconcileSingleStagingRecordInTx({
  stagingId,
  session,
  txNow,
  actor = null,
  req = null,
  retentionMs = DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS,
  abandonmentReason = 'SESSION_PERMANENTLY_INELIGIBLE',
}) {
  const staging = await SpeechTurnStaging.findOne({
    _id: stagingId,
    status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
  }).session(session);

  if (!staging) {
    return { action: 'noop' };
  }

  const callSession = await CallSession.findById(staging.callSessionId).session(session);
  if (!callSession || !isCallSessionPermanentlyIneligible(callSession)) {
    return { action: 'skipped_session_eligible' };
  }

  // Never abandon or advance session-wide fence token while ANY active lease holds this CallSession
  const hasActiveSessionLease =
    Boolean(callSession.pendingTurnLeaseToken) &&
    callSession.pendingTurnLeaseExpiresAt instanceof Date &&
    callSession.pendingTurnLeaseExpiresAt.getTime() > txNow.getTime();

  if (hasActiveSessionLease) {
    return { action: 'deferred_active_lease' };
  }

  // Check authoritative ConversationTurn first in case Tx2A previously committed
  const [existingAssistant, existingStudent] = await Promise.all([
    ConversationTurn.findOne({
      callSessionId: staging.callSessionId,
      turnId: staging.turnId,
      role: 'assistant',
    }).session(session),
    ConversationTurn.findOne({
      callSessionId: staging.callSessionId,
      turnId: staging.turnId,
      role: 'student',
    }).session(session),
  ]);

  if (existingAssistant && existingStudent) {
    const healed = await SpeechTurnStaging.findOneAndUpdate(
      {
        _id: staging._id,
        status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
      },
      {
        $set: {
          status: 'promoted',
          expiresAt: null,
          promotedStudentTurnId: existingStudent._id,
          promotedAssistantTurnId: existingAssistant._id,
          lastErrorCode: '',
          lastErrorStatus: null,
        },
        $inc: { stagingVersion: 1 },
      },
      { new: true, session }
    );
    return {
      action: healed ? 'healed_to_promoted' : 'noop',
      staging: healed,
    };
  }

  // Atomically fence CallSession and clear any expired stale lease before abandoning
  const hasExpiredOrLingeringLease =
    Boolean(callSession.pendingTurnLeaseToken) || Boolean(callSession.pendingTurnId);

  const sessionFenceFilter = {
    _id: callSession._id,
    pendingTurnFenceToken: callSession.pendingTurnFenceToken,
    $and: [
      {
        $or: [
          { status: { $ne: 'prepared' } },
          { optOutDetected: true },
          { conversationStage: 'opted_out' },
          { requiresHumanHandover: true },
        ],
      },
      {
        $or: [
          { pendingTurnLeaseToken: '' },
          { pendingTurnLeaseToken: null },
          { pendingTurnLeaseExpiresAt: { $lte: txNow } },
          { pendingTurnLeaseExpiresAt: null },
        ],
      },
    ],
  };

  const sessionUpdate = {
    $inc: { pendingTurnFenceToken: 1 },
    $set: { heartbeatAt: txNow },
  };
  if (hasExpiredOrLingeringLease) {
    sessionUpdate.$set.pendingTurnId = '';
    sessionUpdate.$set.pendingTurnLeaseToken = '';
    sessionUpdate.$set.pendingTurnLeaseExpiresAt = null;
  }

  const fencedSession = await CallSession.findOneAndUpdate(sessionFenceFilter, sessionUpdate, {
    new: true,
    session,
  });
  if (!fencedSession) {
    return { action: 'deferred_concurrent_change' };
  }

  const expiresAt = new Date(txNow.getTime() + retentionMs);
  const previousStatus = staging.status;
  const outcomeUncertainBeforeAbandon =
    previousStatus === 'pending_python' && Number(staging.attemptCount || 1) >= 1;

  const abandoned = await SpeechTurnStaging.findOneAndUpdate(
    {
      _id: staging._id,
      status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
    },
    {
      $set: {
        status: 'abandoned',
        leaseToken: '',
        abandonmentReason: String(abandonmentReason || 'SESSION_PERMANENTLY_INELIGIBLE').slice(0, 240),
        abandonedAt: txNow,
        expiresAt,
      },
      $inc: { stagingVersion: 1 },
    },
    { new: true, session }
  );

  if (!abandoned) {
    return { action: 'noop' };
  }

  await recordSanitizedTurnAudit({
    req,
    actor,
    action: 'SPEECH_STAGING_ABANDONED',
    resourceType: 'call_session',
    resourceId: callSession._id,
    status: 'success',
    auditIdempotencyKey: `speech_staging:${callSession._id}:${staging.turnId}:ABANDONED`,
    session,
    details: {
      callSessionId: callSession._id,
      stagingId: abandoned._id,
      turnId: staging.turnId,
      previousStatus,
      outcomeUncertainBeforeAbandon,
      fenceTokenAfter: fencedSession.pendingTurnFenceToken,
      expiresAt: expiresAt.toISOString(),
    },
  });

  return {
    action: 'abandoned',
    staging: abandoned,
  };
}

/**
 * Transitions unresolved SpeechTurnStaging records belonging to a specific permanently
 * ineligible CallSession inside the caller's active MongoDB transaction.
 */
async function reconcileSessionSpeechStaging({
  callSessionId,
  now = new Date(),
  session,
  skipTurnId = null,
  actor = null,
  req = null,
  retentionMs = DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS,
  abandonmentReason = 'SESSION_CLOSED_OR_LOCKED',
}) {
  if (!session) {
    throw new TransactionsUnsupportedError();
  }

  const filter = {
    callSessionId,
    status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
  };
  if (skipTurnId) {
    filter.turnId = { $ne: skipTurnId };
  }

  const candidates = await SpeechTurnStaging.find(filter).select('_id').session(session).lean();
  const summary = { abandonedCount: 0, healedCount: 0, deferredActiveLeaseCount: 0 };

  for (const item of candidates) {
    const res = await reconcileSingleStagingRecordInTx({
      stagingId: item._id,
      session,
      txNow: now,
      actor,
      req,
      retentionMs,
      abandonmentReason,
    });
    if (res.action === 'abandoned') summary.abandonedCount += 1;
    else if (res.action === 'healed_to_promoted') summary.healedCount += 1;
    else if (res.action === 'deferred_active_lease') summary.deferredActiveLeaseCount += 1;
  }

  return summary;
}

/**
 * Idempotent batch cleanup reconciliation across permanently ineligible CallSessions.
 */
async function reconcileOrphanedSpeechStaging({
  limit = 100,
  now = new Date(),
  actor = null,
  req = null,
  retentionMs = DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS,
  abandonmentReason = 'SESSION_PERMANENTLY_INELIGIBLE',
} = {}) {
  await ensureTransactionSupportOrThrow();

  const refNow = now instanceof Date ? now : new Date(now);
  const boundedLimit = Math.max(1, Math.min(200, Number(limit) || 100));

  const candidates = await SpeechTurnStaging.find({
    status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
  })
    .sort({ updatedAt: 1 })
    .limit(boundedLimit)
    .select('_id callSessionId')
    .lean();

  const summary = {
    scannedCount: candidates.length,
    abandonedCount: 0,
    healedCount: 0,
    deferredActiveLeaseCount: 0,
    skippedCount: 0,
  };

  for (const candidate of candidates) {
    const res = await runInMongoTransaction(
      (session) =>
        reconcileSingleStagingRecordInTx({
          stagingId: candidate._id,
          session,
          txNow: refNow,
          actor,
          req,
          retentionMs,
          abandonmentReason,
        }),
      {
        onWriteConflict: () => {
          return { action: 'deferred_concurrent_change' };
        },
      }
    ).catch((err) => {
      if (err && err.action === 'deferred_concurrent_change') {
        return err;
      }
      throw err;
    });

    if (res.action === 'abandoned') summary.abandonedCount += 1;
    else if (res.action === 'healed_to_promoted') summary.healedCount += 1;
    else if (res.action === 'deferred_active_lease') summary.deferredActiveLeaseCount += 1;
    else summary.skippedCount += 1;
  }

  return summary;
}

async function processSimulatedSpeechTurn({
  actor,
  callSessionId,
  payload = {},
  audioFile = null,
  req = null,
  bridgeClient = aiEngineBridgeService,
  now = new Date(),
  leaseDurationMs = TURN_LEASE_DURATION_MS,
  leaseRenewIntervalMs = DEFAULT_LEASE_RENEW_INTERVAL_MS,
  enableLeaseHeartbeat = true,
  _testHooks = null,
}) {
  await assertCanDispatchCalls(actor, { req, action: 'SPEECH_TURN_PROCESS' });
  const input = parseOrThrow(processSpeechTurnFieldsSchema, payload || {});

  if ((input.mockScenario || input.ttsMockScenario) && process.env.NODE_ENV !== 'test') {
    throw new CallingError('Simulated test scenario flags are permitted only in NODE_ENV=test.', {
      statusCode: 403,
      code: CALLING_COMPLIANCE_ERRORS.CALL_DISPATCH_FORBIDDEN,
    });
  }

  const audioBuffer = audioFile && Buffer.isBuffer(audioFile.buffer) ? audioFile.buffer : null;
  const validatedAudio = validateAudioBuffer({
    buffer: audioBuffer,
    audioFormat: input.audioFormat,
    sampleRate: input.sampleRate,
    channels: input.channels,
    originalname: audioFile?.originalname || '',
    mimetype: audioFile?.mimetype || '',
  });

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

  const ctx = await loadAndValidateSpeechSessionContext({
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

  const inputAudioHash = computeSpeechInputHash({
    callSessionId: String(callSession._id),
    turnId: input.turnId,
    inputAudioSha256: validatedAudio.sha256,
    audioFormat: validatedAudio.audioFormat,
    sampleRate: validatedAudio.sampleRate,
    channels: validatedAudio.channels,
    languageHint: input.languageHint || '',
    outputAudioFormat: input.outputAudioFormat,
    outputSampleRate: input.outputSampleRate,
    outputChannels: input.outputChannels,
    voiceId: input.voiceId,
    speakingRate: input.speakingRate,
    language: effectiveLanguage,
    mockScenario: input.mockScenario || '',
    ttsMockScenario: input.ttsMockScenario || '',
  });

  // 1. Pre-lease fast idempotency check across ConversationTurn and SpeechTurnStaging
  const [existingStudentTurn, existingAssistantTurn, existingStaging] = await Promise.all([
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
    SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: input.turnId,
    }),
  ]);

  if (existingStudentTurn) {
    if (existingStudentTurn.requestPayloadHash !== inputAudioHash) {
      throw new CallingError('turnId reused with a conflicting speech audio payload.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.TURN_IDEMPOTENCY_CONFLICT,
      });
    }
    if (existingAssistantTurn && existingAssistantTurn.processingStatus === 'completed') {
      return {
        idempotentReplay: true,
        recoveredPartialFailure: false,
        audioCached: false,
        outputAudioBase64: null,
        correlationId: existingAssistantTurn.correlationId || existingStudentTurn.correlationId,
        callSession: callSession.toJSON(),
        studentTurn: existingStudentTurn.toJSON(),
        assistantTurn: existingAssistantTurn.toJSON(),
        speechMetadata: existingAssistantTurn.speechMetadata || existingStudentTurn.speechMetadata || null,
      };
    }
  }

  if (existingStaging) {
    if (existingStaging.inputAudioHash !== inputAudioHash) {
      throw new CallingError('turnId reused with conflicting audio payload in staging.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.TURN_IDEMPOTENCY_CONFLICT,
      });
    }
    if (existingStaging.status === 'failed_terminal') {
      throw buildTerminalStagingRejectionError(existingStaging);
    }
    if (existingStaging.status === 'abandoned') {
      throw new CallingError('Speech turn staging record was abandoned after session closure.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.SESSION_NOT_ELIGIBLE,
      });
    }
  }

  const isRecoveringExistingAssistant = Boolean(
    existingStudentTurn &&
      existingAssistantTurn &&
      existingAssistantTurn.processingStatus !== 'completed'
  );

  if (!isRecoveringExistingAssistant) {
    assertSessionActiveEligibility({
      callSession,
      lead,
      campaign,
      agent,
      agentVersionDoc,
    });
  }

  // 2. Acquire fenced per-session turn serialization lease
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
    const latestSession = await CallSession.findById(callSession._id).lean();
    if (latestSession && !isRecoveringExistingAssistant) {
      assertSessionSpeechStateEligible(latestSession);
    }
    throw new CallingError('Another turn is currently in progress for this CallSession.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.CONCURRENT_TURN_IN_PROGRESS,
    });
  }

  const leaseFence = lockedSession.pendingTurnFenceToken;
  const correlationId =
    existingAssistantTurn?.correlationId ||
    existingStudentTurn?.correlationId ||
    existingStaging?.correlationId ||
    `corr_${crypto.randomUUID()}`;
  const requestId =
    existingStaging?.requestId || input.requestId || `req_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;

  let heartbeatTimer = null;
  let leaseLost = false;
  let leaseReleased = false;

  function buildStaleLeaseError(stageLabel) {
    return new CallingError(
      `Turn execution lease expired or superseded during ${stageLabel}.`,
      {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.STALE_TURN_LEASE,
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
        // Expiry stops renewal cleanly; explicit fencing rejects subsequent writes.
      }
    }, effectiveRenewIntervalMs);
    if (typeof heartbeatTimer.unref === 'function') {
      heartbeatTimer.unref();
    }
  }

  async function assertOwnsTurnLease(stageLabel = 'speech_turn_processing') {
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
      { $set: { heartbeatAt: checkNow } },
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
      { $set: { heartbeatAt: txNow } },
      { new: true, session }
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
    // 3. Re-check under lease in case concurrent worker committed before lock transfer
    const [lockedStudentTurn, lockedAssistantTurn, lockedStaging] = await Promise.all([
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
      SpeechTurnStaging.findOne({
        callSessionId: callSession._id,
        turnId: input.turnId,
      }),
    ]);

    if (lockedStudentTurn) {
      if (lockedStudentTurn.requestPayloadHash !== inputAudioHash) {
        throw new CallingError('turnId reused with a conflicting speech audio payload.', {
          statusCode: 409,
          code: CALLING_COMPLIANCE_ERRORS.TURN_IDEMPOTENCY_CONFLICT,
        });
      }
      if (lockedAssistantTurn && lockedAssistantTurn.processingStatus === 'completed') {
        const releasedSession = await releaseOwnedLease();
        if (releasedSession) leaseReleased = true;
        const cleanSession = releasedSession || lockedSession;
        return {
          idempotentReplay: true,
          recoveredPartialFailure: false,
          audioCached: false,
          outputAudioBase64: null,
          correlationId: lockedAssistantTurn.correlationId || lockedStudentTurn.correlationId,
          callSession: cleanSession.toJSON(),
          studentTurn: lockedStudentTurn.toJSON(),
          assistantTurn: lockedAssistantTurn.toJSON(),
          speechMetadata:
            lockedAssistantTurn.speechMetadata || lockedStudentTurn.speechMetadata || null,
        };
      }
    }

    if (lockedStaging) {
      if (lockedStaging.inputAudioHash !== inputAudioHash) {
        throw new CallingError('turnId reused with conflicting audio payload in staging.', {
          statusCode: 409,
          code: CALLING_COMPLIANCE_ERRORS.TURN_IDEMPOTENCY_CONFLICT,
        });
      }
      if (lockedStaging.status === 'failed_terminal') {
        throw buildTerminalStagingRejectionError(lockedStaging);
      }
      if (lockedStaging.status === 'abandoned') {
        throw new CallingError('Speech turn staging record was abandoned after session closure.', {
          statusCode: 409,
          code: CALLING_COMPLIANCE_ERRORS.SESSION_NOT_ELIGIBLE,
        });
      }
    }

    const wasRecoveredPartialFailure = Boolean(
      (lockedStudentTurn &&
        lockedAssistantTurn &&
        lockedAssistantTurn.processingStatus !== 'completed') ||
        (lockedStaging && lockedStaging.status === 'failed_retryable')
    );

    if (!isRecoveringExistingAssistant) {
      assertSessionActiveEligibility({
        callSession: lockedSession,
        lead,
        campaign,
        agent,
        agentVersionDoc,
      });
    }

    let studentTurn = lockedStudentTurn;
    let assistantTurn = lockedAssistantTurn;
    let stagingDoc = lockedStaging;
    let latestOutputAudioBase64 = null;

    if (!assistantTurn) {
      // Tx1: Persist or resume SpeechTurnStaging BEFORE Python call (zero ConversationTurn placeholder!)
      stagingDoc = await runInMongoTransaction(
        async (session) => {
          const txNow = getCurrentTime();
          const ownedSession = await acquireFencedSessionWriteInTx(
            'tx1_speech_staging',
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
                code: CALLING_COMPLIANCE_ERRORS.MAX_SESSION_TURNS_EXCEEDED,
              }
            );
          }

          const existingInTx = await SpeechTurnStaging.findOne({
            callSessionId: callSession._id,
            turnId: input.turnId,
          }).session(session);

          const audioMetaDoc = {
            audioFormat: validatedAudio.audioFormat,
            sampleRate: validatedAudio.sampleRate,
            channels: validatedAudio.channels,
            payloadBytes: validatedAudio.payloadBytes,
            inputAudioSha256: validatedAudio.sha256,
            inputDurationMs: validatedAudio.durationMs,
            durationValidated: validatedAudio.durationValidated,
            outputAudioFormat: input.outputAudioFormat,
            outputSampleRate: input.outputSampleRate,
            outputChannels: input.outputChannels,
            voiceId: input.voiceId,
            speakingRate: input.speakingRate,
            language: effectiveLanguage,
          };

          if (existingInTx) {
            if (existingInTx.inputAudioHash !== inputAudioHash) {
              throw new CallingError('turnId reused with conflicting audio payload in staging.', {
                statusCode: 409,
                code: CALLING_COMPLIANCE_ERRORS.TURN_IDEMPOTENCY_CONFLICT,
              });
            }
            if (!SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES.includes(existingInTx.status)) {
              throw new CallingError(
                `Speech turn staging in status "${existingInTx.status}" cannot resume execution.`,
                {
                  statusCode: 409,
                  code: CALLING_COMPLIANCE_ERRORS.SPEECH_STAGING_CONFLICT,
                }
              );
            }

            const resumed = await SpeechTurnStaging.findOneAndUpdate(
              {
                _id: existingInTx._id,
                status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
              },
              {
                $set: {
                  status: 'pending_python',
                  leaseToken,
                  fenceToken: leaseFence,
                  expiresAt: null,
                  correlationId,
                  audioMeta: audioMetaDoc,
                },
                $inc: {
                  attemptCount: 1,
                  stagingVersion: 1,
                },
              },
              { new: true, session }
            );
            if (!resumed) {
              throw buildStaleLeaseError('tx1_staging_resume');
            }
            return resumed;
          }

          const created = await SpeechTurnStaging.create(
            [
              {
                callSessionId: callSession._id,
                campaignId: campaign._id,
                leadId: lead._id,
                turnId: input.turnId,
                requestId,
                correlationId,
                inputAudioHash,
                audioMeta: audioMetaDoc,
                leaseToken,
                fenceToken: leaseFence,
                stagingVersion: 1,
                status: 'pending_python',
                attemptCount: 1,
                expiresAt: null,
                createdBy: actor._id,
              },
            ],
            { session }
          );
          return created[0];
        },
        { onWriteConflict: handleTxWriteConflict }
      );

      if (_testHooks && typeof _testHooks.onAfterTx1Staging === 'function') {
        await _testHooks.onAfterTx1Staging({
          stagingId: String(stagingDoc._id),
          callSessionId: String(callSession._id),
          turnId: input.turnId,
          leaseToken,
          leaseFence,
        });
      }

      // Compute turnIndex cleanly from committed assistant turns and load bounded recentHistory
      const priorDocs = await ConversationTurn.find({
        callSessionId: callSession._id,
        role: { $in: ['student', 'assistant'] },
      })
        .sort({ turnSequence: -1 })
        .limit(MAX_HISTORY_TURNS)
        .lean();
      const recentHistory = priorDocs.reverse();

      const completedAssistantCount = await ConversationTurn.countDocuments({
        callSessionId: callSession._id,
        role: 'assistant',
      });
      const turnIndex = completedAssistantCount + 1;

      await assertOwnsTurnLease('before_ai_engine_speech_call');

      const bridgePayload = buildInternalSpeechTurnPayload({
        correlationId,
        callSession: lockedSession,
        turnId: input.turnId,
        turnIndex,
        requestId: stagingDoc.requestId,
        audioBuffer,
        mediaOptions: {
          audioFormat: validatedAudio.audioFormat,
          sampleRate: validatedAudio.sampleRate,
          channels: validatedAudio.channels,
          languageHint: input.languageHint,
          outputAudioFormat: input.outputAudioFormat,
          outputSampleRate: input.outputSampleRate,
          outputChannels: input.outputChannels,
          voiceId: input.voiceId,
          speakingRate: input.speakingRate,
          mockScenario: input.mockScenario,
          ttsMockScenario: input.ttsMockScenario,
        },
        language: effectiveLanguage,
        conversationStage: lockedSession.conversationStage || 'greeting',
        agent,
        agentVersionDoc,
        knowledgeDocs: approvedKnowledgeDocs,
        recentHistory,
        qualificationHint: lead.qualification || null,
      });

      let speechResult;
      try {
        const bridgeResponse = await bridgeClient.processSpeechTurn(
          String(callSession._id),
          bridgePayload,
          { correlationId }
        );
        speechResult = bridgeResponse.data;
      } catch (pyErr) {
        const errCode = String(pyErr?.code || CALLING_COMPLIANCE_ERRORS.AI_ENGINE_EXECUTION_FAILED);
        const errStatus = Number(pyErr?.statusCode || 502);
        const isTerminal = TERMINAL_PYTHON_ERROR_CODES.has(errCode);
        const failNow = getCurrentTime();

        if (!leaseLost) {
          await SpeechTurnStaging.findOneAndUpdate(
            {
              _id: stagingDoc._id,
              status: 'pending_python',
              leaseToken,
              fenceToken: leaseFence,
            },
            {
              $set: {
                status: isTerminal ? 'failed_terminal' : 'failed_retryable',
                lastErrorCode: errCode.slice(0, 80),
                lastErrorStatus: errStatus,
                expiresAt: isTerminal
                  ? new Date(failNow.getTime() + DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS)
                  : null,
              },
              $inc: { stagingVersion: 1 },
            }
          ).catch(() => null);

          await recordSanitizedTurnAudit({
            req,
            actor,
            action: 'SPEECH_TURN_FAILED',
            resourceType: 'call_session',
            resourceId: callSession._id,
            status: 'failure',
            details: {
              callSessionId: callSession._id,
              stagingId: stagingDoc._id,
              turnId: input.turnId,
              errorCode: errCode,
              errorStatus: errStatus,
              failureClassification: isTerminal ? 'terminal' : 'retryable',
              correlationId,
            },
          });
        }
        throw pyErr;
      }

      if (speechResult.turnId !== input.turnId) {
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
        throw buildStaleLeaseError('before_tx2a_speech_promote');
      }

      latestOutputAudioBase64 = speechResult.tts.outputAudioBase64;
      const allowedKbIdSet = new Set(approvedKnowledgeDocs.map((doc) => String(doc._id)));
      const verifiedCitedIds = (speechResult.citedKnowledgeIds || []).filter((id) =>
        allowedKbIdSet.has(String(id))
      );

      const sanitizedSummary = speechResult.outcomeSummary
        ? {
            interestLevel: speechResult.outcomeSummary.interestLevel || 'unknown',
            interestedCourseIds: [],
            studentQualification: speechResult.outcomeSummary.studentQualification || null,
            preferredBatchOrMode: speechResult.outcomeSummary.preferredBatchOrMode || null,
            callbackRequested: Boolean(speechResult.outcomeSummary.callbackRequested),
            optOutDetected: Boolean(speechResult.optOutDetected),
            ambiguousRefusal: Boolean(speechResult.ambiguousRefusal),
            requiresHumanHandover: Boolean(speechResult.requiresHumanHandover),
            summaryNotes: redactPiiFromText(speechResult.outcomeSummary.summaryNotes || '').slice(0, 600),
          }
        : null;

      const studentSpeechMeta = buildStudentSpeechMetadata({
        speechResult,
        validatedAudio,
      });
      const assistantSpeechMeta = buildAssistantSpeechMetadata({
        speechResult,
      });

      // Tx2A: Atomically create student + assistant ConversationTurns and promote SpeechTurnStaging
      const tx2aResult = await runInMongoTransaction(
        async (session) => {
          const txNow = getCurrentTime();
          const ownedSession = await acquireFencedSessionWriteInTx(
            'tx2a_speech_promote',
            session,
            txNow
          );

          if (_testHooks && typeof _testHooks.onBeforeTx2aPromote === 'function') {
            await _testHooks.onBeforeTx2aPromote({
              session,
              stagingId: String(stagingDoc._id),
              leaseToken,
              leaseFence,
              txNow,
            });
          }

          const currentCompleted = await ConversationTurn.countDocuments({
            callSessionId: callSession._id,
            role: 'assistant',
          }).session(session);
          if (currentCompleted >= MAX_TURNS_PER_SESSION) {
            throw new CallingError(
              `Maximum ${MAX_TURNS_PER_SESSION} turns per simulated session exceeded.`,
              {
                statusCode: 429,
                code: CALLING_COMPLIANCE_ERRORS.MAX_SESSION_TURNS_EXCEEDED,
              }
            );
          }

          const lastTurnDoc = await ConversationTurn.findOne({ callSessionId: callSession._id })
            .sort({ turnSequence: -1 })
            .select('turnSequence')
            .session(session)
            .lean();
          const nextSeq = (lastTurnDoc?.turnSequence || 0) + 1;

          const studentLang = mapDetectedLanguageToConversation(
            speechResult.stt.detectedLanguage,
            effectiveLanguage
          );

          const [createdStudent] = await ConversationTurn.create(
            [
              {
                callSessionId: callSession._id,
                campaignId: campaign._id,
                leadId: lead._id,
                agentId: agent._id,
                agentVersion: agentVersionDoc.version,
                turnId: input.turnId,
                turnSequence: nextSeq,
                role: 'student',
                content: redactPiiFromText(speechResult.stt.transcript).trim(),
                conversationStage: ownedSession.conversationStage || 'greeting',
                language: studentLang,
                citedKnowledgeIds: [],
                usedFallback: false,
                requiresHumanHandover: false,
                optOutDetected: false,
                ambiguousRefusal: false,
                providerMetadata: { provider: 'node_input', model: '' },
                speechMetadata: studentSpeechMeta,
                requestPayloadHash: inputAudioHash,
                correlationId,
                processingStatus: 'completed',
                leadOptOutApplied: true,
                queueCancelled: true,
                sessionStateUpdated: true,
                auditRecorded: true,
                completedAt: txNow,
                isSimulated: true,
                createdBy: actor._id,
              },
            ],
            { session }
          );

          const [createdAssistant] = await ConversationTurn.create(
            [
              {
                callSessionId: callSession._id,
                campaignId: campaign._id,
                leadId: lead._id,
                agentId: agent._id,
                agentVersion: agentVersionDoc.version,
                turnId: input.turnId,
                turnSequence: nextSeq + 1,
                role: 'assistant',
                content: redactPiiFromText(speechResult.assistantMessage).trim(),
                conversationStage: speechResult.conversationStage,
                language: speechResult.detectedLanguage,
                citedKnowledgeIds: verifiedCitedIds,
                usedFallback: Boolean(speechResult.providerMeta?.usedFallback),
                requiresHumanHandover: Boolean(speechResult.requiresHumanHandover),
                handoverReason: redactPiiFromText(speechResult.handoverReason || '').slice(0, 240),
                optOutDetected: Boolean(speechResult.optOutDetected),
                optOutConfidence: speechResult.optOutConfidence || 'none',
                optOutReason: redactPiiFromText(speechResult.optOutReason || '').slice(0, 240),
                ambiguousRefusal: Boolean(speechResult.ambiguousRefusal),
                safetyFlags: Array.isArray(speechResult.safetyFlags)
                  ? speechResult.safetyFlags.map((f) => String(f).slice(0, 80)).slice(0, 20)
                  : [],
                outcomeSummary: sanitizedSummary,
                providerMetadata: buildSanitizedProviderMetadata(speechResult),
                speechMetadata: assistantSpeechMeta,
                requestPayloadHash: inputAudioHash,
                correlationId,
                processingStatus: 'pending_side_effects',
                leadOptOutApplied: false,
                queueCancelled: false,
                sessionStateUpdated: false,
                auditRecorded: false,
                completedAt: null,
                isSimulated: true,
                createdBy: actor._id,
              },
            ],
            { session }
          );

          // Fenced promotion: only unresolved staging owned by this lease/fence can promote
          const promotedStaging = await SpeechTurnStaging.findOneAndUpdate(
            {
              _id: stagingDoc._id,
              status: { $in: [...SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES] },
              leaseToken,
              fenceToken: leaseFence,
            },
            {
              $set: {
                status: 'promoted',
                expiresAt: null,
                promotedStudentTurnId: createdStudent._id,
                promotedAssistantTurnId: createdAssistant._id,
                lastErrorCode: '',
                lastErrorStatus: null,
              },
              $inc: { stagingVersion: 1 },
            },
            { new: true, session }
          );

          if (!promotedStaging) {
            throw buildStaleLeaseError('tx2a_staging_promote_fencing');
          }

          return {
            studentTurn: createdStudent,
            assistantTurn: createdAssistant,
            stagingDoc: promotedStaging,
          };
        },
        { onWriteConflict: handleTxWriteConflict }
      );

      studentTurn = tx2aResult.studentTurn;
      assistantTurn = tx2aResult.assistantTurn;
      stagingDoc = tx2aResult.stagingDoc;
    }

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
      throw buildStaleLeaseError('before_tx2b_protected_transaction');
    }

    // Tx2B: Protected business side effects + session state + lease release + completion checkpoint
    const txCommitResult = await runInMongoTransaction(
      async (session) => {
        const txNow = getCurrentTime();
        const currentSession = await acquireFencedSessionWriteInTx(
          'tx2b_speech_side_effects',
          session,
          txNow
        );

        const txAssistant = await ConversationTurn.findById(assistantTurn._id).session(session);
        if (!txAssistant) {
          throw new CallingError('Assistant turn missing during protected commit.', {
            statusCode: 500,
            code: 'ASSISTANT_TURN_MISSING',
          });
        }

        const optOutReasonText =
          txAssistant.optOutReason || 'Explicit opt-out detected during simulated speech turn.';

        let optOutPropagation = null;
        if (txAssistant.optOutDetected) {
          optOutPropagation = await propagateLeadOptOutInTx({
            leadId: lead._id,
            reason: optOutReasonText,
            source: 'speech_turn',
            actor,
            req,
            now: txNow,
            session,
            sourceCallSessionId: callSession._id,
            sourceCallSessionAlreadyHandled: true,
            auditIdempotencyKey: `speech_turn:${callSession._id}:${input.turnId}:CALL_QUEUE_CANCELLED_OPT_OUT`,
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
          throw buildStaleLeaseError('tx2b_session_state_and_lease_release');
        }

        // Clean up any other leftover staging rows if session just became permanently ineligible
        if (isCallSessionPermanentlyIneligible(releasedSession)) {
          await reconcileSessionSpeechStaging({
            callSessionId: callSession._id,
            now: txNow,
            session,
            skipTurnId: input.turnId,
            actor,
            req,
            abandonmentReason: releasedSession.optOutDetected
              ? 'SESSION_OPTED_OUT'
              : 'SESSION_HANDOVER_OR_CLOSED',
          });
        }

        if (!txAssistant.auditRecorded) {
          await recordSanitizedTurnAudit({
            req,
            actor,
            action: 'SPEECH_TURN_PROCESSED',
            resourceType: 'call_session',
            resourceId: callSession._id,
            status: 'success',
            auditIdempotencyKey: `speech_turn:${callSession._id}:${input.turnId}:SPEECH_TURN_PROCESSED`,
            session,
            details: {
              callSessionId: callSession._id,
              leadId: lead._id,
              campaignId: campaign._id,
              agentId: agent._id,
              agentVersion: agentVersionDoc.version,
              turnId: input.turnId,
              conversationStage: releasedSession.conversationStage,
              detectedLanguage: txAssistant.language,
              citedKnowledgeCount: Array.isArray(txAssistant.citedKnowledgeIds)
                ? txAssistant.citedKnowledgeIds.length
                : 0,
              usedFallback: Boolean(txAssistant.usedFallback),
              requiresHumanHandover: Boolean(txAssistant.requiresHumanHandover),
              optOutDetected: Boolean(txAssistant.optOutDetected),
              ambiguousRefusal: Boolean(txAssistant.ambiguousRefusal),
              inputAudioFormat: studentTurn.speechMetadata?.inputAudioFormat || validatedAudio.audioFormat,
              inputAudioBytes: studentTurn.speechMetadata?.inputAudioBytes || validatedAudio.payloadBytes,
              inputAudioSha256: studentTurn.speechMetadata?.inputAudioSha256 || validatedAudio.sha256,
              ttsAudioFormat: txAssistant.speechMetadata?.ttsAudioFormat || '',
              ttsDurationMs: txAssistant.speechMetadata?.ttsDurationMs || null,
              outputAudioBytes: txAssistant.speechMetadata?.outputAudioBytes || null,
              outputAudioSha256: txAssistant.speechMetadata?.outputAudioSha256 || '',
              correlationId: txAssistant.correlationId || correlationId,
              isSimulated: true,
              liveCallingEnabled: LIVE_CALLING_ENABLED,
              recordingEnabled: RECORDING_ENABLED,
            },
          });

          if (txAssistant.optOutDetected) {
            await recordSanitizedTurnAudit({
              req,
              actor,
              action: 'CONVERSATION_OPT_OUT_RECORDED',
              resourceType: 'lead',
              resourceId: lead._id,
              status: 'success',
              auditIdempotencyKey: `speech_turn:${callSession._id}:${input.turnId}:CONVERSATION_OPT_OUT_RECORDED`,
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
              auditIdempotencyKey: `speech_turn:${callSession._id}:${input.turnId}:CONVERSATION_HANDOVER_FLAGGED`,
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
            code: CALLING_COMPLIANCE_ERRORS.STALE_TURN_LEASE,
          });
        }

        return {
          releasedSession,
          completedAssistantTurn,
          terminationTargets: optOutPropagation?.terminationTargets || [],
        };
      },
      { onWriteConflict: handleTxWriteConflict }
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
    safeCallingLogger.info('Step 6D simulated speech turn completed', {
      callSessionId: String(callSession._id),
      turnId: input.turnId,
      correlationId,
      recoveredPartialFailure: wasRecoveredPartialFailure,
      optOutDetected: txCommitResult.completedAssistantTurn.optOutDetected,
      requiresHumanHandover: txCommitResult.completedAssistantTurn.requiresHumanHandover,
      outputAudioSha256:
        txCommitResult.completedAssistantTurn.speechMetadata?.outputAudioSha256 || '',
    });

    return {
      idempotentReplay: false,
      recoveredPartialFailure: wasRecoveredPartialFailure,
      audioCached: false,
      outputAudioBase64: latestOutputAudioBase64,
      correlationId: txCommitResult.completedAssistantTurn.correlationId || correlationId,
      callSession: txCommitResult.releasedSession.toJSON(),
      studentTurn: studentTurn.toJSON(),
      assistantTurn: txCommitResult.completedAssistantTurn.toJSON(),
      speechMetadata:
        txCommitResult.completedAssistantTurn.speechMetadata || studentTurn.speechMetadata || null,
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

module.exports = {
  MAX_TURNS_PER_SESSION,
  MAX_HISTORY_TURNS,
  TURN_LEASE_DURATION_MS,
  DEFAULT_TERMINAL_OR_ABANDONED_TTL_MS,
  isCallSessionPermanentlyIneligible,
  processSimulatedSpeechTurn,
  reconcileSessionSpeechStaging,
  reconcileOrphanedSpeechStaging,
};
