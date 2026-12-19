const crypto = require('crypto');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const CampaignLead = require('../models/CampaignLead');
const AiAgent = require('../models/AiAgent');
const AiAgentVersion = require('../models/AiAgentVersion');
const KnowledgeBase = require('../models/KnowledgeBase');
const CallQueue = require('../models/CallQueue');
const CallSession = require('../models/CallSession');
const CallAttempt = require('../models/CallAttempt');
const { ROLES, PERMISSIONS } = require('../config/permissions');
const { recordAuditLog, recordIdempotentAuditLog } = require('./auditService');
const { evaluateLeadCampaignEligibility } = require('../utils/campaignEligibility');
const { validateComplianceGuardrails } = require('../utils/aiAgentLifecycle');
const {
  computePayloadHash,
  computeAgentSnapshotHash,
  createOperationId,
} = require('../utils/operationFencing');
const { isValidNormalizedIndianMobile } = require('../utils/phone');
const {
  maskMobileNumber,
  hashMobileNumber,
  redactPiiFromText,
  sanitizeCallingLogDetails,
  safeCallingLogger,
} = require('../utils/callingPrivacy');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  DEFAULT_CALLING_FREQUENCY_POLICY,
  CALLING_COMPLIANCE_ERRORS,
  CallingError,
  evaluateCallingScheduleWindow,
  buildConsentSnapshot,
  buildLinkedKnowledgeSnapshot,
  computeComplianceDecisionHash,
} = require('../utils/callingCompliance');
const {
  aiEngineBridgeService,
  buildInternalExecutionPayload,
} = require('./aiEngineBridgeService');
const {
  complianceCheckInputSchema,
  enqueueCallSchema,
  acquireLeaseSchema,
  prepareDispatchSchema,
  scheduleRetrySchema,
  recoverLeasesSchema,
} = require('../validators/callingValidator');

function parseOrThrow(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    throw new CallingError(firstIssue?.message || 'Invalid calling payload.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: sanitizeCallingLogDetails(result.error.issues),
    });
  }
  return result.data;
}

function createLeaseToken() {
  return `lease_${crypto.randomBytes(18).toString('hex')}`;
}

async function recordSanitizedCallingAudit({
  req = null,
  actor = null,
  action,
  resourceType = 'call_queue',
  resourceId = null,
  status = 'success',
  details = {},
  session = null,
  auditIdempotencyKey = '',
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

/**
 * Enforces strict Admin + calls:dispatch RBAC authorization.
 * Staff accounts are never allowed to dispatch calls or bypass compliance checks.
 */
async function assertCanDispatchCalls(actor, { req = null, action = 'CALL_DISPATCH' } = {}) {
  const perms = Array.isArray(actor?.permissions) ? actor.permissions : [];
  const hasAccess =
    Boolean(actor) &&
    actor.isActive !== false &&
    actor.role === ROLES.ADMIN &&
    perms.includes(PERMISSIONS.CALLS_DISPATCH);

  if (!hasAccess) {
    await recordSanitizedCallingAudit({
      req,
      actor: actor || null,
      action: 'CALL_DISPATCH_ACCESS_DENIED',
      resourceType: 'call_queue',
      status: 'failure',
      details: { attemptedAction: action, reasonCode: CALLING_COMPLIANCE_ERRORS.CALL_DISPATCH_FORBIDDEN },
    });
    throw new CallingError('Forbidden: Admin calls:dispatch permission is required.', {
      statusCode: 403,
      code: CALLING_COMPLIANCE_ERRORS.CALL_DISPATCH_FORBIDDEN,
    });
  }
}

function addFailure(failures, code, message, statusCode = 422) {
  failures.push({ code, message, statusCode });
}

function validateLeadAndConsentGate(lead, failures) {
  if (!lead) {
    addFailure(failures, CALLING_COMPLIANCE_ERRORS.LEAD_NOT_FOUND, 'Lead does not exist.', 404);
    return;
  }

  if (!isValidNormalizedIndianMobile(lead.normalizedMobile)) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.LEAD_INVALID_MOBILE,
      'Lead mobile number is invalid for Indian E.164 normalization.',
      422
    );
  }

  if (lead.doNotCall === true) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL,
      'Lead is marked Do-Not-Call.',
      422
    );
  }

  if (lead.status === 'opted_out' || lead.consentStatus === 'opted_out') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
      'Lead has opted out of calling.',
      422
    );
  }

  if (lead.status === 'invalid') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.LEAD_INVALID_STATUS,
      'Lead status is invalid.',
      422
    );
  }

  if (lead.status === 'converted') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.LEAD_CONVERTED,
      'Lead is already converted.',
      422
    );
  }

  if (lead.consentStatus === 'unknown') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.CONSENT_UNKNOWN,
      'Calling consent is unknown and cannot be assumed.',
      422
    );
  } else if (lead.consentStatus !== 'granted') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.CONSENT_NOT_GRANTED,
      `Calling consent status "${lead.consentStatus || 'missing'}" is not granted.`,
      422
    );
  }

  const hasConsentSource = Boolean(String(lead.consentSource || '').trim());
  const hasConsentEvidence = Boolean(String(lead.consentEvidenceRef || '').trim());
  if (!hasConsentSource || !hasConsentEvidence) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.MISSING_CONSENT_EVIDENCE,
      'Granted consent requires both consentSource and consentEvidenceRef.',
      422
    );
  }

  const eligibility = evaluateLeadCampaignEligibility(lead);
  if (failures.length === 0 && (!eligibility.isCampaignEligible || !eligibility.hasVerifiedCallingConsent)) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.CONSENT_NOT_GRANTED,
      'Lead failed baseline campaign/consent eligibility check.',
      422
    );
  }
}

function validateCampaignAndScheduleGate({ campaign, membership, now, failures }) {
  if (!campaign) {
    addFailure(failures, CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_FOUND, 'Campaign does not exist.', 404);
    return null;
  }

  if (campaign.status !== 'active') {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE,
      `Campaign must be active for calling (current status: "${campaign.status}").`,
      422
    );
  }

  if (!membership) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.CAMPAIGN_MEMBERSHIP_NOT_FOUND,
      'Lead is not a valid member of the target Campaign.',
      422
    );
  }

  const scheduleCheck = evaluateCallingScheduleWindow(campaign, now);
  if (!scheduleCheck.valid) {
    addFailure(failures, scheduleCheck.code, scheduleCheck.message, 422);
  }
  return scheduleCheck;
}

async function validateFrequencyAndRetryGate({ lead, queueItem, now, policy, failures }) {
  if (!lead) return;

  const effectiveMaxAttempts =
    queueItem?.maxAttempts || policy.maxAttemptsPerCampaignLead;
  const effectiveCooldownMinutes =
    queueItem?.cooldownMinutes || policy.minAttemptCooldownMinutes;
  const attemptCount = queueItem?.attemptCount || 0;

  if (attemptCount >= effectiveMaxAttempts) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.RETRY_LIMIT_EXCEEDED,
      `Queue item reached maximum calling attempts (${effectiveMaxAttempts}).`,
      422
    );
  }

  if (queueItem?.nextAttemptAt && new Date(queueItem.nextAttemptAt).getTime() > now.getTime()) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.RETRY_COOLDOWN_ACTIVE,
      'Retry cooldown window has not elapsed yet.',
      422
    );
  }

  const cooldownCutoff = new Date(now.getTime() - effectiveCooldownMinutes * 60 * 1000);
  const dayCutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const [recentLeadAttempt, attemptsLast24Hours] = await Promise.all([
    CallAttempt.findOne({
      leadId: lead._id,
      status: { $ne: 'blocked' },
      startedAt: { $gt: cooldownCutoff },
    })
      .select('_id startedAt')
      .lean(),
    CallAttempt.countDocuments({
      leadId: lead._id,
      status: { $ne: 'blocked' },
      startedAt: { $gte: dayCutoff },
    }),
  ]);

  if (recentLeadAttempt) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.RETRY_COOLDOWN_ACTIVE,
      `Lead cooldown (${effectiveCooldownMinutes} minutes) is active from a prior attempt.`,
      422
    );
  }

  if (attemptsLast24Hours >= policy.maxCallsPerLeadPerDay) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.FREQUENCY_LIMIT_EXCEEDED,
      `Lead exceeded daily calling frequency cap (${policy.maxCallsPerLeadPerDay}/24h).`,
      422
    );
  }
}

async function validateAgentAndKnowledgeGate({
  agent,
  expectedAgentVersion,
  failures,
}) {
  if (!agent) {
    addFailure(failures, CALLING_COMPLIANCE_ERRORS.AGENT_NOT_FOUND, 'AI Agent does not exist.', 404);
    return { agentVersionDoc: null, knowledgeDocs: [] };
  }

  const guardCheck = validateComplianceGuardrails(agent.complianceGuardrails);
  if (!guardCheck.valid) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.AGENT_GUARDRAILS_INVALID,
      guardCheck.message,
      422
    );
  }

  if (
    agent.status !== 'active' ||
    agent.isOperational !== true ||
    agent.syncStatus !== 'synced' ||
    agent.pendingOperation ||
    agent.pendingLedgerOutbox
  ) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.AGENT_NOT_OPERATIONAL,
      'AI Agent must be active, operational, and fully synchronized before calling.',
      422
    );
  }

  const targetVersion =
    expectedAgentVersion !== undefined && expectedAgentVersion !== null
      ? Number(expectedAgentVersion)
      : Number(agent.activeVersion || 0);

  if (!Number.isInteger(targetVersion) || targetVersion < 1 || targetVersion !== Number(agent.activeVersion || 0)) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.AGENT_VERSION_NOT_FOUND,
      'Exact active AI Agent version is missing or outdated.',
      422
    );
    return { agentVersionDoc: null, knowledgeDocs: [] };
  }

  const agentVersionDoc = await AiAgentVersion.findOne({
    agentId: agent._id,
    version: targetVersion,
    commitState: 'committed',
  }).lean();

  if (!agentVersionDoc) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.AGENT_VERSION_NOT_FOUND,
      `Committed AiAgentVersion v${targetVersion} was not found.`,
      422
    );
    return { agentVersionDoc: null, knowledgeDocs: [] };
  }

  const computedLiveHash = computeAgentSnapshotHash({
    agentId: agent._id,
    version: targetVersion,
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

  if (computedLiveHash !== agentVersionDoc.snapshotHash) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.AGENT_SNAPSHOT_MISMATCH,
      'Live AI Agent configuration does not match the committed snapshot version.',
      422
    );
  }

  const linkedRefs = Array.isArray(agentVersionDoc.configSnapshot?.linkedKnowledgeVersions)
    ? agentVersionDoc.configSnapshot.linkedKnowledgeVersions
    : Array.isArray(agent.linkedKnowledgeVersions)
      ? agent.linkedKnowledgeVersions
      : [];

  if (linkedRefs.length === 0) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.KNOWLEDGE_NOT_APPROVED,
      'AI Agent has no linked approved KnowledgeBase versions.',
      422
    );
    return { agentVersionDoc, knowledgeDocs: [] };
  }

  const kbIds = [...new Set(linkedRefs.map((ref) => String(ref.knowledgeBaseId)))];
  const knowledgeDocs = await KnowledgeBase.find({ _id: { $in: kbIds } }).lean();
  const kbMap = new Map(knowledgeDocs.map((doc) => [String(doc._id), doc]));

  for (const ref of linkedRefs) {
    const kbDoc = kbMap.get(String(ref.knowledgeBaseId));
    if (
      !kbDoc ||
      kbDoc.status !== 'approved' ||
      kbDoc.archivedAt ||
      kbDoc.syncStatus !== 'synced' ||
      kbDoc.pendingOperation ||
      kbDoc.pendingLedgerOutbox ||
      Number(kbDoc.version) !== Number(ref.version)
    ) {
      addFailure(
        failures,
        CALLING_COMPLIANCE_ERRORS.KNOWLEDGE_NOT_APPROVED,
        'All linked KnowledgeBase versions must exist, remain approved, immutable, and synchronized.',
        422
      );
      break;
    }
  }

  return { agentVersionDoc, knowledgeDocs };
}

/**
 * Evaluates all server-side pre-dial compliance gates in fail-closed fashion.
 */
async function evaluatePreDialCompliance(rawInput) {
  const input = parseOrThrow(complianceCheckInputSchema, rawInput);
  const now = rawInput.now instanceof Date ? rawInput.now : new Date(rawInput.now || Date.now());
  const policy = {
    ...DEFAULT_CALLING_FREQUENCY_POLICY,
    ...(input.policy || {}),
  };

  const [lead, campaign, membership, agent] = await Promise.all([
    Lead.findById(input.leadId).lean(),
    Campaign.findById(input.campaignId).lean(),
    CampaignLead.findOne({ campaignId: input.campaignId, leadId: input.leadId }).lean(),
    AiAgent.findById(input.agentId).lean(),
  ]);

  const failures = [];
  validateLeadAndConsentGate(lead, failures);
  const scheduleCheck = validateCampaignAndScheduleGate({
    campaign,
    membership,
    now,
    failures,
  });
  await validateFrequencyAndRetryGate({
    lead,
    queueItem: rawInput.queueItem || null,
    now,
    policy,
    failures,
  });
  const { agentVersionDoc, knowledgeDocs } = await validateAgentAndKnowledgeGate({
    agent,
    expectedAgentVersion: input.expectedAgentVersion ?? null,
    failures,
  });

  const allowed = failures.length === 0;
  const reasonCodes = failures.map((f) => f.code);
  const leadEval = evaluateLeadCampaignEligibility(lead);

  const consentSnapshot = lead && allowed ? buildConsentSnapshot(lead) : null;
  const linkedKnowledgeVersions = allowed ? buildLinkedKnowledgeSnapshot(knowledgeDocs) : [];

  const eligibilityDecision = {
    decision: allowed ? 'allowed' : 'blocked',
    checkedAt: now,
    isCampaignEligible: Boolean(leadEval.isCampaignEligible && campaign?.status === 'active' && membership),
    hasVerifiedCallingConsent: Boolean(leadEval.hasVerifiedCallingConsent),
    preQueueCheckPassed: Boolean(rawInput.stage === 'enqueue' ? allowed : rawInput.priorPreQueuePassed ?? false),
    preDispatchCheckPassed: Boolean(rawInput.stage === 'dispatch' ? allowed : false),
    scheduleTimezone: scheduleCheck?.timezone || campaign?.callingWindow?.timezone || 'Asia/Kolkata',
    campaignStartDateKey: campaign?.startDateKey || '0000-00-00',
    campaignEndDateKey: campaign?.endDateKey || '0000-00-00',
    reasonCodes,
    decisionHash: computeComplianceDecisionHash({
      campaignId: String(input.campaignId),
      leadId: String(input.leadId),
      agentId: String(input.agentId),
      agentVersion: agentVersionDoc?.version || null,
      allowed,
      reasonCodes,
      checkedAt: now.toISOString(),
    }),
  };

  return {
    allowed,
    failures,
    primaryFailure: failures[0] || null,
    lead,
    campaign,
    membership,
    agent,
    agentVersionDoc,
    knowledgeDocs,
    consentSnapshot,
    linkedKnowledgeVersions,
    eligibilityDecision,
    maskedMobile: lead ? maskMobileNumber(lead.normalizedMobile) : '—',
    mobileHash: lead?.normalizedMobile ? hashMobileNumber(lead.normalizedMobile) : '',
  };
}

/**
 * Enqueues a lead for future calling only after Admin RBAC + full Pre-Dial Compliance Gate pass.
 * Protects against duplicate requests via global idempotencyKey + active (campaignId, leadId) index.
 */
async function enqueueCompliantCall({ actor, payload, now = new Date(), req = null }) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_ENQUEUE' });

  const input = parseOrThrow(enqueueCallSchema, payload);
  const requestPayloadHash = computePayloadHash({
    campaignId: input.campaignId,
    leadId: input.leadId,
    agentId: input.agentId,
    maxAttempts: input.maxAttempts,
    cooldownMinutes: input.cooldownMinutes,
  });

  const existingByKey = await CallQueue.findOne({ idempotencyKey: input.idempotencyKey });
  if (existingByKey) {
    if (existingByKey.requestPayloadHash !== requestPayloadHash) {
      throw new CallingError('Idempotency key already used with different calling parameters.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
      });
    }
    return {
      idempotentReplay: true,
      queueItem: existingByKey,
    };
  }

  const gate = await evaluatePreDialCompliance({
    campaignId: input.campaignId,
    leadId: input.leadId,
    agentId: input.agentId,
    policy: input.policy,
    now,
    stage: 'enqueue',
  });

  if (!gate.allowed) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_COMPLIANCE_BLOCKED',
      resourceType: 'call_queue',
      status: 'failure',
      details: {
        stage: 'enqueue',
        campaignId: input.campaignId,
        leadId: input.leadId,
        agentId: input.agentId,
        maskedMobile: gate.maskedMobile,
        reasonCode: gate.primaryFailure.code,
        reasonCodes: gate.eligibilityDecision.reasonCodes,
      },
    });
    throw new CallingError(gate.primaryFailure.message, {
      statusCode: gate.primaryFailure.statusCode,
      code: gate.primaryFailure.code,
      details: { reasonCodes: gate.eligibilityDecision.reasonCodes },
    });
  }

  try {
    const queueItem = await CallQueue.create({
      campaignId: gate.campaign._id,
      campaignLeadId: gate.membership._id,
      leadId: gate.lead._id,
      agentId: gate.agent._id,
      agentVersionId: gate.agentVersionDoc._id,
      agentVersion: gate.agentVersionDoc.version,
      agentSnapshotHash: gate.agentVersionDoc.snapshotHash,
      linkedKnowledgeVersions: gate.linkedKnowledgeVersions,
      consentSnapshot: gate.consentSnapshot,
      eligibilityDecision: gate.eligibilityDecision,
      maskedMobile: gate.maskedMobile,
      mobileHash: gate.mobileHash,
      idempotencyKey: input.idempotencyKey,
      requestPayloadHash,
      status: 'pending',
      attemptCount: 0,
      maxAttempts: input.maxAttempts,
      cooldownMinutes: input.cooldownMinutes,
      nextAttemptAt: input.nextAttemptAt || now,
      createdBy: actor._id,
      updatedBy: actor._id,
    });

    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_QUEUE_ENQUEUED',
      resourceType: 'call_queue',
      resourceId: queueItem._id,
      status: 'success',
      details: {
        campaignId: gate.campaign._id,
        leadId: gate.lead._id,
        agentId: gate.agent._id,
        agentVersion: gate.agentVersionDoc.version,
        maskedMobile: gate.maskedMobile,
        consentSource: gate.consentSnapshot.consentSource,
        consentEvidenceRef: gate.consentSnapshot.consentEvidenceRef,
      },
    });

    return {
      idempotentReplay: false,
      queueItem,
    };
  } catch (err) {
    if (err && err.code === 11000) {
      const replayCheck = await CallQueue.findOne({ idempotencyKey: input.idempotencyKey });
      if (replayCheck) {
        if (replayCheck.requestPayloadHash !== requestPayloadHash) {
          throw new CallingError('Idempotency key conflict on concurrent enqueue.', {
            statusCode: 409,
            code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
          });
        }
        return {
          idempotentReplay: true,
          queueItem: replayCheck,
        };
      }
      throw new CallingError('Lead already has an active queued call for this Campaign.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM,
      });
    }
    throw err;
  }
}

/**
 * Atomically leases one due queue item using compare-and-set fencing and expiry.
 * Safe for concurrent workers: at most one worker wins any queue item.
 */
async function acquireCallQueueLease({ actor, payload, now = new Date(), req = null }) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_LEASE' });

  const input = parseOrThrow(acquireLeaseSchema, payload);
  const operationId = createOperationId('callq');
  const leaseToken = createLeaseToken();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);

  const filter = {
    status: { $in: ['pending', 'retry_scheduled'] },
    nextAttemptAt: { $lte: now },
    $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
  };
  if (input.campaignId) {
    filter.campaignId = input.campaignId;
  }

  const leasedItem = await CallQueue.findOneAndUpdate(
    filter,
    {
      $set: {
        status: 'leased',
        workerId: input.workerId,
        operationId,
        leaseToken,
        leaseExpiresAt,
        updatedBy: actor._id,
      },
      $inc: { fenceToken: 1 },
    },
    {
      sort: { nextAttemptAt: 1, createdAt: 1 },
      new: true,
    }
  );

  if (!leasedItem) {
    return { acquired: false, queueItem: null, leaseToken: null };
  }

  return {
    acquired: true,
    queueItem: leasedItem,
    leaseToken,
    operationId,
    fenceToken: leasedItem.fenceToken,
    leaseExpiresAt,
  };
}

/**
 * Re-validates the complete pre-dial compliance gate immediately before dispatch and
 * atomically prepares a non-live CallSession + CallAttempt while keeping recording/live calling off.
 */
async function prepareCallDispatch({
  actor,
  payload,
  now = new Date(),
  req = null,
  injectFailureBeforeFinalize = null,
  bridgeService = aiEngineBridgeService,
}) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_DISPATCH_PREPARE' });

  const input = parseOrThrow(prepareDispatchSchema, payload);

  // Explicit live-calling guard: fail closed until DLT, regulatory, and provider approvals complete.
  if (input.mode === 'live' || !LIVE_CALLING_ENABLED) {
    if (input.mode === 'live') {
      await recordSanitizedCallingAudit({
        req,
        actor,
        action: 'CALL_DISPATCH_BLOCKED_LIVE_DISABLED',
        resourceType: 'call_queue',
        resourceId: input.callQueueId,
        status: 'failure',
        details: { reasonCode: CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED },
      });
      throw new CallingError(
        'Live telephony calling is disabled until regulatory, DLT, and provider approvals are completed.',
        {
          statusCode: 503,
          code: CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED,
        }
      );
    }
  }

  const existingSession = await CallSession.findOne({
    dispatchIdempotencyKey: input.dispatchIdempotencyKey,
  });
  if (existingSession) {
    if (String(existingSession.callQueueId) !== String(input.callQueueId)) {
      throw new CallingError('dispatchIdempotencyKey already belongs to a different queue item.', {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
      });
    }
    const existingAttempt = await CallAttempt.findOne({
      callSessionId: existingSession._id,
      attemptNumber: existingSession.attemptNumber,
    });
    const queueItem = await CallQueue.findById(input.callQueueId);
    return {
      idempotentReplay: true,
      queueItem,
      callSession: existingSession,
      callAttempt: existingAttempt,
    };
  }

  // Atomically claim dispatching state only if worker still owns unexpired fenced lease.
  const claimedQueue = await CallQueue.findOneAndUpdate(
    {
      _id: input.callQueueId,
      status: 'leased',
      leaseToken: input.leaseToken,
      operationId: input.operationId,
      fenceToken: input.fenceToken,
      leaseExpiresAt: { $gt: now },
    },
    {
      $set: {
        status: 'dispatching',
        updatedBy: actor._id,
      },
    },
    { new: true }
  );

  if (!claimedQueue) {
    throw new CallingError('Calling lease is missing, stale, or expired.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
    });
  }

  // Gate #2: Re-evaluate every compliance, consent, schedule, agent, and knowledge check immediately before dispatch.
  const gate = await evaluatePreDialCompliance({
    campaignId: String(claimedQueue.campaignId),
    leadId: String(claimedQueue.leadId),
    agentId: String(claimedQueue.agentId),
    expectedAgentVersion: claimedQueue.agentVersion,
    queueItem: claimedQueue,
    policy: input.policy,
    now,
    stage: 'dispatch',
    priorPreQueuePassed: Boolean(claimedQueue.eligibilityDecision?.preQueueCheckPassed),
  });

  if (!gate.allowed) {
    const terminalBlockCodes = new Set([
      CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL,
      CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
      CALLING_COMPLIANCE_ERRORS.LEAD_INVALID_STATUS,
      CALLING_COMPLIANCE_ERRORS.LEAD_CONVERTED,
      CALLING_COMPLIANCE_ERRORS.CONSENT_UNKNOWN,
      CALLING_COMPLIANCE_ERRORS.CONSENT_NOT_GRANTED,
      CALLING_COMPLIANCE_ERRORS.MISSING_CONSENT_EVIDENCE,
      CALLING_COMPLIANCE_ERRORS.CAMPAIGN_MEMBERSHIP_NOT_FOUND,
    ]);
    const isTerminalCancellation = terminalBlockCodes.has(gate.primaryFailure.code);
    const nextStatus = isTerminalCancellation
      ? 'cancelled'
      : claimedQueue.attemptCount >= claimedQueue.maxAttempts
        ? 'failed'
        : 'retry_scheduled';

    const sanitizedReason = redactPiiFromText(gate.primaryFailure.message).slice(0, 300);

    await CallQueue.findOneAndUpdate(
      {
        _id: claimedQueue._id,
        status: 'dispatching',
        fenceToken: claimedQueue.fenceToken,
        operationId: claimedQueue.operationId,
      },
      {
        $set: {
          status: nextStatus,
          leaseToken: null,
          workerId: null,
          leaseExpiresAt: null,
          lastFailureCode: gate.primaryFailure.code,
          lastFailureReason: sanitizedReason,
          ...(isTerminalCancellation ? { cancelledReason: sanitizedReason } : {}),
          ...(nextStatus === 'retry_scheduled'
            ? { nextAttemptAt: new Date(now.getTime() + claimedQueue.cooldownMinutes * 60 * 1000) }
            : {}),
          updatedBy: actor._id,
        },
      }
    );

    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_COMPLIANCE_BLOCKED',
      resourceType: 'call_queue',
      resourceId: claimedQueue._id,
      status: 'failure',
      details: {
        stage: 'dispatch',
        campaignId: claimedQueue.campaignId,
        leadId: claimedQueue.leadId,
        agentId: claimedQueue.agentId,
        agentVersion: claimedQueue.agentVersion,
        maskedMobile: gate.maskedMobile,
        reasonCode: gate.primaryFailure.code,
        resultingQueueStatus: nextStatus,
      },
    });

    throw new CallingError(gate.primaryFailure.message, {
      statusCode: gate.primaryFailure.statusCode,
      code: gate.primaryFailure.code,
      details: { reasonCodes: gate.eligibilityDecision.reasonCodes, queueStatus: nextStatus },
    });
  }

  const freshCheck = await CallQueue.findOne({
    _id: claimedQueue._id,
    status: 'dispatching',
    fenceToken: claimedQueue.fenceToken,
    operationId: claimedQueue.operationId,
    leaseExpiresAt: { $gt: now },
  })
    .select('_id')
    .lean();

  if (!freshCheck) {
    throw new CallingError('Lease expired or recovered before dispatch session creation.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
    });
  }

  const nextAttemptNumber = claimedQueue.attemptCount + 1;
  const attemptIdempotencyKey = `${input.dispatchIdempotencyKey}:attempt:${nextAttemptNumber}`;
  const logicalIdempotencyKey =
    claimedQueue.pendingExecutionIdempotencyKey ||
    `exec:${claimedQueue._id}:cycle:${claimedQueue.logicalAttemptCycle || 1}`;
  const correlationId = input.correlationId || `corr_${crypto.randomUUID()}`;
  const isSimulatedBridge = input.mode === 'simulated_fastapi';

  if (isSimulatedBridge && !claimedQueue.pendingExecutionIdempotencyKey) {
    await CallQueue.updateOne(
      {
        _id: claimedQueue._id,
        fenceToken: claimedQueue.fenceToken,
        operationId: claimedQueue.operationId,
      },
      { $set: { pendingExecutionIdempotencyKey: logicalIdempotencyKey } }
    );
  }

  const callSession = await CallSession.create({
    callQueueId: claimedQueue._id,
    campaignId: gate.campaign._id,
    campaignLeadId: gate.membership._id,
    leadId: gate.lead._id,
    agentId: gate.agent._id,
    agentVersionId: gate.agentVersionDoc._id,
    agentVersion: gate.agentVersionDoc.version,
    agentSnapshotHash: gate.agentVersionDoc.snapshotHash,
    linkedKnowledgeVersions: gate.linkedKnowledgeVersions,
    consentSnapshot: gate.consentSnapshot,
    eligibilityDecision: gate.eligibilityDecision,
    dispatchIdempotencyKey: input.dispatchIdempotencyKey,
    operationId: claimedQueue.operationId,
    fenceToken: claimedQueue.fenceToken,
    attemptNumber: nextAttemptNumber,
    direction: 'outbound',
    executionMode: input.mode,
    isSimulated: true,
    placeholderConversation: true,
    correlationId,
    logicalIdempotencyKey,
    liveCallingEnabled: LIVE_CALLING_ENABLED,
    recordingEnabled: RECORDING_ENABLED,
    status: 'prepared',
    outcome: isSimulatedBridge ? 'pending' : 'prepared_dry_run',
    maskedMobile: gate.maskedMobile,
    dialedMobileHash: gate.mobileHash,
    dispatchedBy: actor._id,
    startedAt: now,
    heartbeatAt: now,
  });

  if (typeof injectFailureBeforeFinalize === 'function') {
    await injectFailureBeforeFinalize({ callSession, claimedQueue });
  }

  let callAttempt;
  try {
    callAttempt = await CallAttempt.create({
      callSessionId: callSession._id,
      callQueueId: claimedQueue._id,
      campaignId: gate.campaign._id,
      campaignLeadId: gate.membership._id,
      leadId: gate.lead._id,
      agentId: gate.agent._id,
      agentVersionId: gate.agentVersionDoc._id,
      agentVersion: gate.agentVersionDoc.version,
      linkedKnowledgeVersions: gate.linkedKnowledgeVersions,
      consentSnapshot: gate.consentSnapshot,
      eligibilityDecision: gate.eligibilityDecision,
      attemptNumber: nextAttemptNumber,
      attemptIdempotencyKey,
      operationId: claimedQueue.operationId,
      fenceToken: claimedQueue.fenceToken,
      status: 'prepared',
      adapterMode: isSimulatedBridge ? 'simulated_fastapi' : 'disabled',
      correlationId,
      logicalIdempotencyKey,
      recordingEnabled: RECORDING_ENABLED,
      maskedMobile: gate.maskedMobile,
      dialedMobileHash: gate.mobileHash,
      startedAt: now,
      createdBy: actor._id,
    });
  } catch (err) {
    await CallSession.updateOne(
      { _id: callSession._id, status: 'prepared' },
      {
        $set: {
          status: 'interrupted',
          outcome: 'interrupted',
          failureCode: 'ATTEMPT_CREATION_FAILED',
          failureReason: redactPiiFromText(err.message).slice(0, 300),
          endedAt: new Date(),
        },
      }
    );
    throw err;
  }

  let bridgeExecution = null;
  if (isSimulatedBridge) {
    try {
      const bridgePayload = buildInternalExecutionPayload({
        idempotencyKey: logicalIdempotencyKey,
        correlationId,
        callSession,
        gate,
        attemptNumber: nextAttemptNumber,
        simulationFailureMode: input.simulationFailureMode || 'none',
        terminateAfterSimulatedGreeting: input.terminateAfterSimulatedGreeting,
      });
      const bridgeRes = await bridgeService.executeSimulatedCall(bridgePayload, {
        correlationId,
      });
      bridgeExecution = bridgeRes.data;
    } catch (bridgeErr) {
      const sanitizedReason = redactPiiFromText(bridgeErr.message).slice(0, 300);
      const failureCode = bridgeErr.code || CALLING_COMPLIANCE_ERRORS.AI_ENGINE_EXECUTION_FAILED;
      const exhausted = nextAttemptNumber >= claimedQueue.maxAttempts;
      const retryTime = new Date(now.getTime() + claimedQueue.cooldownMinutes * 60 * 1000);

      await Promise.all([
        CallSession.updateOne(
          { _id: callSession._id },
          {
            $set: {
              status: 'interrupted',
              outcome: 'interrupted',
              failureCode,
              failureReason: sanitizedReason,
              endedAt: new Date(),
            },
          }
        ),
        CallAttempt.updateOne(
          { _id: callAttempt._id },
          {
            $set: {
              status: 'interrupted',
              failureCode,
              failureReason: sanitizedReason,
              endedAt: new Date(),
            },
          }
        ),
        CallQueue.findOneAndUpdate(
          {
            _id: claimedQueue._id,
            status: 'dispatching',
            fenceToken: claimedQueue.fenceToken,
            operationId: claimedQueue.operationId,
          },
          {
            $set: {
              status: exhausted ? 'failed' : 'retry_scheduled',
              attemptCount: nextAttemptNumber,
              lastAttemptAt: now,
              nextAttemptAt: retryTime,
              leaseToken: null,
              workerId: null,
              leaseExpiresAt: null,
              lastFailureCode: failureCode,
              lastFailureReason: sanitizedReason,
              updatedBy: actor._id,
            },
            $inc: { fenceToken: 1 },
          }
        ),
      ]);

      await recordSanitizedCallingAudit({
        req,
        actor,
        action: 'CALL_EXECUTION_BRIDGE_FAILED',
        resourceType: 'call_session',
        resourceId: callSession._id,
        status: 'failure',
        details: {
          callQueueId: claimedQueue._id,
          callAttemptId: callAttempt._id,
          correlationId,
          reasonCode: failureCode,
          attemptNumber: nextAttemptNumber,
          resultingQueueStatus: exhausted ? 'failed' : 'retry_scheduled',
        },
      });

      throw bridgeErr;
    }
  }

  const isSimulatedFailure =
    isSimulatedBridge && bridgeExecution?.lifecycleState === 'failed';
  const exhaustedAfterSimFailure =
    isSimulatedFailure && nextAttemptNumber >= claimedQueue.maxAttempts;
  const targetQueueStatus = isSimulatedFailure
    ? exhaustedAfterSimFailure
      ? 'failed'
      : 'retry_scheduled'
    : 'prepared';

  // Final fenced completion transition requires valid fenceToken, operationId, and unexpired lease.
  const finalizedQueue = await CallQueue.findOneAndUpdate(
    {
      _id: claimedQueue._id,
      status: 'dispatching',
      fenceToken: claimedQueue.fenceToken,
      operationId: claimedQueue.operationId,
      leaseExpiresAt: { $gt: now },
    },
    {
      $set: {
        status: targetQueueStatus,
        attemptCount: nextAttemptNumber,
        lastAttemptAt: now,
        activeSessionId: isSimulatedFailure ? null : callSession._id,
        consentSnapshot: gate.consentSnapshot,
        eligibilityDecision: gate.eligibilityDecision,
        leaseToken: null,
        workerId: null,
        leaseExpiresAt: null,
      ...(isSimulatedBridge
        ? {
            pendingExecutionIdempotencyKey: null,
          }
        : {}),
      ...(isSimulatedFailure
        ? {
            nextAttemptAt: new Date(now.getTime() + claimedQueue.cooldownMinutes * 60 * 1000),
            lastFailureCode: bridgeExecution.failureCode || 'SIMULATED_FAILURE',
            lastFailureReason: redactPiiFromText(bridgeExecution.failureReason || '').slice(0, 300),
          }
        : {}),
      updatedBy: actor._id,
    },
    ...(isSimulatedBridge ? { $inc: { logicalAttemptCycle: 1 } } : {}),
  },
  { new: true }
);

  if (!finalizedQueue) {
    await Promise.all([
      CallSession.updateOne(
        { _id: callSession._id, status: 'prepared' },
        {
          $set: {
            status: 'interrupted',
            outcome: 'interrupted',
            failureCode: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
            failureReason: 'Lease ownership lost before dispatch completion.',
            endedAt: new Date(),
          },
        }
      ),
      CallAttempt.updateOne(
        { _id: callAttempt._id, status: 'prepared' },
        {
          $set: {
            status: 'interrupted',
            failureCode: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
            failureReason: 'Lease ownership lost before dispatch completion.',
            endedAt: new Date(),
          },
        }
      ),
    ]);

    throw new CallingError('Lease expired or recovered before dispatch could finalize.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
    });
  }

  let savedSession = callSession;
  let savedAttempt = callAttempt;
  if (isSimulatedBridge && bridgeExecution) {
    const keepSessionOpenForTurns =
      !isSimulatedFailure && input.terminateAfterSimulatedGreeting === false;
    const simEndTime = keepSessionOpenForTurns
      ? null
      : bridgeExecution.endedAt
        ? new Date(bridgeExecution.endedAt)
        : new Date();
    const sessionStatus = isSimulatedFailure
      ? 'failed'
      : keepSessionOpenForTurns
        ? 'prepared'
        : 'completed';
    const sessionOutcome = isSimulatedFailure
      ? 'simulated_failed'
      : keepSessionOpenForTurns
        ? 'pending'
        : 'simulated_completed';
    const attemptStatus = isSimulatedFailure
      ? 'failed'
      : keepSessionOpenForTurns
        ? 'prepared'
        : 'simulated_completed';

    const [updatedSess, updatedAtt] = await Promise.all([
      CallSession.findByIdAndUpdate(
        callSession._id,
        {
          $set: {
            status: sessionStatus,
            outcome: sessionOutcome,
            isSimulated: true,
            placeholderConversation: !keepSessionOpenForTurns,
            providerCallId: bridgeExecution.providerCallId,
            simulatedLifecycleState: bridgeExecution.lifecycleState,
            simulatedTurnCount: keepSessionOpenForTurns
              ? 0
              : bridgeExecution.conversationTurns.length,
            idempotentReplayFromEngine: Boolean(bridgeExecution.idempotentReplay),
            failureCode: bridgeExecution.failureCode || '',
            failureReason: redactPiiFromText(bridgeExecution.failureReason || '').slice(0, 300),
            endedAt: simEndTime,
          },
        },
        { new: true }
      ),
      CallAttempt.findByIdAndUpdate(
        callAttempt._id,
        {
          $set: {
            status: attemptStatus,
            providerCallId: bridgeExecution.providerCallId,
            idempotentReplayFromEngine: Boolean(bridgeExecution.idempotentReplay),
            failureCode: bridgeExecution.failureCode || '',
            failureReason: redactPiiFromText(bridgeExecution.failureReason || '').slice(0, 300),
            endedAt: simEndTime,
          },
        },
        { new: true }
      ),
    ]);
    savedSession = updatedSess || callSession;
    savedAttempt = updatedAtt || callAttempt;
  }

  await recordSanitizedCallingAudit({
    req,
    actor,
    action: isSimulatedBridge
      ? isSimulatedFailure
        ? 'CALL_SIMULATED_EXECUTION_FAILED'
        : 'CALL_SIMULATED_EXECUTION_COMPLETED'
      : 'CALL_DISPATCH_PREPARED',
    resourceType: 'call_session',
    resourceId: savedSession._id,
    status: isSimulatedFailure ? 'failure' : 'success',
    details: {
      callQueueId: finalizedQueue._id,
      callAttemptId: savedAttempt._id,
      campaignId: gate.campaign._id,
      leadId: gate.lead._id,
      agentId: gate.agent._id,
      agentVersion: gate.agentVersionDoc.version,
      attemptNumber: nextAttemptNumber,
      correlationId,
      logicalIdempotencyKey,
      maskedMobile: gate.maskedMobile,
      consentSource: gate.consentSnapshot.consentSource,
      consentEvidenceRef: gate.consentSnapshot.consentEvidenceRef,
      executionMode: input.mode,
      isSimulated: true,
      liveCallingEnabled: LIVE_CALLING_ENABLED,
      recordingEnabled: RECORDING_ENABLED,
      ...(bridgeExecution
        ? {
            providerCallId: bridgeExecution.providerCallId,
            simulatedLifecycleState: bridgeExecution.lifecycleState,
            idempotentReplay: Boolean(bridgeExecution.idempotentReplay),
          }
        : {}),
    },
  });

  return {
    idempotentReplay: false,
    correlationId,
    queueItem: finalizedQueue,
    callSession: savedSession,
    callAttempt: savedAttempt,
    ...(bridgeExecution ? { simulationResult: bridgeExecution } : {}),
  };
}

/**
 * Transitions a queue item into safe retry_scheduled (respecting cooldown) or failed when maxAttempts is reached.
 */
async function scheduleQueueRetry({ actor, payload, now = new Date(), req = null }) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_RETRY' });
  const input = parseOrThrow(scheduleRetrySchema, payload);

  const current = await CallQueue.findById(input.callQueueId);
  if (!current) {
    throw new CallingError('CallQueue item not found.', {
      statusCode: 404,
      code: 'CALL_QUEUE_NOT_FOUND',
    });
  }

  const sanitizedReason = redactPiiFromText(input.failureReason).slice(0, 300);
  const exhausted = current.attemptCount >= current.maxAttempts;
  const delayMinutes = Math.max(input.retryDelayMinutes || current.cooldownMinutes, current.cooldownMinutes);

  const updated = await CallQueue.findOneAndUpdate(
    {
      _id: current._id,
      fenceToken: current.fenceToken,
      status: { $in: ['leased', 'dispatching', 'prepared', 'retry_scheduled'] },
    },
    {
      $set: {
        status: exhausted ? 'failed' : 'retry_scheduled',
        leaseToken: null,
        workerId: null,
        leaseExpiresAt: null,
        lastFailureCode: exhausted ? CALLING_COMPLIANCE_ERRORS.RETRY_LIMIT_EXCEEDED : input.failureCode,
        lastFailureReason: sanitizedReason,
        ...(exhausted
          ? { completedAt: now }
          : { nextAttemptAt: new Date(now.getTime() + delayMinutes * 60 * 1000) }),
        updatedBy: actor._id,
      },
      $inc: { fenceToken: 1 },
    },
    { new: true }
  );

  if (!updated) {
    throw new CallingError('Concurrent state modification prevented retry scheduling.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
    });
  }

  await recordSanitizedCallingAudit({
    req,
    actor,
    action: exhausted ? 'CALL_QUEUE_RETRY_EXHAUSTED' : 'CALL_QUEUE_RETRY_SCHEDULED',
    resourceType: 'call_queue',
    resourceId: updated._id,
    status: exhausted ? 'failure' : 'success',
    details: {
      attemptCount: updated.attemptCount,
      maxAttempts: updated.maxAttempts,
      nextAttemptAt: updated.nextAttemptAt,
      reasonCode: updated.lastFailureCode,
    },
  });

  return updated;
}

/**
 * Recovers interrupted leased/dispatching queue items whose leases expired.
 * Fences out slow workers, marks any orphaned prepared session/attempt interrupted,
 * reconciles attempt counts cleanly, and transitions queue items to retry_scheduled or failed.
 */
async function recoverStaleQueueOperations({ actor, payload = {}, now = new Date(), req = null }) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_RECOVER' });
  const input = parseOrThrow(recoverLeasesSchema, payload);

  const filter = {
    status: { $in: ['leased', 'dispatching'] },
    leaseExpiresAt: { $lte: now },
  };
  if (input.campaignId) {
    filter.campaignId = input.campaignId;
  }

  const staleCandidates = await CallQueue.find(filter)
    .sort({ leaseExpiresAt: 1 })
    .limit(input.limit)
    .lean();

  const recovered = [];

  for (const candidate of staleCandidates) {
    // Reconcile any orphaned CallSession/CallAttempt inserted before crash/pause
    const [latestAttemptDoc, latestSessionDoc] = await Promise.all([
      CallAttempt.findOne({ callQueueId: candidate._id })
        .sort({ attemptNumber: -1 })
        .select('attemptNumber')
        .lean(),
      CallSession.findOne({ callQueueId: candidate._id })
        .sort({ attemptNumber: -1 })
        .select('attemptNumber')
        .lean(),
    ]);
    const reconciledAttemptCount = Math.max(
      candidate.attemptCount || 0,
      latestAttemptDoc?.attemptNumber || 0,
      latestSessionDoc?.attemptNumber || 0
    );
    const exhausted = reconciledAttemptCount >= candidate.maxAttempts;
    const nextStatus = exhausted ? 'failed' : 'retry_scheduled';

    const claimedRecovery = await CallQueue.findOneAndUpdate(
      {
        _id: candidate._id,
        status: { $in: ['leased', 'dispatching'] },
        fenceToken: candidate.fenceToken,
        leaseExpiresAt: { $lte: now },
      },
      {
        $set: {
          status: nextStatus,
          attemptCount: reconciledAttemptCount,
          leaseToken: null,
          workerId: null,
          leaseExpiresAt: null,
          lastFailureCode: 'INTERRUPTED_LEASE_RECOVERED',
          lastFailureReason: 'Expired calling queue lease safely recovered.',
          ...(exhausted
            ? { completedAt: now }
            : { nextAttemptAt: new Date(now.getTime() + (candidate.cooldownMinutes || 60) * 60 * 1000) }),
          updatedBy: actor._id,
        },
        $inc: {
          fenceToken: 1,
          recoveryCount: 1,
        },
      },
      { new: true }
    );

    if (!claimedRecovery) {
      continue;
    }

    if (candidate.operationId) {
      await Promise.all([
        CallSession.updateMany(
          {
            callQueueId: candidate._id,
            operationId: candidate.operationId,
            fenceToken: candidate.fenceToken,
            status: 'prepared',
          },
          {
            $set: {
              status: 'interrupted',
              outcome: 'interrupted',
              failureCode: 'INTERRUPTED_LEASE_RECOVERED',
              failureReason: 'Orphaned session closed during lease recovery.',
              endedAt: now,
            },
          }
        ),
        CallAttempt.updateMany(
          {
            callQueueId: candidate._id,
            operationId: candidate.operationId,
            fenceToken: candidate.fenceToken,
            status: 'prepared',
          },
          {
            $set: {
              status: 'interrupted',
              failureCode: 'INTERRUPTED_LEASE_RECOVERED',
              failureReason: 'Orphaned attempt closed during lease recovery.',
              endedAt: now,
            },
          }
        ),
      ]);
    }

    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_QUEUE_LEASE_RECOVERED',
      resourceType: 'call_queue',
      resourceId: claimedRecovery._id,
      status: 'success',
      details: {
        previousFenceToken: candidate.fenceToken,
        newFenceToken: claimedRecovery.fenceToken,
        attemptCount: reconciledAttemptCount,
        resultingStatus: claimedRecovery.status,
      },
    });

    recovered.push(claimedRecovery);
  }

  safeCallingLogger.info('Recovered stale calling queue leases', {
    recoveredCount: recovered.length,
  });

  return {
    recoveredCount: recovered.length,
    recoveredItems: recovered,
  };
}

/**
 * Cancels all active/retry queue items for a lead when opt-out or DNC is recorded.
 */
async function cancelQueuedCallsForLeadOptOut({
  leadId,
  actor = null,
  reason = 'Lead opted out / marked Do-Not-Call',
  now = new Date(),
  req = null,
  session = null,
  auditIdempotencyKey = '',
}) {
  const sanitizedReason = redactPiiFromText(reason).slice(0, 300);
  const result = await CallQueue.updateMany(
    {
      leadId,
      status: { $in: CallQueue.ACTIVE_QUEUE_STATUSES },
    },
    {
      $set: {
        status: 'cancelled',
        leaseToken: null,
        workerId: null,
        leaseExpiresAt: null,
        cancelledReason: sanitizedReason,
        completedAt: now,
        updatedBy: actor?._id || null,
      },
      $inc: { fenceToken: 1 },
    },
    session ? { session } : {}
  );

  if (result.modifiedCount > 0) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_QUEUE_CANCELLED_OPT_OUT',
      resourceType: 'lead',
      resourceId: leadId,
      status: 'success',
      details: {
        leadId,
        cancelledCount: result.modifiedCount,
        reasonCode: CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
      },
      session,
      auditIdempotencyKey,
    });
  }

  return result.modifiedCount || 0;
}

module.exports = {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  assertCanDispatchCalls,
  evaluatePreDialCompliance,
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  scheduleQueueRetry,
  recoverStaleQueueOperations,
  cancelQueuedCallsForLeadOptOut,
};
