const crypto = require('crypto');
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const Campaign = require('../models/Campaign');
const CampaignLead = require('../models/CampaignLead');
const AiAgent = require('../models/AiAgent');
const AiAgentVersion = require('../models/AiAgentVersion');
const KnowledgeBase = require('../models/KnowledgeBase');
const OperationIdempotency = require('../models/OperationIdempotency');
const CallQueue = require('../models/CallQueue');
const CallSession = require('../models/CallSession');
const CallAttempt = require('../models/CallAttempt');
const {
  getRequiredInternalCallEventsCallbackUrl,
  getTerminationRecoveryConfig,
} = require('../config/env');
const { ROLES, PERMISSIONS } = require('../config/permissions');
const { recordAuditLog, recordIdempotentAuditLog } = require('./auditService');
const {
  isWriteConflictError,
  ensureTransactionSupportOrThrow,
  runInMongoTransaction,
} = require('../utils/mongoTransaction');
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
  dispatchNextQueueSchema,
  scheduleRetrySchema,
  recoverLeasesSchema,
  recoverStaleCallsSchema,
  cancelCallSessionSchema,
} = require('../validators/callingValidator');

const TERMINAL_QUEUE_STATUSES_SET = new Set(['completed', 'cancelled', 'failed']);
const TERMINAL_TELEPHONY_STATES_SET = new Set([
  'opted_out',
  'completed',
  'busy',
  'no_answer',
  'rejected',
  'failed',
  'cancelled',
  'interrupted',
]);
const NON_REUSABLE_PRE_EXECUTION_CODES = new Set([
  'UNSUPPORTED_AGENT_LANGUAGE',
  'INVALID_INTERNAL_SIGNATURE',
  'EXPIRED_INTERNAL_TIMESTAMP',
  'REPLAYED_INTERNAL_NONCE',
  'INTERNAL_AUTH_NOT_CONFIGURED',
]);

function resolveRequiredCallbackUrlOrThrow(overrideUrl = undefined) {
  try {
    return getRequiredInternalCallEventsCallbackUrl(overrideUrl);
  } catch {
    throw new CallingError('Internal callback URL is not configured.', {
      statusCode: 503,
      code: CALLING_COMPLIANCE_ERRORS.INTERNAL_CALLBACK_URL_NOT_CONFIGURED,
      extra: { success: false },
    });
  }
}

function toPlainJson(doc) {
  if (!doc) return null;
  if (typeof doc.toJSON === 'function') {
    return doc.toJSON();
  }
  return { ...doc };
}

function sanitizeCallingHttpQueue(doc) {
  const plain = toPlainJson(doc);
  if (!plain) return null;
  delete plain.leaseToken;
  delete plain.mobileHash;
  delete plain.requestPayloadHash;
  if (plain.eligibilityDecision && typeof plain.eligibilityDecision === 'object') {
    plain.eligibilityDecision = { ...plain.eligibilityDecision };
    delete plain.eligibilityDecision.decisionHash;
  }
  return plain;
}

function sanitizeCallingHttpSession(doc) {
  const plain = toPlainJson(doc);
  if (!plain) return null;
  delete plain.dialedMobileHash;
  delete plain.dispatchRequestHash;
  delete plain.pendingTurnLeaseToken;
  delete plain.terminationClaimToken;
  if (plain.eligibilityDecision && typeof plain.eligibilityDecision === 'object') {
    plain.eligibilityDecision = { ...plain.eligibilityDecision };
    delete plain.eligibilityDecision.decisionHash;
  }
  return plain;
}

function isSimulatedFastApiProviderSession(session) {
  return Boolean(
    session &&
      session.isSimulated === true &&
      session.liveCallingEnabled === false &&
      session.executionMode === 'simulated_fastapi' &&
      (session.telephonyProvider === '' ||
        session.telephonyProvider === 'simulated_local_adapter')
  );
}

function sanitizeCallingHttpAttempt(doc) {
  const plain = toPlainJson(doc);
  if (!plain) return null;
  delete plain.dialedMobileHash;
  if (plain.eligibilityDecision && typeof plain.eligibilityDecision === 'object') {
    plain.eligibilityDecision = { ...plain.eligibilityDecision };
    delete plain.eligibilityDecision.decisionHash;
  }
  return plain;
}

function sanitizeCallingHttpPayload(payload = {}) {
  return {
    ...payload,
    ...(payload.queueItem !== undefined
      ? { queueItem: sanitizeCallingHttpQueue(payload.queueItem) }
      : {}),
    ...(payload.callSession !== undefined
      ? { callSession: sanitizeCallingHttpSession(payload.callSession) }
      : {}),
    ...(payload.callAttempt !== undefined
      ? { callAttempt: sanitizeCallingHttpAttempt(payload.callAttempt) }
      : {}),
  };
}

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

async function findUnresolvedProviderTerminationSession({
  callQueueId = null,
  leadId = null,
  campaignId = null,
  session = null,
} = {}) {
  const scopeConditions = [];
  if (callQueueId) scopeConditions.push({ callQueueId });
  if (leadId) scopeConditions.push({ leadId });
  if (campaignId) scopeConditions.push({ campaignId });
  if (scopeConditions.length === 0) return null;

  const filter = {
    $and: [
      { $or: scopeConditions },
      {
        $or: [
          { pendingProviderTermination: true },
          { providerTerminationStatus: { $in: ['pending', 'failed'] } },
        ],
      },
    ],
  };

  const query = CallSession.findOne(filter).select(
    '_id callQueueId campaignId leadId pendingProviderTermination providerTerminationStatus providerTerminationReason'
  );
  if (session) query.session(session);
  return query.lean();
}

async function getUnresolvedTerminationExclusionSets({ session = null } = {}) {
  const filter = {
    $or: [
      { pendingProviderTermination: true },
      { providerTerminationStatus: { $in: ['pending', 'failed'] } },
    ],
  };
  const query = CallSession.find(filter).select('callQueueId leadId');
  if (session) query.session(session);
  const rows = await query.lean();

  const blockedQueueIds = [];
  const blockedLeadIds = [];
  const seenQueues = new Set();
  const seenLeads = new Set();
  for (const row of rows) {
    if (row.callQueueId) {
      const qKey = String(row.callQueueId);
      if (!seenQueues.has(qKey)) {
        seenQueues.add(qKey);
        blockedQueueIds.push(row.callQueueId);
      }
    }
    if (row.leadId) {
      const lKey = String(row.leadId);
      if (!seenLeads.has(lKey)) {
        seenLeads.add(lKey);
        blockedLeadIds.push(row.leadId);
      }
    }
  }
  return { blockedQueueIds, blockedLeadIds };
}

async function validateFrequencyAndRetryGate({ lead, queueItem, now, policy, failures, session = null }) {
  if (!lead) return;

  const unresolvedTermination = await findUnresolvedProviderTerminationSession({
    callQueueId: queueItem?._id || null,
    leadId: lead._id,
    session,
  });
  if (unresolvedTermination) {
    addFailure(
      failures,
      CALLING_COMPLIANCE_ERRORS.UNRESOLVED_PROVIDER_TERMINATION,
      `Prior provider call termination is ${unresolvedTermination.providerTerminationStatus || 'pending'}; cannot start a new execution until termination is confirmed.`,
      409
    );
  }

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

  const recentQuery = CallAttempt.findOne({
    leadId: lead._id,
    status: { $ne: 'blocked' },
    startedAt: { $gt: cooldownCutoff },
  }).select('_id startedAt');
  const dailyQuery = CallAttempt.countDocuments({
    leadId: lead._id,
    status: { $ne: 'blocked' },
    startedAt: { $gte: dayCutoff },
  });
  let recentLeadAttempt;
  let attemptsLast24Hours;
  if (session) {
    recentQuery.session(session);
    dailyQuery.session(session);
    recentLeadAttempt = await recentQuery.lean();
    attemptsLast24Hours = await dailyQuery;
  } else {
    [recentLeadAttempt, attemptsLast24Hours] = await Promise.all([
      recentQuery.lean(),
      dailyQuery,
    ]);
  }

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
  session = null,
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

  const verQuery = AiAgentVersion.findOne({
    agentId: agent._id,
    version: targetVersion,
    commitState: 'committed',
  });
  if (session) verQuery.session(session);
  const agentVersionDoc = await verQuery.lean();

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
  const kbQuery = KnowledgeBase.find({ _id: { $in: kbIds } });
  if (session) kbQuery.session(session);
  const knowledgeDocs = await kbQuery.lean();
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
  const session = rawInput.session || null;
  const policy = {
    ...DEFAULT_CALLING_FREQUENCY_POLICY,
    ...(input.policy || {}),
  };

  const leadQuery = Lead.findById(input.leadId);
  const campQuery = Campaign.findById(input.campaignId);
  const memQuery = CampaignLead.findOne({ campaignId: input.campaignId, leadId: input.leadId });
  const agentQuery = AiAgent.findById(input.agentId);
  let lead;
  let campaign;
  let membership;
  let agent;
  if (session) {
    leadQuery.session(session);
    campQuery.session(session);
    memQuery.session(session);
    agentQuery.session(session);
    lead = await leadQuery.lean();
    campaign = await campQuery.lean();
    membership = await memQuery.lean();
    agent = await agentQuery.lean();
  } else {
    [lead, campaign, membership, agent] = await Promise.all([
      leadQuery.lean(),
      campQuery.lean(),
      memQuery.lean(),
      agentQuery.lean(),
    ]);
  }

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
    session,
  });
  const { agentVersionDoc, knowledgeDocs } = await validateAgentAndKnowledgeGate({
    agent,
    expectedAgentVersion: input.expectedAgentVersion ?? null,
    failures,
    session,
  });

    const existingActiveQueue =
      rawInput.stage === 'enqueue' && !rawInput.queueItem && campaign?._id && lead?._id
        ? await (session
            ? CallQueue.findOne({
                campaignId: campaign._id,
                leadId: lead._id,
                status: { $in: CallQueue.ACTIVE_QUEUE_STATUSES },
              })
                .select('_id status')
                .session(session)
                .lean()
            : CallQueue.findOne({
                campaignId: campaign._id,
                leadId: lead._id,
                status: { $in: CallQueue.ACTIVE_QUEUE_STATUSES },
              })
                .select('_id status')
                .lean())
        : null;
    if (existingActiveQueue) {
      addFailure(
        failures,
        CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM,
        'Lead already has an active queued call for this Campaign.',
        409
      );
    }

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

  const existingActiveQueue = await CallQueue.findOne({
    campaignId: gate.campaign._id,
    leadId: gate.lead._id,
    status: { $in: CallQueue.ACTIVE_QUEUE_STATUSES },
  })
    .select('_id status')
    .lean();
  if (existingActiveQueue) {
    throw new CallingError('Lead already has an active queued call for this Campaign.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM,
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
 * Atomically leases one due queue item using compare-and-set fencing and expiry inside a mandatory
 * replica-set transaction, excluding paused/cancelled campaigns both on candidate selection and
 * via an in-transaction campaign status verification before committing the lease.
 * Safe for concurrent workers: at most one worker wins any queue item.
 */
async function acquireCallQueueLease({
  actor,
  payload,
  now = new Date(),
  req = null,
  _testHooks = null,
} = {}) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_LEASE' });

  const input = parseOrThrow(acquireLeaseSchema, payload);
  const operationId = createOperationId('callq');
  const leaseToken = createLeaseToken();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);

  const maxWriteConflictAttempts = 6;
  for (let txAttempt = 1; txAttempt <= maxWriteConflictAttempts; txAttempt += 1) {
    try {
      return await runInMongoTransaction(
        async (session) => {
          let allowedCampaignFilter;
          if (input.campaignId) {
            const targetCampaign = await Campaign.findById(input.campaignId)
              .select('_id status')
              .session(session);
            if (!targetCampaign || targetCampaign.status !== 'active') {
              return { acquired: false, queueItem: null, leaseToken: null };
            }
            allowedCampaignFilter = targetCampaign._id;
          } else {
            const activeCampaignIds = await Campaign.find({ status: 'active' })
              .distinct('_id')
              .session(session);
            if (!activeCampaignIds.length) {
              return { acquired: false, queueItem: null, leaseToken: null };
            }
            allowedCampaignFilter = { $in: activeCampaignIds };
          }

          const { blockedQueueIds, blockedLeadIds } = await getUnresolvedTerminationExclusionSets({
            session,
          });

          const filter = {
            campaignId: allowedCampaignFilter,
            status: { $in: ['pending', 'retry_scheduled'] },
            nextAttemptAt: { $lte: now },
            $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
            ...(blockedQueueIds.length > 0 ? { _id: { $nin: blockedQueueIds } } : {}),
            ...(blockedLeadIds.length > 0 ? { leadId: { $nin: blockedLeadIds } } : {}),
          };

          if (_testHooks && typeof _testHooks.beforeLeaseUpdateInTx === 'function') {
            await _testHooks.beforeLeaseUpdateInTx({ session, filter, now });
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
              session,
            }
          );

          if (!leasedItem) {
            return { acquired: false, queueItem: null, leaseToken: null };
          }

          const postLeaseUnresolved = await findUnresolvedProviderTerminationSession({
            callQueueId: leasedItem._id,
            leadId: leasedItem.leadId,
            session,
          });
          if (postLeaseUnresolved) {
            const abortSentinel = new Error('UNRESOLVED_PROVIDER_TERMINATION_FOR_LEASE');
            abortSentinel.isLeaseCampaignAbort = true;
            throw abortSentinel;
          }

          // Definitive in-transaction campaign check: verify status is still 'active' and assert
          // write-conflict participation on Campaign so concurrent pause/cancel cannot race past lease.
          const confirmedCampaign = await Campaign.findOneAndUpdate(
            { _id: leasedItem.campaignId, status: 'active' },
            { $set: { updatedAt: new Date() } },
            { new: true, session }
          );

          if (!confirmedCampaign) {
            const abortSentinel = new Error('CAMPAIGN_NO_LONGER_ACTIVE_FOR_LEASE');
            abortSentinel.isLeaseCampaignAbort = true;
            throw abortSentinel;
          }

          return {
            acquired: true,
            queueItem: leasedItem,
            leaseToken,
            operationId,
            fenceToken: leasedItem.fenceToken,
            leaseExpiresAt,
          };
        },
        { requireTransaction: true }
      );
    } catch (err) {
      if (err && err.isLeaseCampaignAbort) {
        return { acquired: false, queueItem: null, leaseToken: null };
      }
      if (isWriteConflictError(err) && txAttempt < maxWriteConflictAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, 15 + Math.floor(Math.random() * 35))
        );
        continue;
      }
      throw err;
    }
  }
}

async function flushCallQueueOnGate2BlockInTx({
  actor,
  claimedQueue,
  gate,
  now,
  req,
  session,
}) {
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

  const sanitizedReason = redactPiiFromText(gate.primaryFailure.message).slice(0, 300);

  // Reuse centralized Stage 2B-A opt-out propagation when Lead DNC/opt-out blocked Gate #2
  if (
    gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL ||
    gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
  ) {
    const propagation = await propagateLeadOptOutInTx({
      leadId: claimedQueue.leadId,
      reason: sanitizedReason,
      source: 'dispatch_gate2_block',
      actor,
      req,
      now,
      session,
    });
    return {
      nextStatus: 'cancelled',
      terminationTargets: propagation.terminationTargets,
    };
  }

  if (gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.UNRESOLVED_PROVIDER_TERMINATION) {
    await CallQueue.findOneAndUpdate(
      {
        _id: claimedQueue._id,
        status: 'dispatching',
        fenceToken: claimedQueue.fenceToken,
        operationId: claimedQueue.operationId,
      },
      {
        $set: {
          status: 'prepared',
          leaseToken: null,
          workerId: null,
          leaseExpiresAt: null,
          lastFailureCode: gate.primaryFailure.code,
          lastFailureReason: sanitizedReason,
          updatedBy: actor._id,
        },
        $inc: { fenceToken: 1 },
      },
      { session }
    );

    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_COMPLIANCE_BLOCKED',
      resourceType: 'call_queue',
      resourceId: claimedQueue._id,
      status: 'failure',
      session,
      details: {
        stage: 'dispatch',
        campaignId: claimedQueue.campaignId,
        leadId: claimedQueue.leadId,
        agentId: claimedQueue.agentId,
        agentVersion: claimedQueue.agentVersion,
        maskedMobile: gate.maskedMobile,
        reasonCode: gate.primaryFailure.code,
        resultingQueueStatus: 'prepared',
      },
    });

    return { nextStatus: 'prepared', terminationTargets: [] };
  }

  let campaignDoc = null;
  if (gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE) {
    campaignDoc = await Campaign.findById(claimedQueue.campaignId)
      .select('status')
      .session(session)
      .lean();
  }

  const isCampaignCancelledBlock = Boolean(
    gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE &&
      (!campaignDoc || ['cancelled', 'completed'].includes(campaignDoc.status))
  );
  const isCampaignCompletedBlock = Boolean(
    gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE &&
      campaignDoc &&
      campaignDoc.status === 'completed'
  );
  const isCampaignPausedBlock = Boolean(
    gate.primaryFailure.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE &&
      campaignDoc &&
      campaignDoc.status === 'paused'
  );

  const isTerminalCancellation =
    terminalBlockCodes.has(gate.primaryFailure.code) || isCampaignCancelledBlock;

  let openSess = null;
  let needsTerm = false;
  if (claimedQueue.activeSessionId) {
    openSess = await CallSession.findOne({
      _id: claimedQueue.activeSessionId,
      status: 'prepared',
    }).session(session);
    if (openSess) {
      needsTerm = Boolean(
        openSess.executionMode === 'simulated_fastapi' ||
          openSess.providerCallId ||
          (openSess.telephonyState && openSess.telephonyState !== 'not_applicable')
      );
    }
  }

  let nextStatus;
  if (isTerminalCancellation) {
    nextStatus = 'cancelled';
  } else if (isCampaignPausedBlock) {
    nextStatus =
      openSess && needsTerm && openSess.providerTerminationStatus !== 'completed'
        ? 'prepared'
        : claimedQueue.attemptCount === 0 && !claimedQueue.pendingExecutionIdempotencyKey
          ? 'pending'
          : 'retry_scheduled';
  } else {
    nextStatus =
      claimedQueue.attemptCount >= claimedQueue.maxAttempts ? 'failed' : 'retry_scheduled';
  }

  const preserveIdentityUntilTerm = Boolean(
    openSess && needsTerm && openSess.providerTerminationStatus !== 'completed'
  );
  const blockReasonCode = isCampaignCompletedBlock
    ? 'CAMPAIGN_COMPLETED'
    : gate.primaryFailure.code;
  const blockReasonText = isCampaignCompletedBlock ? 'Campaign completed' : sanitizedReason;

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
        lastFailureCode: blockReasonCode,
        lastFailureReason: blockReasonText,
        ...(isTerminalCancellation
          ? {
              cancelledReason: blockReasonText,
              terminalReason: blockReasonText,
              completedAt: now,
              ...(preserveIdentityUntilTerm
                ? {}
                : { activeSessionId: null, pendingExecutionIdempotencyKey: null }),
            }
          : {}),
        ...(nextStatus === 'failed'
          ? {
              terminalReason: sanitizedReason,
              activeSessionId: null,
              pendingExecutionIdempotencyKey: null,
              completedAt: now,
            }
          : {}),
        ...(nextStatus === 'retry_scheduled' && !isCampaignPausedBlock
          ? { nextAttemptAt: new Date(now.getTime() + claimedQueue.cooldownMinutes * 60 * 1000) }
          : {}),
        updatedBy: actor._id,
      },
      $inc: { fenceToken: 1 },
    },
    { session }
  );

  const terminationTargets = [];
  if (
    (nextStatus === 'cancelled' || nextStatus === 'failed' || isCampaignPausedBlock) &&
    openSess
  ) {
    const closeStatus = isCampaignPausedBlock && !isTerminalCancellation ? 'interrupted' : 'cancelled';
    const closeOutcome = closeStatus;
    const preserveHandover = Boolean(
      openSess.requiresHumanHandover === true ||
        openSess.conversationStage === 'handover' ||
        openSess.telephonyState === 'handover'
    );
    await CallSession.updateOne(
      { _id: openSess._id, status: 'prepared' },
      {
        $set: {
          status: closeStatus,
          outcome: closeOutcome,
          telephonyState: preserveHandover
            ? openSess.telephonyState || 'handover'
            : openSess.telephonyState && openSess.telephonyState !== 'not_applicable'
              ? 'cancelled'
              : 'not_applicable',
          endedAt: now,
          failureCode: blockReasonCode,
          failureReason: blockReasonText,
          terminalReason: isCampaignCompletedBlock ? 'campaign_completed' : blockReasonText,
          pendingTurnId: '',
          pendingTurnLeaseToken: '',
          pendingTurnLeaseExpiresAt: null,
          ...(needsTerm && openSess.providerTerminationStatus !== 'completed'
            ? {
                pendingProviderTermination: true,
                providerTerminationStatus: 'pending',
                providerTerminationReason: isCampaignCompletedBlock
                  ? 'campaign_completed'
                  : isCampaignPausedBlock
                    ? 'campaign_paused'
                    : sanitizedReason,
                providerTerminationRequestedAt: openSess.providerTerminationRequestedAt || now,
              }
            : {}),
        },
        $inc: { pendingTurnFenceToken: 1 },
      },
      { session }
    );
    await CallAttempt.updateMany(
      { callSessionId: openSess._id, status: { $in: ['prepared', 'ringing', 'answered'] } },
      {
        $set: {
          status: closeStatus,
          endedAt: now,
          failureCode: blockReasonCode,
          failureReason: blockReasonText,
        },
      },
      { session }
    );
    if (needsTerm && openSess.providerTerminationStatus !== 'completed') {
      terminationTargets.push({
        callSessionId: String(openSess._id),
        reason: isCampaignCompletedBlock
          ? 'campaign_completed'
          : isCampaignPausedBlock
            ? 'campaign_paused'
            : 'cancelled',
      });
    }
  }

  await recordSanitizedCallingAudit({
    req,
    actor,
    action: 'CALL_COMPLIANCE_BLOCKED',
    resourceType: 'call_queue',
    resourceId: claimedQueue._id,
    status: 'failure',
    session,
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

  return { nextStatus, terminationTargets };
}

async function prepareAsyncWebhookCallDispatch({
  actor,
  input,
  now: rawNow = null,
  req,
  injectFailureBeforeFinalize,
  bridgeService,
  effectiveCallbackUrl,
  dispatchRequestHash,
  _testHooks,
}) {
  const hasExplicitNow = rawNow instanceof Date;
  const now = hasExplicitNow ? rawNow : new Date();
  // Phase 1: Atomic replica-set transaction before ANY external Python HTTP call.
  const preTxResult = await (async () => {
    const maxAttempts = 6;
    for (let txAttempt = 1; txAttempt <= maxAttempts; txAttempt += 1) {
      try {
        return await runInMongoTransaction(
          async (session) => {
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
              { new: true, session }
            );

            if (!claimedQueue) {
              throw new CallingError('Calling lease is missing, stale, or expired.', {
                statusCode: 409,
                code: CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
              });
            }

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
              session,
            });

            if (!gate.allowed) {
              const blockRes = await flushCallQueueOnGate2BlockInTx({
                actor,
                claimedQueue,
                gate,
                now,
                req,
                session,
              });
              return {
                blocked: true,
                gate,
                nextStatus: blockRes.nextStatus,
                terminationTargets: blockRes.terminationTargets,
              };
            }

            const nextAttemptNumber = claimedQueue.attemptCount + 1;
            const attemptIdempotencyKey = `${input.dispatchIdempotencyKey}:attempt:${nextAttemptNumber}`;
            let effectiveLogicalCycle = claimedQueue.logicalAttemptCycle || 1;
            let logicalIdempotencyKey =
              claimedQueue.pendingExecutionIdempotencyKey ||
              `exec:${claimedQueue._id}:cycle:${effectiveLogicalCycle}`;
            const correlationId = input.correlationId || `corr_${crypto.randomUUID()}`;

            let callSession = null;
            let reusedOriginalSession = false;

            if (claimedQueue.pendingExecutionIdempotencyKey && claimedQueue.activeSessionId) {
              const candidateSession = await CallSession.findOne({
                _id: claimedQueue.activeSessionId,
                callQueueId: claimedQueue._id,
                status: 'prepared',
                logicalIdempotencyKey,
              }).session(session);

              if (
                candidateSession &&
                !candidateSession.optOutDetected &&
                !candidateSession.requiresHumanHandover
              ) {
                callSession = await CallSession.findOneAndUpdate(
                  {
                    _id: candidateSession._id,
                    status: 'prepared',
                    optOutDetected: false,
                    requiresHumanHandover: false,
                  },
                  {
                    $set: {
                      operationId: claimedQueue.operationId,
                      fenceToken: claimedQueue.fenceToken,
                      attemptNumber: nextAttemptNumber,
                      correlationId,
                      heartbeatAt: now,
                    },
                  },
                  { new: true, session }
                );
                reusedOriginalSession = Boolean(callSession);
              }
            }

            if (!callSession) {
              if (claimedQueue.pendingExecutionIdempotencyKey) {
                // Prior session already closed without leaving a reusable 'prepared' session;
                // advance cycle so we never replay a terminated prior call onto a new CallSession.
                effectiveLogicalCycle += 1;
                logicalIdempotencyKey = `exec:${claimedQueue._id}:cycle:${effectiveLogicalCycle}`;
                await CallQueue.updateOne(
                  { _id: claimedQueue._id, status: 'dispatching', fenceToken: claimedQueue.fenceToken },
                  {
                    $set: {
                      logicalAttemptCycle: effectiveLogicalCycle,
                      pendingExecutionIdempotencyKey: logicalIdempotencyKey,
                      activeSessionId: null,
                    },
                  },
                  { session }
                );
              }
              const [createdSession] = await CallSession.create(
                [
                  {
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
                    dispatchRequestHash: dispatchRequestHash || '',
                    operationId: claimedQueue.operationId,
                    fenceToken: claimedQueue.fenceToken,
                    attemptNumber: nextAttemptNumber,
                    direction: 'outbound',
                    executionMode: 'simulated_fastapi',
                    isSimulated: true,
                    placeholderConversation: true,
                    correlationId,
                    logicalIdempotencyKey,
                    telephonyState: 'initiating',
                    liveCallingEnabled: LIVE_CALLING_ENABLED,
                    recordingEnabled: RECORDING_ENABLED,
                    status: 'prepared',
                    outcome: 'pending',
                    maskedMobile: gate.maskedMobile,
                    dialedMobileHash: gate.mobileHash,
                    dispatchedBy: actor._id,
                    startedAt: now,
                    heartbeatAt: now,
                  },
                ],
                { session }
              );
              callSession = createdSession;
            }

            await CallQueue.updateOne(
              {
                _id: claimedQueue._id,
                fenceToken: claimedQueue.fenceToken,
                operationId: claimedQueue.operationId,
              },
              {
                $set: {
                  pendingExecutionIdempotencyKey: logicalIdempotencyKey,
                  activeSessionId: callSession._id,
                  consentSnapshot: gate.consentSnapshot,
                  eligibilityDecision: gate.eligibilityDecision,
                },
              },
              { session }
            );

            if (typeof injectFailureBeforeFinalize === 'function') {
              await injectFailureBeforeFinalize({ callSession, claimedQueue, session });
            }
            if (_testHooks && typeof _testHooks.failBeforePrePythonCommit === 'function') {
              await _testHooks.failBeforePrePythonCommit({ callSession, claimedQueue, session });
            }

            const [callAttempt] = await CallAttempt.create(
              [
                {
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
                  adapterMode: 'simulated_fastapi',
                  correlationId,
                  logicalIdempotencyKey,
                  recordingEnabled: RECORDING_ENABLED,
                  maskedMobile: gate.maskedMobile,
                  dialedMobileHash: gate.mobileHash,
                  startedAt: now,
                  createdBy: actor._id,
                },
              ],
              { session }
            );

            return {
              blocked: false,
              claimedQueue,
              gate,
              callSession,
              callAttempt,
              reusedOriginalSession,
              nextAttemptNumber,
              logicalIdempotencyKey,
              correlationId,
            };
          },
          { requireTransaction: true }
        );
      } catch (err) {
        if (isWriteConflictError(err) && txAttempt < maxAttempts) {
          await new Promise((resolve) =>
            setTimeout(resolve, 15 + Math.floor(Math.random() * 35))
          );
          continue;
        }
        throw err;
      }
    }
  })();

  if (preTxResult.blocked) {
    if (preTxResult.terminationTargets && preTxResult.terminationTargets.length > 0) {
      await flushPendingProviderTerminations({
        terminationTargets: preTxResult.terminationTargets,
        bridgeService,
        now,
        req,
        actor,
      });
    }
    const g = preTxResult.gate;
    throw new CallingError(g.primaryFailure.message, {
      statusCode: g.primaryFailure.statusCode,
      code: g.primaryFailure.code,
      details: { reasonCodes: g.eligibilityDecision.reasonCodes, queueStatus: preTxResult.nextStatus },
    });
  }

  const {
    claimedQueue,
    gate,
    callSession,
    callAttempt,
    nextAttemptNumber,
    logicalIdempotencyKey,
    correlationId,
  } = preTxResult;

  if (_testHooks && typeof _testHooks.beforePythonHttpCall === 'function') {
    await _testHooks.beforePythonHttpCall({ callSession, callAttempt, claimedQueue });
  }

  // Phase 2: External Python execution strictly OUTSIDE MongoDB transactions.
  let bridgeExecution = null;
  try {
    const bridgePayload = buildInternalExecutionPayload({
      idempotencyKey: logicalIdempotencyKey,
      correlationId,
      callSession,
      gate,
      attemptNumber: nextAttemptNumber,
      simulationFailureMode: input.simulationFailureMode || 'none',
      autoConnect: true,
      terminateAfterSimulatedGreeting: false,
      dispatchMode: 'async_webhook',
      callbackUrl: effectiveCallbackUrl,
    });
    const bridgeRes = await bridgeService.executeSimulatedCall(bridgePayload, {
      correlationId,
    });
    bridgeExecution = bridgeRes.data;
  } catch (bridgeErr) {
    const sanitizedReason = redactPiiFromText(bridgeErr?.message || 'Bridge execution failed').slice(0, 300);
    const failureCode = bridgeErr?.code || CALLING_COMPLIANCE_ERRORS.AI_ENGINE_EXECUTION_FAILED;
    const isPreDialValidationReject =
      NON_REUSABLE_PRE_EXECUTION_CODES.has(failureCode) ||
      ([400, 401, 403, 422].includes(Number(bridgeErr?.statusCode)) &&
        failureCode !== CALLING_COMPLIANCE_ERRORS.WEBHOOK_PAYLOAD_CONFLICT);
    const exhausted = nextAttemptNumber >= claimedQueue.maxAttempts;
    const retryTime = new Date(now.getTime() + claimedQueue.cooldownMinutes * 60 * 1000);

    // Phase 3A: Handle failure safely while preserving callback-delivered progress or reusable CallSession
    for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
      try {
        await runInMongoTransaction(
          async (session) => {
            const latestSession = await CallSession.findById(callSession._id).session(session);
            const latestQueue = await CallQueue.findById(claimedQueue._id).session(session);
            const latestAttempt = await CallAttempt.findById(callAttempt._id).session(session);

            const concurrentOptOutOrCancel = Boolean(
              !latestQueue ||
                latestQueue.fenceToken !== claimedQueue.fenceToken ||
                !latestSession ||
                latestSession.status !== 'prepared' ||
                latestSession.optOutDetected === true
            );

            const callbackAlreadyDelivered = Boolean(
              latestSession &&
                ((latestSession.lastWebhookSequence || 0) >= 1 ||
                  Boolean(latestSession.providerCallId))
            );

            if (callbackAlreadyDelivered) {
              // Callback succeeded despite Node response timeout/failure: NEVER regress webhook state.
              if (latestQueue && latestQueue.status === 'dispatching') {
                await CallQueue.updateOne(
                  {
                    _id: latestQueue._id,
                    status: 'dispatching',
                    fenceToken: claimedQueue.fenceToken,
                  },
                  {
                    $set: {
                      status: 'prepared',
                      activeSessionId: latestSession._id,
                      attemptCount: Math.max(latestQueue.attemptCount || 0, nextAttemptNumber),
                      lastAttemptAt: latestQueue.lastAttemptAt || now,
                      leaseToken: null,
                      workerId: null,
                      leaseExpiresAt: null,
                      updatedBy: actor._id,
                    },
                  },
                  { session }
                );
              }

              await recordSanitizedCallingAudit({
                req,
                actor,
                action: 'CALL_ASYNC_EXECUTION_RESPONSE_FAILED_AFTER_CALLBACK',
                resourceType: 'call_session',
                resourceId: callSession._id,
                status: 'failure',
                session,
                details: {
                  callQueueId: claimedQueue._id,
                  callAttemptId: callAttempt._id,
                  correlationId,
                  reasonCode: failureCode,
                  attemptNumber: nextAttemptNumber,
                  lastWebhookSequence: latestSession.lastWebhookSequence || 0,
                },
              });
              return;
            }

            if (concurrentOptOutOrCancel) {
              if (latestAttempt && latestAttempt.status === 'prepared') {
                await CallAttempt.updateOne(
                  { _id: callAttempt._id, status: 'prepared' },
                  {
                    $set: {
                      status: 'interrupted',
                      failureCode,
                      failureReason: sanitizedReason,
                      endedAt: now,
                    },
                  },
                  { session }
                );
              }
              return;
            }

            // Decision 1: Mark failed CallAttempt interrupted; keep reusable CallSession 'prepared'
            // when retries remain and execution may have dialed in Python.
            if (latestAttempt && latestAttempt.status === 'prepared') {
              await CallAttempt.updateOne(
                { _id: callAttempt._id, status: 'prepared' },
                {
                  $set: {
                    status: 'interrupted',
                    failureCode,
                    failureReason: sanitizedReason,
                    endedAt: now,
                  },
                },
                { session }
              );
            }

            const closeCyclePermanently = exhausted || isPreDialValidationReject;
            const nextQueueStatus = closeCyclePermanently ? 'failed' : 'retry_scheduled';

            if (closeCyclePermanently) {
              await CallSession.updateOne(
                { _id: callSession._id, status: 'prepared' },
                {
                  $set: {
                    status: 'interrupted',
                    outcome: 'interrupted',
                    failureCode,
                    failureReason: sanitizedReason,
                    terminalReason: sanitizedReason,
                    endedAt: now,
                    ...(!isPreDialValidationReject
                      ? {
                          pendingProviderTermination: true,
                          providerTerminationStatus: 'pending',
                          providerTerminationReason: sanitizedReason,
                          providerTerminationRequestedAt: now,
                        }
                      : {}),
                  },
                },
                { session }
              );
            } else {
              // Keep CallSession eligible in 'prepared' state for retry reuse or delayed callbacks.
              await CallSession.updateOne(
                { _id: callSession._id, status: 'prepared' },
                {
                  $set: {
                    failureCode,
                    failureReason: sanitizedReason,
                    heartbeatAt: now,
                  },
                },
                { session }
              );
            }

            await CallQueue.findOneAndUpdate(
              {
                _id: claimedQueue._id,
                status: 'dispatching',
                fenceToken: claimedQueue.fenceToken,
                operationId: claimedQueue.operationId,
              },
              {
                $set: {
                  status: nextQueueStatus,
                  attemptCount: nextAttemptNumber,
                  lastAttemptAt: now,
                  nextAttemptAt: retryTime,
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  activeSessionId: closeCyclePermanently ? null : callSession._id,
                  pendingExecutionIdempotencyKey: closeCyclePermanently
                    ? null
                    : logicalIdempotencyKey,
                  lastFailureCode: failureCode,
                  lastFailureReason: sanitizedReason,
                  ...(closeCyclePermanently ? { terminalReason: sanitizedReason } : {}),
                  ...(nextQueueStatus === 'failed' ? { completedAt: now } : {}),
                  updatedBy: actor._id,
                },
                $inc: {
                  fenceToken: 1,
                  ...(closeCyclePermanently ? { logicalAttemptCycle: 1 } : {}),
                },
              },
              { session }
            );

            await recordSanitizedCallingAudit({
              req,
              actor,
              action: 'CALL_EXECUTION_BRIDGE_FAILED',
              resourceType: 'call_session',
              resourceId: callSession._id,
              status: 'failure',
              session,
              details: {
                callQueueId: claimedQueue._id,
                callAttemptId: callAttempt._id,
                correlationId,
                reasonCode: failureCode,
                attemptNumber: nextAttemptNumber,
                resultingQueueStatus: nextQueueStatus,
                reusableCallSessionPreserved: !closeCyclePermanently,
              },
            });
          },
          { requireTransaction: true }
        );
        break;
      } catch (txErr) {
        if (isWriteConflictError(txErr) && txAttempt < 6) {
          await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
          continue;
        }
        throw txErr;
      }
    }

    throw bridgeErr;
  }

  // Phase 3B: Monotonic fenced post-HTTP finalization inside short replica-set transaction.
  if (_testHooks && typeof _testHooks.beforePostHttpFinalize === 'function') {
    await _testHooks.beforePostHttpFinalize({ callSession, callAttempt, claimedQueue, bridgeExecution });
  }

  const responseSeq = Number(bridgeExecution?.sequenceNumber || 1);
  const engineStartedAtVal = bridgeExecution?.engineStartedAt
    ? new Date(bridgeExecution.engineStartedAt)
    : null;
  const parsedStartedAt =
    engineStartedAtVal && !Number.isNaN(engineStartedAtVal.getTime()) ? engineStartedAtVal : null;

  let postTxResult = null;
  for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
    try {
      postTxResult = await runInMongoTransaction(
        async (session) => {
          if (_testHooks && typeof _testHooks.failAfterPythonBeforeFinalize === 'function') {
            await _testHooks.failAfterPythonBeforeFinalize({ session, callSession, claimedQueue });
          }

          const latestSession = await CallSession.findById(callSession._id).session(session);
          const latestQueue = await CallQueue.findById(claimedQueue._id).session(session);
          const latestCampaign = await Campaign.findById(claimedQueue.campaignId)
            .select('status')
            .session(session);
          const latestLead = await Lead.findById(claimedQueue.leadId)
            .select('doNotCall status consentStatus')
            .session(session);

          const concurrentOptOut = Boolean(
            (latestSession && latestSession.optOutDetected === true) ||
              !latestLead ||
              latestLead.doNotCall === true ||
              latestLead.status === 'opted_out' ||
              latestLead.consentStatus === 'opted_out'
          );
          const concurrentSessionClosed = Boolean(
            !latestSession ||
              ['cancelled', 'interrupted', 'failed', 'blocked'].includes(latestSession.status)
          );
          const concurrentCampaignChanged = Boolean(
            !latestCampaign || latestCampaign.status !== 'active'
          );
          const isSameOperationWebhookAdvance = Boolean(
            !concurrentOptOut &&
              !concurrentCampaignChanged &&
              latestSession &&
              String(latestSession._id) === String(callSession._id) &&
              (latestSession.lastWebhookSequence || 0) >= 1 &&
              latestQueue &&
              latestQueue.operationId === claimedQueue.operationId &&
              (latestQueue.recoveryCount || 0) === (claimedQueue.recoveryCount || 0) &&
              (latestQueue.fenceToken === claimedQueue.fenceToken ||
                latestQueue.fenceToken === claimedQueue.fenceToken + 1)
          );

          const fenceBroken = Boolean(
            !isSameOperationWebhookAdvance &&
              (!latestQueue ||
                latestQueue.fenceToken !== claimedQueue.fenceToken ||
                (latestQueue.operationId !== claimedQueue.operationId &&
                  latestQueue.status === 'leased'))
          );

          // Note: if telephonyEventService already processed an early webhook for THIS same
          // callSession & operationId (including terminal/retryable failure webhooks that bumped
          // fenceToken once), preserve its transition cleanly instead of throwing 409.
          const allowedWebhookAdvancedQueue = Boolean(
            latestQueue &&
              latestQueue.operationId === claimedQueue.operationId &&
              (latestQueue.fenceToken === claimedQueue.fenceToken ||
                isSameOperationWebhookAdvance) &&
              ['dispatching', 'prepared', 'completed', 'retry_scheduled', 'failed', 'cancelled'].includes(
                latestQueue.status
              )
          );

          // If opt-out or campaign pause/cancel or stale fence happened while Python ran (and session wasn't completed normally):
          if (
            concurrentOptOut ||
            concurrentCampaignChanged ||
            (concurrentSessionClosed && !isSameOperationWebhookAdvance) ||
            fenceBroken ||
            !allowedWebhookAdvancedQueue
          ) {
            const isCampaignCancelled = Boolean(
              latestCampaign?.status === 'cancelled' || latestQueue?.status === 'cancelled'
            );
            const isCampaignPaused = Boolean(
              !isCampaignCancelled && latestCampaign?.status === 'paused'
            );

            // Preserve newly learned provider identifiers and pending termination intent cleanly,
            // never reviving cancelled/opted-out queues or sessions.
            const alreadyPendingTerm = Boolean(
              latestSession &&
                latestSession.pendingProviderTermination === true &&
                latestSession.providerTerminationStatus !== 'completed'
            );
            const newlyLearnedProviderCall = Boolean(
              latestSession &&
                !latestSession.providerCallId &&
                bridgeExecution?.providerCallId &&
                latestSession.providerTerminationStatus !== 'completed'
            );
            const needPostTerm = Boolean(
              alreadyPendingTerm ||
                (latestSession &&
                  latestSession.providerTerminationStatus !== 'completed' &&
                  (bridgeExecution?.providerCallId ||
                    latestSession.providerCallId ||
                    latestSession.executionMode === 'simulated_fastapi') &&
                  !TERMINAL_TELEPHONY_STATES_SET.has(latestSession.telephonyState))
            );

            if (latestSession) {
              const metaSet = {};
              if (!latestSession.providerCallId && bridgeExecution?.providerCallId) {
                metaSet.providerCallId = bridgeExecution.providerCallId;
                metaSet.telephonyProvider = 'simulated_local_adapter';
              }
              if (!latestSession.engineProcessInstanceId && bridgeExecution?.engineProcessInstanceId) {
                metaSet.engineProcessInstanceId = bridgeExecution.engineProcessInstanceId;
              }
              if (!latestSession.engineStartedAt && parsedStartedAt) {
                metaSet.engineStartedAt = parsedStartedAt;
              }
              if (
                latestSession.status === 'prepared' &&
                !concurrentOptOut &&
                (isCampaignCancelled || isCampaignPaused || fenceBroken)
              ) {
                const preserveHandover = Boolean(
                  latestSession.requiresHumanHandover === true ||
                    latestSession.conversationStage === 'handover' ||
                    latestSession.telephonyState === 'handover'
                );
                const closeStatus = isCampaignCancelled ? 'cancelled' : 'interrupted';
                const closeCode = isCampaignCancelled
                  ? 'CAMPAIGN_CANCELLED'
                  : isCampaignPaused
                    ? 'CAMPAIGN_PAUSED'
                    : CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE;
                metaSet.status = closeStatus;
                metaSet.outcome = closeStatus;
                metaSet.endedAt = latestSession.endedAt || now;
                metaSet.failureCode = latestSession.failureCode || closeCode;
                metaSet.terminalReason =
                  latestSession.terminalReason ||
                  (isCampaignCancelled ? 'campaign_cancelled' : isCampaignPaused ? 'campaign_paused' : closeCode);
                metaSet.pendingTurnId = '';
                metaSet.pendingTurnLeaseToken = '';
                metaSet.pendingTurnLeaseExpiresAt = null;
                metaSet.telephonyState = preserveHandover
                  ? latestSession.telephonyState || 'handover'
                  : latestSession.telephonyState && latestSession.telephonyState !== 'not_applicable'
                    ? 'cancelled'
                    : 'not_applicable';
              }
              if (needPostTerm && (!alreadyPendingTerm || newlyLearnedProviderCall)) {
                metaSet.pendingProviderTermination = true;
                metaSet.providerTerminationStatus = 'pending';
                metaSet.providerTerminationReason =
                  latestSession.providerTerminationReason ||
                  (concurrentOptOut
                    ? 'opted_out'
                    : isCampaignCancelled
                      ? 'campaign_cancelled'
                      : isCampaignPaused
                        ? 'campaign_paused'
                        : 'Concurrent dispatch fence / campaign stop');
                metaSet.providerTerminationRequestedAt =
                  latestSession.providerTerminationRequestedAt || now;
              }
              if (Object.keys(metaSet).length > 0) {
                const updateDoc = { $set: metaSet };
                if (metaSet.status) {
                  updateDoc.$inc = { pendingTurnFenceToken: 1 };
                }
                await CallSession.updateOne({ _id: latestSession._id }, updateDoc, { session });
              }

              if (metaSet.status) {
                await CallAttempt.updateMany(
                  {
                    callSessionId: latestSession._id,
                    status: { $in: ['prepared', 'ringing', 'answered'] },
                  },
                  {
                    $set: {
                      status: metaSet.status,
                      endedAt: now,
                      failureCode: metaSet.failureCode,
                    },
                  },
                  { session }
                );
              }
            }

            if (concurrentOptOut && latestLead && !latestLead.doNotCall) {
              await propagateLeadOptOutInTx({
                leadId: latestLead._id,
                reason: 'Concurrent opt-out detected during async dispatch finalization',
                source: 'async_dispatch_finalize',
                actor,
                req,
                now,
                session,
              });
            } else if (
              latestQueue &&
              latestQueue.status === 'dispatching' &&
              latestQueue.fenceToken === claimedQueue.fenceToken
            ) {
              let closeSt = 'retry_scheduled';
              if (concurrentOptOut || isCampaignCancelled) {
                closeSt = 'cancelled';
              } else if (needPostTerm) {
                closeSt = 'prepared';
              } else if (Math.max(latestQueue.attemptCount || 0, nextAttemptNumber) >= latestQueue.maxAttempts) {
                closeSt = 'failed';
              }
              await CallQueue.updateOne(
                { _id: latestQueue._id, status: 'dispatching', fenceToken: claimedQueue.fenceToken },
                {
                  $set: {
                    status: closeSt,
                    attemptCount: Math.max(latestQueue.attemptCount || 0, nextAttemptNumber),
                    lastAttemptAt: latestQueue.lastAttemptAt || now,
                    leaseToken: null,
                    workerId: null,
                    leaseExpiresAt: null,
                    lastFailureCode: concurrentOptOut
                      ? CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
                      : isCampaignCancelled
                        ? 'CAMPAIGN_CANCELLED'
                        : isCampaignPaused
                          ? 'CAMPAIGN_PAUSED'
                          : CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
                    ...(closeSt === 'cancelled' || closeSt === 'failed' ? { completedAt: now } : {}),
                    ...(needPostTerm
                      ? {}
                      : { activeSessionId: null, pendingExecutionIdempotencyKey: null }),
                  },
                  $inc: { fenceToken: 1 },
                },
                { session }
              );
            }

            return {
              abortedConflict: true,
              errorCode: concurrentOptOut
                ? CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
                : concurrentCampaignChanged
                  ? CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE
                  : CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE,
              errorStatus: 409,
              errorMessage: concurrentOptOut
                ? 'Dispatch halted: Lead opted out during simulated call initiation.'
                : concurrentCampaignChanged
                  ? 'Dispatch halted: Campaign became inactive during simulated call initiation.'
                  : 'Lease ownership lost or superseded before dispatch could finalize.',
              terminationTargets: needPostTerm
                ? [
                    {
                      callSessionId: String(latestSession._id),
                      reason: concurrentOptOut
                        ? 'opted_out'
                        : isCampaignPaused
                          ? 'campaign_paused'
                          : 'cancelled',
                    },
                  ]
                : [],
            };
          }

          // Safe monotonic CallSession update: never overwrite newer webhook states or handover/opt-out.
          const sessionSet = {
            idempotentReplayFromEngine: Boolean(bridgeExecution.idempotentReplay),
            heartbeatAt: now,
          };
          if (!latestSession.providerCallId && bridgeExecution.providerCallId) {
            sessionSet.providerCallId = bridgeExecution.providerCallId;
            sessionSet.telephonyProvider = 'simulated_local_adapter';
          }
          if (!latestSession.engineProcessInstanceId && bridgeExecution.engineProcessInstanceId) {
            sessionSet.engineProcessInstanceId = bridgeExecution.engineProcessInstanceId;
          }
          if (!latestSession.engineStartedAt && parsedStartedAt) {
            sessionSet.engineStartedAt = parsedStartedAt;
          }

          const canAdvanceStateFromHttp =
            latestSession.status === 'prepared' &&
            (latestSession.lastWebhookSequence || 0) === 0 &&
            !latestSession.requiresHumanHandover &&
            !latestSession.optOutDetected &&
            !TERMINAL_TELEPHONY_STATES_SET.has(latestSession.telephonyState);

          if (canAdvanceStateFromHttp) {
            const mappedState =
              bridgeExecution.lifecycleState === 'terminated'
                ? 'completed'
                : bridgeExecution.lifecycleState;
            sessionSet.telephonyState = mappedState;
            sessionSet.simulatedLifecycleState = bridgeExecution.lifecycleState;
          }

          const updatedSession = await CallSession.findOneAndUpdate(
            { _id: latestSession._id },
            { $set: sessionSet },
            { new: true, session }
          );

          // Safe CallQueue update: preserve any transition already made by an early webhook.
          let updatedQueue = latestQueue;
          if (latestQueue.status === 'dispatching') {
            updatedQueue = await CallQueue.findOneAndUpdate(
              {
                _id: latestQueue._id,
                status: 'dispatching',
                fenceToken: claimedQueue.fenceToken,
                operationId: claimedQueue.operationId,
              },
              {
                $set: {
                  status: 'prepared',
                  attemptCount: Math.max(latestQueue.attemptCount || 0, nextAttemptNumber),
                  lastAttemptAt: now,
                  activeSessionId: updatedSession._id,
                  pendingExecutionIdempotencyKey: logicalIdempotencyKey,
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  updatedBy: actor._id,
                },
              },
              { new: true, session }
            );
          } else if (latestQueue.status === 'prepared') {
            updatedQueue = await CallQueue.findOneAndUpdate(
              {
                _id: latestQueue._id,
                status: 'prepared',
                activeSessionId: updatedSession._id,
              },
              {
                $set: {
                  attemptCount: Math.max(latestQueue.attemptCount || 0, nextAttemptNumber),
                  lastAttemptAt: latestQueue.lastAttemptAt || now,
                  updatedBy: actor._id,
                },
              },
              { new: true, session }
            );
          } else if (TERMINAL_QUEUE_STATUSES_SET.has(latestQueue.status) || latestQueue.status === 'retry_scheduled') {
            // Early terminal webhook already closed/scheduled the attempt; preserve its state & cycle.
            updatedQueue = await CallQueue.findOneAndUpdate(
              { _id: latestQueue._id },
              {
                $set: {
                  attemptCount: Math.max(latestQueue.attemptCount || 0, nextAttemptNumber),
                  lastAttemptAt: latestQueue.lastAttemptAt || now,
                },
              },
              { new: true, session }
            );
          }

          let updatedAttempt = await CallAttempt.findById(callAttempt._id).session(session);
          if (updatedAttempt) {
            const attemptPatch = {};
            if (!updatedAttempt.providerCallId && bridgeExecution.providerCallId) {
              attemptPatch.providerCallId = bridgeExecution.providerCallId;
            }
            if (!updatedAttempt.providerName) {
              attemptPatch.providerName = 'simulated_local_adapter';
            }
            if (Boolean(bridgeExecution.idempotentReplay) && !updatedAttempt.idempotentReplayFromEngine) {
              attemptPatch.idempotentReplayFromEngine = true;
            }
            if (Object.keys(attemptPatch).length > 0) {
              updatedAttempt = await CallAttempt.findOneAndUpdate(
                { _id: callAttempt._id },
                { $set: attemptPatch },
                { new: true, session }
              );
            }
          }

          await recordSanitizedCallingAudit({
            req,
            actor,
            action: 'CALL_DISPATCH_ASYNC_INITIATED',
            resourceType: 'call_session',
            resourceId: updatedSession._id,
            status: 'success',
            session,
            details: {
              callQueueId: updatedQueue._id,
              callAttemptId: updatedAttempt._id,
              campaignId: gate.campaign._id,
              leadId: gate.lead._id,
              agentId: gate.agent._id,
              agentVersion: gate.agentVersionDoc.version,
              attemptNumber: nextAttemptNumber,
              correlationId,
              logicalIdempotencyKey,
              maskedMobile: gate.maskedMobile,
              executionMode: 'simulated_fastapi',
              dispatchMode: 'async_webhook',
              providerCallId: updatedSession.providerCallId || bridgeExecution.providerCallId,
              existingCallReused: Boolean(bridgeExecution.existingCallReused),
              callbackDelivered: bridgeExecution.callbackDelivered ?? null,
              telephonyState: updatedSession.telephonyState,
              isSimulated: true,
              liveCallingEnabled: LIVE_CALLING_ENABLED,
              recordingEnabled: RECORDING_ENABLED,
            },
          });

          return {
            abortedConflict: false,
            queueItem: updatedQueue,
            callSession: updatedSession,
            callAttempt: updatedAttempt,
          };
        },
        { requireTransaction: true }
      );
      break;
    } catch (txErr) {
      if (isWriteConflictError(txErr) && txAttempt < 6) {
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
        continue;
      }
      throw txErr;
    }
  }

  if (postTxResult.abortedConflict) {
    if (postTxResult.terminationTargets && postTxResult.terminationTargets.length > 0) {
      await flushPendingProviderTerminations({
        terminationTargets: postTxResult.terminationTargets,
        bridgeService,
        ...(hasExplicitNow ? { now } : {}),
        req,
        actor,
      });
    }
    throw new CallingError(postTxResult.errorMessage, {
      statusCode: postTxResult.errorStatus,
      code: postTxResult.errorCode,
    });
  }

  return {
    idempotentReplay: false,
    correlationId,
    queueItem: postTxResult.queueItem,
    callSession: postTxResult.callSession,
    callAttempt: postTxResult.callAttempt,
    simulationResult: bridgeExecution,
  };
}

/**
 * Re-validates the complete pre-dial compliance gate immediately before dispatch and
 * atomically prepares a non-live CallSession + CallAttempt while keeping recording/live calling off.
 */
async function prepareCallDispatch({
  actor,
  payload,
  now: rawNow = null,
  req = null,
  injectFailureBeforeFinalize = null,
  bridgeService = aiEngineBridgeService,
  dispatchRequestHash = '',
  _testHooks = null,
}) {
  const hasExplicitNow = rawNow instanceof Date;
  const now = hasExplicitNow ? rawNow : new Date();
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

  const isAsyncWebhook =
    input.mode === 'simulated_fastapi' && input.dispatchMode === 'async_webhook';
  let effectiveCallbackUrl = '';
  if (isAsyncWebhook) {
    effectiveCallbackUrl = resolveRequiredCallbackUrlOrThrow(input.callbackUrl);
  }

  const existingSession = await CallSession.findOne({
    dispatchIdempotencyKey: input.dispatchIdempotencyKey,
  });
  if (existingSession) {
    if (
      String(existingSession.callQueueId) !== String(input.callQueueId) ||
      (existingSession.dispatchRequestHash &&
        dispatchRequestHash &&
        existingSession.dispatchRequestHash !== dispatchRequestHash)
    ) {
      throw new CallingError('dispatchIdempotencyKey already belongs to a different calling request.', {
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

  if (isAsyncWebhook) {
    return prepareAsyncWebhookCallDispatch({
      actor,
      input,
      ...(hasExplicitNow ? { now } : {}),
      req,
      injectFailureBeforeFinalize,
      bridgeService,
      effectiveCallbackUrl,
      dispatchRequestHash,
      _testHooks,
    });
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
 * Orchestrates controlled queue dispatch (`POST /api/calls/queue/dispatch-next`) with:
 * - Admin + calls:dispatch RBAC & explicit fail-closed safety locks
 * - Explicit callback URL validation BEFORE leasing when mode === 'simulated_fastapi'
 * - Deterministic dispatchIdempotencyKey protection (using OperationIdempotency unique index,
 *   treating workerId as operational metadata)
 * - Transactional active-campaign lease acquisition + Gate #2 + async_webhook orchestration
 */
async function dispatchNextQueuedCall({
  actor,
  payload,
  now: rawNow = null,
  req = null,
  bridgeService = aiEngineBridgeService,
  _testHooks = null,
} = {}) {
  const hasExplicitNow = rawNow instanceof Date;
  const now = hasExplicitNow ? rawNow : new Date();
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_DISPATCH_NEXT' });

  const input = parseOrThrow(dispatchNextQueueSchema, payload);

  if (input.mode === 'live' || LIVE_CALLING_ENABLED) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_DISPATCH_BLOCKED_LIVE_DISABLED',
      resourceType: 'call_queue',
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

  let effectiveCallbackUrl = '';
  if (input.mode === 'simulated_fastapi') {
    effectiveCallbackUrl = resolveRequiredCallbackUrlOrThrow(input.callbackUrl);
  }

  // Deterministic request hash covering dispatch-affecting inputs; workerId is operational metadata.
  const dispatchRequestHash = computePayloadHash({
    campaignId: input.campaignId ? String(input.campaignId) : null,
    mode: input.mode,
    leaseDurationMs: input.leaseDurationMs,
    simulationFailureMode: input.simulationFailureMode,
    callbackUrl: effectiveCallbackUrl || null,
    policy: input.policy || null,
  });

  const idemStorageKey = crypto
    .createHash('sha256')
    .update(`call_dispatch_next:${input.dispatchIdempotencyKey}`)
    .digest('hex');
  const idemOperationId = createOperationId('dispn');
  const ownerToken = createOperationId('own');

  let claimedIdempotency = false;
  try {
    await OperationIdempotency.create({
      idempotencyKey: idemStorageKey,
      scope: 'call_dispatch_next',
      payloadHash: dispatchRequestHash,
      operationId: idemOperationId,
      targetResourceType: 'call_queue',
      targetResourceId: input.campaignId ? String(input.campaignId) : null,
      ownerToken,
      leaseExpiresAt: new Date(Date.now() + 60000),
      status: 'in_progress',
      createdBy: actor._id,
    });
    claimedIdempotency = true;
  } catch (err) {
    if (!err || err.code !== 11000) {
      throw err;
    }

    let existingIdem = await OperationIdempotency.findOne({ idempotencyKey: idemStorageKey }).lean();
    if (!existingIdem) {
      throw err;
    }
    if (existingIdem.payloadHash !== dispatchRequestHash) {
      throw new CallingError(
        'dispatchIdempotencyKey already used with different dispatch parameters.',
        {
          statusCode: 409,
          code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
        }
      );
    }

    const pollDeadline = Date.now() + 4500;
    while (existingIdem && existingIdem.status === 'in_progress' && Date.now() < pollDeadline) {
      await new Promise((r) => setTimeout(r, 35));
      existingIdem = await OperationIdempotency.findOne({ idempotencyKey: idemStorageKey }).lean();
    }

    if (!existingIdem || existingIdem.status === 'in_progress') {
      throw new CallingError(
        'Concurrent dispatch with the same dispatchIdempotencyKey is currently in progress.',
        {
          statusCode: 409,
          code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
        }
      );
    }

    if (existingIdem.status === 'completed' && existingIdem.responseSnapshot) {
      return sanitizeCallingHttpPayload({
        ...existingIdem.responseSnapshot,
        idempotentReplay: true,
      });
    }

    throw new CallingError(
      existingIdem.errorMessage || 'Previous dispatch attempt failed for this dispatchIdempotencyKey.',
      {
        statusCode: existingIdem.responseStatusCode || 500,
        code: existingIdem.errorCode || CALLING_COMPLIANCE_ERRORS.AI_ENGINE_EXECUTION_FAILED,
      }
    );
  }

  try {
    const lease = await acquireCallQueueLease({
      actor,
      now,
      req,
      payload: {
        ...(input.campaignId ? { campaignId: input.campaignId } : {}),
        workerId: input.workerId,
        leaseDurationMs: input.leaseDurationMs,
      },
      _testHooks,
    });

    if (!lease.acquired) {
      const emptyResponse = {
        acquired: false,
        idempotentReplay: false,
        queueItem: null,
        callSession: null,
        callAttempt: null,
      };
      await OperationIdempotency.updateOne(
        { idempotencyKey: idemStorageKey, ownerToken },
        {
          $set: {
            status: 'completed',
            responseStatusCode: 200,
            responseSnapshot: emptyResponse,
          },
        }
      );
      return emptyResponse;
    }

    const prepRes = await prepareCallDispatch({
      actor,
      ...(hasExplicitNow ? { now } : {}),
      req,
      bridgeService,
      dispatchRequestHash,
      _testHooks,
      payload: {
        callQueueId: String(lease.queueItem._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: input.dispatchIdempotencyKey,
        mode: input.mode,
        dispatchMode: input.mode === 'simulated_fastapi' ? 'async_webhook' : 'sync_legacy',
        ...(effectiveCallbackUrl ? { callbackUrl: effectiveCallbackUrl } : {}),
        ...(input.correlationId ? { correlationId: input.correlationId } : {}),
        simulationFailureMode: input.simulationFailureMode,
        terminateAfterSimulatedGreeting: false,
        ...(input.policy ? { policy: input.policy } : {}),
      },
    });

    const sanitizedResponse = sanitizeCallingHttpPayload({
      acquired: true,
      idempotentReplay: Boolean(prepRes.idempotentReplay),
      correlationId: prepRes.correlationId,
      queueItem: prepRes.queueItem,
      callSession: prepRes.callSession,
      callAttempt: prepRes.callAttempt,
    });

    await OperationIdempotency.updateOne(
      { idempotencyKey: idemStorageKey, ownerToken },
      {
        $set: {
          status: 'completed',
          targetResourceType: 'call_session',
          targetResourceId: String(prepRes.callSession?._id || lease.queueItem._id),
          responseStatusCode: 200,
          responseSnapshot: sanitizedResponse,
        },
      }
    );

    return sanitizedResponse;
  } catch (err) {
    if (claimedIdempotency) {
      await OperationIdempotency.updateOne(
        { idempotencyKey: idemStorageKey, ownerToken },
        {
          $set: {
            status: 'failed',
            responseStatusCode: err?.statusCode || 500,
            errorCode: err?.code || CALLING_COMPLIANCE_ERRORS.AI_ENGINE_EXECUTION_FAILED,
            errorMessage: redactPiiFromText(err?.message || 'Queue dispatch failed.').slice(0, 300),
          },
        }
      ).catch(() => {});
    }
    throw err;
  }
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

  const unresolvedTermination = await findUnresolvedProviderTerminationSession({
    callQueueId: current._id,
    leadId: current.leadId,
  });
  if (unresolvedTermination) {
    throw new CallingError(
      `Cannot schedule retry while prior provider call termination is ${unresolvedTermination.providerTerminationStatus || 'pending'}.`,
      {
        statusCode: 409,
        code: CALLING_COMPLIANCE_ERRORS.UNRESOLVED_PROVIDER_TERMINATION,
      }
    );
  }

  const campaign = await Campaign.findById(current.campaignId).select('status').lean();
  if (campaign && campaign.status === 'cancelled') {
    throw new CallingError('Cannot schedule retry for a cancelled campaign.', {
      statusCode: 409,
      code: CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE,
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
async function recoverStaleQueueOperations({
  actor = null,
  payload = {},
  now = new Date(),
  req = null,
  skipAuth = false,
} = {}) {
  if (!skipAuth) {
    await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_RECOVER' });
  }
  const input = parseOrThrow(recoverLeasesSchema, payload);
  await ensureTransactionSupportOrThrow();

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
  const pendingTerminationTargets = [];
  let recoveredSessionCount = 0;

  for (const candidate of staleCandidates) {
    let txOutcome = null;
    for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
      try {
        txOutcome = await runInMongoTransaction(
          async (session) => {
            const unresolvedTermination = await findUnresolvedProviderTerminationSession({
              callQueueId: candidate._id,
              leadId: candidate.leadId,
              session,
            });
            if (unresolvedTermination) {
              return { skipped: true };
            }

            const candidateCampaign = await Campaign.findById(candidate.campaignId)
              .select('status')
              .session(session)
              .lean();
            const campaignCancelled = Boolean(
              !candidateCampaign || candidateCampaign.status === 'cancelled'
            );

            // Sequential queries inside TX (no Promise.all sharing session)
            const latestAttemptDoc = await CallAttempt.findOne({ callQueueId: candidate._id })
              .sort({ attemptNumber: -1 })
              .select('attemptNumber')
              .session(session)
              .lean();
            const latestSessionDoc = await CallSession.findOne({ callQueueId: candidate._id })
              .sort({ attemptNumber: -1 })
              .select('attemptNumber')
              .session(session)
              .lean();

            const reconciledAttemptCount = Math.max(
              candidate.attemptCount || 0,
              latestAttemptDoc?.attemptNumber || 0,
              latestSessionDoc?.attemptNumber || 0
            );

            // Detect any orphaned 'prepared' simulated_fastapi session requiring provider termination
            let openSimSession = null;
            if (candidate.operationId) {
              const openSessions = await CallSession.find({
                callQueueId: candidate._id,
                operationId: candidate.operationId,
                fenceToken: candidate.fenceToken,
                status: 'prepared',
              })
                .session(session);
              openSimSession =
                openSessions.find(
                  (sess) =>
                    isSimulatedFastApiProviderSession(sess) &&
                    sess.providerTerminationStatus !== 'completed' &&
                    sess.providerTerminationStatus !== 'lost_on_restart'
                ) || null;
            }

            const requiresProviderTermination = Boolean(openSimSession);
            const exhausted = reconciledAttemptCount >= candidate.maxAttempts;
            const nextStatus = campaignCancelled
              ? 'cancelled'
              : requiresProviderTermination
                ? 'prepared'
                : exhausted
                  ? 'failed'
                  : 'retry_scheduled';

            const queueSet = {
              status: nextStatus,
              attemptCount: reconciledAttemptCount,
              leaseToken: null,
              workerId: null,
              leaseExpiresAt: null,
              lastFailureCode: campaignCancelled
                ? 'CAMPAIGN_CANCELLED'
                : 'INTERRUPTED_LEASE_RECOVERED',
              lastFailureReason: campaignCancelled
                ? 'Expired queue lease cancelled because campaign is cancelled.'
                : 'Expired calling queue lease safely recovered.',
              updatedBy: actor?._id || candidate.updatedBy || null,
            };

            if (campaignCancelled) {
              queueSet.cancelledReason =
                'Expired queue lease cancelled because campaign is cancelled.';
              queueSet.terminalReason = 'Campaign cancelled';
              queueSet.completedAt = now;
              if (!requiresProviderTermination) {
                queueSet.activeSessionId = null;
                queueSet.pendingExecutionIdempotencyKey = null;
              }
            } else if (requiresProviderTermination) {
              queueSet.activeSessionId = openSimSession._id;
            } else if (exhausted) {
              queueSet.completedAt = now;
            } else {
              queueSet.nextAttemptAt = new Date(
                now.getTime() + (candidate.cooldownMinutes || 60) * 60 * 1000
              );
            }

            const claimedRecovery = await CallQueue.findOneAndUpdate(
              {
                _id: candidate._id,
                status: { $in: ['leased', 'dispatching'] },
                fenceToken: candidate.fenceToken,
                leaseExpiresAt: { $lte: now },
              },
              {
                $set: queueSet,
                $inc: {
                  fenceToken: 1,
                  recoveryCount: 1,
                },
              },
              { new: true, session }
            );

            if (!claimedRecovery) {
              return { skipped: true };
            }

            const localTerminationTargets = [];
            let localClosedSessionCount = 0;
            if (candidate.operationId) {
              const openSessList = await CallSession.find({
                callQueueId: candidate._id,
                operationId: candidate.operationId,
                fenceToken: candidate.fenceToken,
                status: 'prepared',
              }).session(session);

              for (const openSess of openSessList) {
                const needTerm = Boolean(
                  isSimulatedFastApiProviderSession(openSess) &&
                    openSess.providerTerminationStatus !== 'completed' &&
                    openSess.providerTerminationStatus !== 'lost_on_restart'
                );
                const closeStatus = campaignCancelled ? 'cancelled' : 'interrupted';
                const termReason = campaignCancelled
                  ? 'campaign_cancelled'
                  : 'stale_lease_recovered';

                const sessSet = {
                  status: closeStatus,
                  outcome: closeStatus,
                  failureCode: campaignCancelled
                    ? 'CAMPAIGN_CANCELLED'
                    : 'INTERRUPTED_LEASE_RECOVERED',
                  failureReason: 'Orphaned session closed during lease recovery.',
                  terminalReason: termReason,
                  endedAt: openSess.endedAt || now,
                  pendingTurnId: '',
                  pendingTurnLeaseToken: '',
                  pendingTurnLeaseExpiresAt: null,
                  telephonyState:
                    openSess.telephonyState && openSess.telephonyState !== 'not_applicable'
                      ? 'cancelled'
                      : 'not_applicable',
                };

                if (
                  needTerm &&
                  openSess.providerTerminationStatus !== 'pending' &&
                  openSess.providerTerminationStatus !== 'failed'
                ) {
                  sessSet.pendingProviderTermination = true;
                  sessSet.providerTerminationStatus = 'pending';
                  sessSet.providerTerminationReason = termReason;
                  sessSet.providerTerminationRequestedAt =
                    openSess.providerTerminationRequestedAt || now;
                }

                await CallSession.updateOne(
                  { _id: openSess._id, status: 'prepared' },
                  { $set: sessSet, $inc: { pendingTurnFenceToken: 1 } },
                  { session }
                );
                localClosedSessionCount += 1;

                if (needTerm) {
                  localTerminationTargets.push({
                    callSessionId: String(openSess._id),
                    reason: termReason,
                  });
                }
              }

              await CallAttempt.updateMany(
                {
                  callQueueId: candidate._id,
                  operationId: candidate.operationId,
                  fenceToken: candidate.fenceToken,
                  status: 'prepared',
                },
                {
                  $set: {
                    status: campaignCancelled ? 'cancelled' : 'interrupted',
                    failureCode: campaignCancelled
                      ? 'CAMPAIGN_CANCELLED'
                      : 'INTERRUPTED_LEASE_RECOVERED',
                    failureReason: 'Orphaned attempt closed during lease recovery.',
                    endedAt: now,
                  },
                },
                { session }
              );
            }

            await recordSanitizedCallingAudit({
              req,
              actor,
              action: 'CALL_QUEUE_LEASE_RECOVERED',
              resourceType: 'call_queue',
              resourceId: claimedRecovery._id,
              status: 'success',
              session,
              details: {
                previousFenceToken: candidate.fenceToken,
                newFenceToken: claimedRecovery.fenceToken,
                attemptCount: reconciledAttemptCount,
                resultingStatus: claimedRecovery.status,
                pendingProviderTermination: localTerminationTargets.length > 0,
              },
            });

            return {
              skipped: false,
              claimedRecovery,
              closedSessionCount: localClosedSessionCount,
              terminationTargets: localTerminationTargets,
            };
          },
          { requireTransaction: true }
        );
        break;
      } catch (txErr) {
        if (isWriteConflictError(txErr) && txAttempt < 6) {
          await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
          continue;
        }
        throw txErr;
      }
    }

    if (txOutcome && !txOutcome.skipped && txOutcome.claimedRecovery) {
      recovered.push(txOutcome.claimedRecovery);
      recoveredSessionCount += txOutcome.closedSessionCount || 0;
      if (Array.isArray(txOutcome.terminationTargets)) {
        pendingTerminationTargets.push(...txOutcome.terminationTargets);
      }
    }
  }

  safeCallingLogger.info('Recovered stale calling queue leases', {
    recoveredCount: recovered.length,
    pendingTerminationTargetsCount: pendingTerminationTargets.length,
  });

  return {
    recoveredCount: recovered.length,
    recoveredSessionCount,
    recoveredItems: recovered,
    pendingTerminationTargets,
  };
}

/**
 * Centralized transactional Lead opt-out / Do-Not-Call propagation helper.
 * Executes inside an active MongoDB replica-set transaction and atomically updates:
 * 1) Lead DNC/status/consentStatus
 * 2) All non-terminal CallQueue rows across campaigns (including 'prepared'), incrementing fenceToken
 * 3) All open CallSession ('prepared') & open CallAttempt rows (preserving handover flags where set),
 *    persisting durable pendingProviderTermination intent for post-commit provider termination
 * 4) Sanitized audit records (idempotent when auditIdempotencyKey is provided).
 */
async function propagateLeadOptOutInTx({
  leadId,
  reason = '',
  source = 'lead_opt_out',
  actor = null,
  req = null,
  now = new Date(),
  session,
  sourceCallSessionId = null,
  sourceCallSessionAlreadyHandled = false,
  auditIdempotencyKey = '',
  skipLeadUpdate = false,
  skipQueueCancel = false,
  _testHooks = null,
} = {}) {
  if (LIVE_CALLING_ENABLED || RECORDING_ENABLED) {
    throw new CallingError('Unsafe live calling or recording runtime flag enabled.', {
      statusCode: 503,
      code: CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED,
    });
  }

  if (!session) {
    throw new CallingError('propagateLeadOptOutInTx requires an active MongoDB transaction session.', {
      statusCode: 500,
      code: 'TRANSACTION_SESSION_REQUIRED',
    });
  }

  const mongoose = require('mongoose');
  if (!leadId || !mongoose.isValidObjectId(leadId)) {
    throw new CallingError('Invalid leadId.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const existingLead = await Lead.findById(leadId).session(session);
  if (!existingLead) {
    throw new CallingError('Lead not found.', {
      statusCode: 404,
      code: CALLING_COMPLIANCE_ERRORS.LEAD_NOT_FOUND,
    });
  }

  const alreadyOptedOutBefore = Boolean(
    existingLead.doNotCall === true &&
      existingLead.status === 'opted_out' &&
      existingLead.consentStatus === 'opted_out'
  );

  const sanitizedReason = redactPiiFromText(reason || '').trim().slice(0, 300);
  const effectiveReason = sanitizedReason || existingLead.optOutReason || 'Opted out / marked Do-Not-Call';

  if (_testHooks && _testHooks.failAtStep === 'lead_opt_out') {
    throw new Error('Injected partial failure before Lead opt-out update.');
  }

  let updatedLead = existingLead;
  if (!skipLeadUpdate) {
    const leadSet = {
      doNotCall: true,
      status: 'opted_out',
      consentStatus: 'opted_out',
      optedOutAt: existingLead.optedOutAt || now,
      ...(sanitizedReason
        ? { optOutReason: sanitizedReason }
        : existingLead.optOutReason
          ? {}
          : { optOutReason: effectiveReason }),
      ...(actor && actor._id ? { updatedBy: actor._id } : {}),
    };

    updatedLead = await Lead.findOneAndUpdate(
      { _id: existingLead._id },
      { $set: leadSet },
      { new: true, session }
    );
  }

  if (_testHooks && _testHooks.failAtStep === 'queue_cancel') {
    throw new Error('Injected partial failure before CallQueue cancellation.');
  }

  const cancellableQueueStatuses = [...CallQueue.ACTIVE_QUEUE_STATUSES];
  let cancelledQueueCount = 0;
  if (!skipQueueCancel) {
    const queueResult = await CallQueue.updateMany(
      {
        leadId: existingLead._id,
        status: { $in: cancellableQueueStatuses },
      },
      {
        $set: {
          status: 'cancelled',
          leaseToken: null,
          workerId: null,
          operationId: null,
          leaseExpiresAt: null,
          activeSessionId: null,
          pendingExecutionIdempotencyKey: null,
          cancelledReason: effectiveReason,
          terminalReason: effectiveReason,
          completedAt: now,
          updatedBy: actor?._id || null,
        },
        $inc: { fenceToken: 1 },
      },
      { session }
    );
    cancelledQueueCount = queueResult.modifiedCount || 0;
  }

  // Close all open ('prepared') CallSessions for this Lead except the caller-handled source session
  const openSessionFilter = {
    leadId: existingLead._id,
    status: 'prepared',
  };
  if (sourceCallSessionAlreadyHandled && sourceCallSessionId) {
    openSessionFilter._id = { $ne: sourceCallSessionId };
  }

  const openSessions = await CallSession.find(openSessionFilter).session(session);
  const cancelledSessionIds = [];
  const terminationTargets = [];

  for (const openSess of openSessions) {
    const preserveHandover = Boolean(
      openSess.requiresHumanHandover === true ||
        openSess.conversationStage === 'handover' ||
        openSess.telephonyState === 'handover'
    );

    let nextTelephonyState = openSess.telephonyState || 'not_applicable';
    if (!preserveHandover && openSess.telephonyState && openSess.telephonyState !== 'not_applicable') {
      nextTelephonyState = 'opted_out';
    }

    const needsProviderTermination = Boolean(
      (openSess.executionMode === 'simulated_fastapi' ||
        openSess.providerCallId ||
        (openSess.telephonyState && openSess.telephonyState !== 'not_applicable')) &&
        openSess.providerTerminationStatus !== 'completed'
    );

    const sessionUpdateSet = {
      status: 'cancelled',
      outcome: 'cancelled',
      endedAt: openSess.endedAt || now,
      optOutDetected: true,
      conversationStage: 'opted_out',
      telephonyState: nextTelephonyState,
      pendingTurnId: '',
      pendingTurnLeaseToken: '',
      pendingTurnLeaseExpiresAt: null,
      ...(openSess.failureCode ? {} : { failureCode: CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT }),
      ...(openSess.failureReason ? {} : { failureReason: effectiveReason }),
      ...(needsProviderTermination
        ? {
            pendingProviderTermination: true,
            providerTerminationStatus: 'pending',
            providerTerminationReason: effectiveReason,
            providerTerminationRequestedAt: openSess.providerTerminationRequestedAt || now,
          }
        : {}),
    };

    const closedSession = await CallSession.findOneAndUpdate(
      { _id: openSess._id, status: 'prepared' },
      {
        $set: sessionUpdateSet,
        $inc: { pendingTurnFenceToken: 1 },
      },
      { new: true, runValidators: true, session }
    );

    if (closedSession) {
      cancelledSessionIds.push(closedSession._id);
      await CallAttempt.updateMany(
        {
          callSessionId: closedSession._id,
          status: { $in: ['prepared', 'ringing', 'answered'] },
        },
        {
          $set: {
            status: 'cancelled',
            endedAt: now,
            failureCode: CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
            failureReason: effectiveReason,
          },
        },
        { session }
      );

      if (needsProviderTermination) {
        terminationTargets.push({
          callSessionId: String(closedSession._id),
          reason: 'opted_out',
        });
      }
    }
  }

  if (cancelledQueueCount > 0 || cancelledSessionIds.length > 0) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action: 'CALL_QUEUE_CANCELLED_OPT_OUT',
      resourceType: 'lead',
      resourceId: existingLead._id,
      status: 'success',
      details: {
        leadId: existingLead._id,
        source,
        cancelledCount: cancelledQueueCount,
        cancelledSessionCount: cancelledSessionIds.length,
        reasonCode: CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT,
      },
      session,
      auditIdempotencyKey,
    });
  }

  return {
    lead: updatedLead,
    alreadyOptedOut: alreadyOptedOutBefore,
    cancelledQueueCount,
    cancelledSessionIds,
    terminationTargets,
    effectiveReason,
  };
}

/**
 * Executes pending provider termination HTTP calls strictly AFTER transaction commit.
 * Never throws; persists recoverable 'completed' or 'failed' status safely on each CallSession.
 */
function computeTerminationBackoffMs(nextAttemptCount, recoveryConfig) {
  const exponent = Math.max(0, Number(nextAttemptCount || 1) - 1);
  return Math.min(
    recoveryConfig.maxBackoffMs,
    recoveryConfig.baseBackoffMs * Math.pow(2, exponent)
  );
}

/**
 * Verifies whether a 404 from /terminate proves an in-memory simulated Python process restart.
 * Strictly forbids timestamp inference when stored engineProcessInstanceId is missing, and fails
 * closed in multi_instance_unproven topology or for non-simulated/external provider sessions.
 */
async function probeRestartProofOn404({
  claimedSession,
  bridgeService,
  recoveryConfig,
}) {
  if (!isSimulatedFastApiProviderSession(claimedSession)) {
    return { provenRestart: false, reason: 'NON_SIMULATED_PROVIDER' };
  }
  if (recoveryConfig.topologyMode !== 'single_instance') {
    return { provenRestart: false, reason: 'TOPOLOGY_UNPROVEN' };
  }
  const storedEngineId = String(claimedSession.engineProcessInstanceId || '').trim();
  if (!storedEngineId) {
    return { provenRestart: false, reason: 'MISSING_STORED_ENGINE_INSTANCE_ID' };
  }
  if (!bridgeService || typeof bridgeService.fetchCallStatusBySession !== 'function') {
    return { provenRestart: false, reason: 'STATUS_PROBE_UNAVAILABLE' };
  }

  try {
    const statusRes = await bridgeService.fetchCallStatusBySession(String(claimedSession._id));
    // If call unexpectedly still exists, do not invent restart
    if (statusRes && statusRes.data) {
      return { provenRestart: false, reason: 'CALL_PRESENT_ON_STATUS_PROBE' };
    }
    return { provenRestart: false, reason: 'STATUS_PROBE_INCONCLUSIVE' };
  } catch (probeErr) {
    const probeEngineId = String(probeErr?.details?.engineProcessInstanceId || '').trim();
    if (
      probeErr?.statusCode === 404 &&
      probeErr?.code === 'SIMULATED_CALL_NOT_FOUND' &&
      probeEngineId &&
      probeEngineId !== storedEngineId
    ) {
      return {
        provenRestart: true,
        lostEngineInstanceId: probeEngineId,
        reason: 'ENGINE_PROCESS_INSTANCE_MISMATCH',
      };
    }
    return { provenRestart: false, reason: 'SAME_ENGINE_OR_PROBE_FAILED' };
  }
}

/**
 * Executes pending provider termination HTTP calls strictly AFTER transaction commit.
 * Uses separated claim ownership (terminationClaimToken / terminationClaimedUntil) + pre-HTTP TTL checks,
 * strictly outside MongoDB TXs, providing at-least-once HTTP delivery + at-most-once DB reconciliation.
 */
async function flushPendingProviderTerminations({
  terminationTargets = [],
  bridgeService = aiEngineBridgeService,
  now = null,
  req = null,
  actor = null,
  workerId = 'calling-termination-flush',
  respectBackoff = false,
  includeExhausted = false,
  _testHooks = null,
} = {}) {
  const recoveryConfig = getTerminationRecoveryConfig();
  const effectiveWorkerId = String(workerId || 'calling-termination-flush').slice(0, 128);
  const resolveNow = () =>
    typeof _testHooks?.getNow === 'function'
      ? _testHooks.getNow()
      : now instanceof Date
        ? now
        : new Date();

  const results = [];
  const seen = new Set();

  for (const target of terminationTargets || []) {
    const callSessionId = String(target?.callSessionId || '');
    if (!callSessionId || seen.has(callSessionId)) {
      continue;
    }
    seen.add(callSessionId);

    const claimNow = resolveNow();
    const claimToken = `tclaim_${crypto.randomBytes(16).toString('hex')}`;
    const claimUntil = new Date(claimNow.getTime() + recoveryConfig.claimLeaseMs);

    const claimFilter = {
      _id: callSessionId,
      pendingProviderTermination: true,
      providerTerminationStatus: { $in: ['pending', 'failed'] },
      ...(includeExhausted ? {} : { terminationRetryExhausted: { $ne: true } }),
      $and: [
        {
          $or: [
            { terminationClaimedUntil: null },
            { terminationClaimedUntil: { $lte: claimNow } },
          ],
        },
        ...(respectBackoff
          ? [
              {
                $or: [
                  { terminationNextRetryAt: null },
                  { terminationNextRetryAt: { $lte: claimNow } },
                ],
              },
            ]
          : []),
      ],
    };

    const claimedSess = await CallSession.findOneAndUpdate(
      claimFilter,
      {
        $set: {
          terminationClaimToken: claimToken,
          terminationClaimedUntil: claimUntil,
          terminationClaimedBy: effectiveWorkerId,
        },
      },
      { new: true }
    ).lean();

    if (!claimedSess) {
      const curr = await CallSession.findById(callSessionId)
        .select('pendingProviderTermination providerTerminationStatus')
        .lean();
      results.push({
        callSessionId,
        status: !curr || !curr.pendingProviderTermination
          ? 'skipped_already_resolved'
          : 'skipped_claimed_or_backoff',
      });
      continue;
    }

    if (_testHooks && typeof _testHooks.afterTerminationClaimAcquired === 'function') {
      await _testHooks.afterTerminationClaimAcquired({
        callSession: claimedSess,
        claimToken,
        claimUntil,
      });
    }

    // Re-verify claim ownership & sufficient remaining TTL immediately before HTTP dispatch.
    const preHttpNow = resolveNow();
    const remainingLeaseMs = claimUntil.getTime() - preHttpNow.getTime();
    const minRequiredPreHttpMs = recoveryConfig.httpTimeoutMs + 2000;
    const stillOwnsClaim =
      remainingLeaseMs >= minRequiredPreHttpMs
        ? await CallSession.findOne({
            _id: callSessionId,
            pendingProviderTermination: true,
            terminationClaimToken: claimToken,
            terminationClaimedUntil: {
              $gt: new Date(preHttpNow.getTime() + recoveryConfig.httpTimeoutMs),
            },
          })
            .select('_id')
            .lean()
        : null;

    const releaseOwnClaim = async () => {
      await CallSession.updateOne(
        {
          _id: callSessionId,
          pendingProviderTermination: true,
          terminationClaimToken: claimToken,
        },
        {
          $set: {
            terminationClaimToken: '',
            terminationClaimedUntil: null,
            terminationClaimedBy: '',
          },
        }
      ).catch(() => {});
    };

    if (!stillOwnsClaim) {
      // Release only our own stale token without corrupting attempts/backoff
      await releaseOwnClaim();
      results.push({ callSessionId, status: 'skipped_claim_expired_before_http' });
      continue;
    }

    if (_testHooks && typeof _testHooks.beforeTerminationHttp === 'function') {
      await _testHooks.beforeTerminationHttp({
        callSession: claimedSess,
        claimToken,
        claimUntil,
      });
    }

    const failWithBackoff = async (errorCode, errorMessage) => {
      const failNow = resolveNow();
      const nextAttempts = (claimedSess.providerTerminationAttempts || 0) + 1;
      const exhausted = nextAttempts >= recoveryConfig.maxAttempts;
      const backoffMs = computeTerminationBackoffMs(nextAttempts, recoveryConfig);
      const nextRetryAt = exhausted ? null : new Date(failNow.getTime() + backoffMs);
      const sanitizedErr = redactPiiFromText(errorMessage || 'Provider termination failed.')
        .trim()
        .slice(0, 300);

      // Conditional failure update: stale workers whose claim expired/replaced match 0 docs!
      const updatedFail = await CallSession.findOneAndUpdate(
        {
          _id: callSessionId,
          pendingProviderTermination: true,
          providerTerminationStatus: { $in: ['pending', 'failed'] },
          terminationClaimToken: claimToken,
        },
        {
          $set: {
            pendingProviderTermination: true,
            providerTerminationStatus: 'failed',
            providerTerminationLastError: sanitizedErr,
            terminationClaimToken: '',
            terminationClaimedUntil: null,
            terminationClaimedBy: '',
            terminationNextRetryAt: nextRetryAt,
            terminationRetryExhausted: exhausted,
          },
          $inc: { providerTerminationAttempts: 1 },
        },
        { new: true }
      ).lean();

      if (!updatedFail) {
        results.push({ callSessionId, status: 'skipped_stale_claim' });
        return;
      }

      await recordSanitizedCallingAudit({
        req,
        actor,
        action: exhausted
          ? 'CALL_PROVIDER_TERMINATION_RETRY_EXHAUSTED'
          : 'CALL_PROVIDER_TERMINATION_FAILED',
        resourceType: 'call_session',
        resourceId: claimedSess._id,
        status: 'failure',
        details: {
          callSessionId,
          reason: target.reason || 'opted_out',
          errorCode: errorCode || 'TERMINATION_FAILED',
          attempts: nextAttempts,
          exhausted,
        },
      }).catch(() => {});

      safeCallingLogger.warn(
        'Post-commit simulated provider termination failed; retained for recovery',
        {
          callSessionId,
          errorCode: errorCode || 'TERMINATION_FAILED',
          exhausted,
        }
      );

      results.push({
        callSessionId,
        status: 'failed',
        errorCode: errorCode || 'TERMINATION_FAILED',
        exhausted,
      });
    };

    if (!bridgeService || typeof bridgeService.terminateSimulatedCall !== 'function') {
      await failWithBackoff('TERMINATION_FAILED', 'AI Engine bridge terminate method unavailable.');
      continue;
    }

    const rawReason = target.reason || 'opted_out';
    const effectiveReason =
      !claimedSess.answeredAt && (rawReason === 'opted_out' || rawReason === 'lead_opt_out')
        ? 'lead_opt_out_cancelled'
        : rawReason;

    let providerHttpConfirmed = false;
    try {
      try {
        await bridgeService.terminateSimulatedCall(callSessionId, {
          reason: effectiveReason,
          correlationId: claimedSess.correlationId || undefined,
        });
      } catch (innerErr) {
        if (
          innerErr?.code === 'INVALID_CALL_STATE_TRANSITION' &&
          effectiveReason !== 'cancelled'
        ) {
          await bridgeService.terminateSimulatedCall(callSessionId, {
            reason: 'cancelled',
            correlationId: claimedSess.correlationId || undefined,
          });
        } else {
          throw innerErr;
        }
      }
      providerHttpConfirmed = true;
    } catch (termErr) {
      const isNotFound = Boolean(
        termErr?.statusCode === 404 ||
          termErr?.code === 'SESSION_NOT_FOUND' ||
          termErr?.code === 'SIMULATED_CALL_NOT_FOUND'
      );

      if (isNotFound) {
        // Also check we STILL own our claim before/after probing restart
        const preProbeOwner = await CallSession.findOne({
          _id: callSessionId,
          pendingProviderTermination: true,
          terminationClaimToken: claimToken,
        })
          .select('_id')
          .lean();

        if (!preProbeOwner) {
          results.push({ callSessionId, status: 'skipped_stale_claim' });
          continue;
        }

        const restartProof = await probeRestartProofOn404({
          claimedSession: claimedSess,
          bridgeService,
          recoveryConfig,
        });

        if (restartProof.provenRestart) {
          let txLost;
          try {
            txLost = await confirmProviderTerminationAndReconcile({
              callSessionId: claimedSess._id,
              expectedClaimToken: claimToken,
              resolutionStatus: 'lost_on_restart',
              lostEngineInstanceId: restartProof.lostEngineInstanceId,
              reason: 'provider_session_lost_on_restart',
              now: resolveNow(),
              req,
              actor,
              incrementTerminationAttempts: true,
              _testHooks,
            });
          } catch (confirmErr) {
            await releaseOwnClaim();
            throw confirmErr;
          }

          if (txLost?.staleClaimLost) {
            results.push({ callSessionId, status: 'skipped_stale_claim' });
          } else if (txLost?.alreadyResolved) {
            results.push({ callSessionId, status: 'skipped_already_resolved' });
          } else {
            results.push({
              callSessionId,
              status: 'lost_on_restart',
              reconciledStatus: txLost?.reconciledStatus || null,
            });
          }
          continue;
        }
      }

      await failWithBackoff(
        termErr?.code || 'TERMINATION_FAILED',
        termErr?.message || 'Provider termination failed.'
      );
    }

    if (!providerHttpConfirmed) {
      continue;
    }

    // Confirm termination & reconcile CallQueue inside ONE atomic sequential MongoDB transaction,
    // strictly guarded by expectedClaimToken so delayed stale workers cannot overwrite newer claims.
    let txConfirm;
    try {
      txConfirm = await confirmProviderTerminationAndReconcile({
        callSessionId: claimedSess._id,
        expectedClaimToken: claimToken,
        resolutionStatus: 'completed',
        reason: target.reason || 'opted_out',
        now: resolveNow(),
        req,
        actor,
        incrementTerminationAttempts: true,
        _testHooks,
      });
    } catch (confirmErr) {
      await releaseOwnClaim();
      throw confirmErr;
    }

    if (txConfirm?.staleClaimLost) {
      results.push({ callSessionId, status: 'skipped_stale_claim' });
    } else if (txConfirm?.alreadyResolved) {
      results.push({ callSessionId, status: 'skipped_already_resolved' });
    } else {
      results.push({
        callSessionId,
        status: 'completed',
        reconciledStatus: txConfirm?.reconciledStatus || null,
      });
    }
  }

  return results;
}

/**
 * Inside an active MongoDB transaction session, atomically and sequentially:
 * 1) Confirms CallSession termination (completed or verified simulated lost_on_restart)
 *    while asserting expectedClaimToken when supplied by a recovery claimer, and
 * 2) Reconciles the related CallQueue (advancing retry_scheduled + logicalAttemptCycle once
 *    when pause/stale-recovered-eligible, or clearing pendingExecutionIdempotencyKey on cancelled queues).
 */
async function confirmProviderTerminationAndReconcileInTx({
  callSessionId,
  expectedClaimToken = null,
  resolutionStatus = 'completed',
  lostEngineInstanceId = '',
  reason = 'opted_out',
  now = new Date(),
  req = null,
  actor = null,
  session,
  incrementTerminationAttempts = false,
  recordTerminationAudit = true,
  _testHooks = null,
} = {}) {
  if (!session) {
    throw new CallingError(
      'confirmProviderTerminationAndReconcileInTx requires an active MongoDB transaction session.',
      { statusCode: 500, code: 'TRANSACTION_SESSION_REQUIRED' }
    );
  }

  if (!['completed', 'lost_on_restart'].includes(resolutionStatus)) {
    throw new CallingError(`Invalid termination resolution status: ${resolutionStatus}`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const latestSess = await CallSession.findById(callSessionId).session(session);
  if (!latestSess) {
    return { confirmed: false, alreadyResolved: true, staleClaimLost: false, reconciledStatus: null };
  }

  if (resolutionStatus === 'lost_on_restart' && !isSimulatedFastApiProviderSession(latestSess)) {
    throw new CallingError(
      'lost_on_restart resolution is strictly restricted to simulated_fastapi sessions.',
      { statusCode: 409, code: 'INVALID_TERMINATION_RESOLUTION' }
    );
  }

  if (
    expectedClaimToken &&
    latestSess.terminationClaimToken !== expectedClaimToken
  ) {
    return { confirmed: false, alreadyResolved: true, staleClaimLost: true, reconciledStatus: null };
  }

  const wasUnresolved = Boolean(
    latestSess.pendingProviderTermination === true ||
      latestSess.providerTerminationStatus === 'pending' ||
      latestSess.providerTerminationStatus === 'failed'
  );

  let confirmedSess = latestSess;
  let confirmedInThisTx = false;

  if (wasUnresolved) {
    const confirmSet = {
      pendingProviderTermination: false,
      providerTerminationStatus: resolutionStatus,
      terminationClaimToken: '',
      terminationClaimedUntil: null,
      terminationClaimedBy: '',
      terminationNextRetryAt: null,
      terminationRetryExhausted: false,
    };
    if (resolutionStatus === 'completed') {
      confirmSet.providerTerminationCompletedAt =
        latestSess.providerTerminationCompletedAt || new Date();
      confirmSet.providerTerminationLastError = '';
    } else {
      confirmSet.providerRestartDetectedAt = now;
      confirmSet.providerLostEngineInstanceId = String(lostEngineInstanceId || '').slice(0, 128);
      confirmSet.providerTerminationLastError =
        'Simulated provider session lost after verified Python process restart.';
    }

    if (
      _testHooks &&
      typeof _testHooks.beforeSessionConfirmWriteInTx === 'function'
    ) {
      await _testHooks.beforeSessionConfirmWriteInTx({
        session,
        callSession: latestSess,
        expectedClaimToken,
      });
    }

    confirmedSess = await CallSession.findOneAndUpdate(
      {
        _id: latestSess._id,
        $or: [
          { pendingProviderTermination: true },
          { providerTerminationStatus: { $in: ['pending', 'failed'] } },
        ],
        ...(expectedClaimToken ? { terminationClaimToken: expectedClaimToken } : {}),
      },
      {
        $set: confirmSet,
        ...(incrementTerminationAttempts ? { $inc: { providerTerminationAttempts: 1 } } : {}),
      },
      { new: true, session }
    );

    if (!confirmedSess) {
      return {
        confirmed: false,
        alreadyResolved: true,
        staleClaimLost: Boolean(expectedClaimToken),
        reconciledStatus: null,
      };
    }
    confirmedInThisTx = true;
  } else if (
    latestSess.providerTerminationStatus !== 'completed' &&
    latestSess.providerTerminationStatus !== 'lost_on_restart'
  ) {
    return { confirmed: false, alreadyResolved: true, staleClaimLost: false, reconciledStatus: null };
  }

  if (
    _testHooks &&
    typeof _testHooks.afterSessionConfirmBeforeQueueReconcileInTx === 'function'
  ) {
    await _testHooks.afterSessionConfirmBeforeQueueReconcileInTx({
      session,
      callSession: confirmedSess,
    });
  }

  if (confirmedInThisTx && recordTerminationAudit) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action:
        resolutionStatus === 'lost_on_restart'
          ? 'CALL_PROVIDER_TERMINATION_LOST_ON_RESTART'
          : 'CALL_PROVIDER_TERMINATION_COMPLETED',
      resourceType: 'call_session',
      resourceId: confirmedSess._id,
      status: 'success',
      session,
      details: {
        callSessionId: String(confirmedSess._id),
        reason,
        resolutionStatus,
        ...(lostEngineInstanceId ? { providerLostEngineInstanceId: lostEngineInstanceId } : {}),
      },
    });
  }

  const queue = await CallQueue.findById(confirmedSess.callQueueId).session(session);
  if (!queue) {
    return {
      confirmed: confirmedInThisTx,
      alreadyResolved: !confirmedInThisTx,
      staleClaimLost: false,
      reconciledStatus: null,
    };
  }

  const otherUnresolved = await findUnresolvedProviderTerminationSession({
    callQueueId: queue._id,
    leadId: queue.leadId,
    session,
  });
  if (otherUnresolved) {
    return {
      confirmed: confirmedInThisTx,
      alreadyResolved: !confirmedInThisTx,
      staleClaimLost: false,
      reconciledStatus: 'blocked_other_unresolved',
    };
  }

  if (queue.status === 'cancelled') {
    if (queue.pendingExecutionIdempotencyKey || queue.activeSessionId) {
      await CallQueue.updateOne(
        { _id: queue._id, status: 'cancelled' },
        {
          $set: {
            activeSessionId: null,
            pendingExecutionIdempotencyKey: null,
            updatedBy: actor?._id || queue.updatedBy || null,
          },
        },
        { session }
      );
    }
    return {
      confirmed: confirmedInThisTx,
      alreadyResolved: !confirmedInThisTx,
      staleClaimLost: false,
      reconciledStatus: 'cancelled',
    };
  }

  if (
    queue.status !== 'prepared' ||
    String(queue.activeSessionId || '') !== String(confirmedSess._id)
  ) {
    return {
      confirmed: confirmedInThisTx,
      alreadyResolved: !confirmedInThisTx,
      staleClaimLost: false,
      reconciledStatus: null,
    };
  }

  const campaign = await Campaign.findById(queue.campaignId)
    .select('status')
    .session(session)
    .lean();
  const lead = await Lead.findById(queue.leadId)
    .select('doNotCall status consentStatus')
    .session(session)
    .lean();

  const wasRecoverableInterrupt = Boolean(
    confirmedSess.failureCode === 'CAMPAIGN_PAUSED' ||
      confirmedSess.providerTerminationReason === 'campaign_paused' ||
      confirmedSess.failureCode === 'INTERRUPTED_LEASE_RECOVERED' ||
      confirmedSess.providerTerminationReason === 'stale_lease_recovered'
  );
  const campaignAllowsFutureRetry = Boolean(
    campaign && !['cancelled', 'completed'].includes(campaign.status)
  );
  const leadPermitted = Boolean(
    lead &&
      lead.doNotCall !== true &&
      lead.status !== 'opted_out' &&
      lead.consentStatus === 'granted'
  );
  const sessionAllowsRetry = Boolean(
    wasRecoverableInterrupt &&
      !confirmedSess.optOutDetected &&
      !confirmedSess.requiresHumanHandover
  );

  const effectiveAttemptCount = Math.max(
    queue.attemptCount || 0,
    confirmedSess.attemptNumber || 1
  );
  const maxAttempts = queue.maxAttempts || 3;

  if (!campaignAllowsFutureRetry || !leadPermitted || !sessionAllowsRetry) {
    const cancelledQ = await CallQueue.findOneAndUpdate(
      { _id: queue._id, status: 'prepared', fenceToken: queue.fenceToken },
      {
        $set: {
          status: 'cancelled',
          activeSessionId: null,
          pendingExecutionIdempotencyKey: null,
          completedAt: now,
          terminalReason: confirmedSess.requiresHumanHandover
            ? 'Closed with human handover preserved.'
            : !leadPermitted || confirmedSess.optOutDetected
              ? 'Lead opted out or ineligible after termination.'
              : 'Campaign terminated or no longer eligible.',
          updatedBy: actor?._id || queue.updatedBy || null,
        },
        $inc: { fenceToken: 1 },
      },
      { new: true, session }
    );
    return {
      confirmed: confirmedInThisTx,
      alreadyResolved: !confirmedInThisTx && !cancelledQ,
      staleClaimLost: false,
      reconciledStatus: 'cancelled',
    };
  }

  const exhausted = effectiveAttemptCount >= maxAttempts;
  const nextQueueStatus = exhausted ? 'failed' : 'retry_scheduled';
  const cooldownMs = (queue.cooldownMinutes || 60) * 60 * 1000;

  const updatedQ = await CallQueue.findOneAndUpdate(
    { _id: queue._id, status: 'prepared', fenceToken: queue.fenceToken },
    {
      $set: {
        status: nextQueueStatus,
        attemptCount: effectiveAttemptCount,
        lastAttemptAt: queue.lastAttemptAt || confirmedSess.startedAt || now,
        activeSessionId: null,
        pendingExecutionIdempotencyKey: null,
        ...(exhausted
          ? {
              completedAt: now,
              terminalReason: 'Retry limit reached after paused or stale call termination.',
            }
          : {
              nextAttemptAt: new Date(now.getTime() + cooldownMs),
            }),
        updatedBy: actor?._id || queue.updatedBy || null,
      },
      $inc: {
        logicalAttemptCycle: 1,
        fenceToken: 1,
      },
    },
    { new: true, session }
  );

  if (updatedQ) {
    await recordSanitizedCallingAudit({
      req,
      actor,
      action: exhausted
        ? 'CALL_QUEUE_RETRY_EXHAUSTED_AFTER_PAUSE'
        : 'CALL_QUEUE_RETRY_READY_AFTER_PAUSE',
      resourceType: 'call_queue',
      resourceId: queue._id,
      status: 'success',
      session,
      details: {
        campaignId: queue.campaignId,
        callSessionId: confirmedSess._id,
        attemptCount: effectiveAttemptCount,
        resultingStatus: nextQueueStatus,
      },
    });
  }

  return {
    confirmed: confirmedInThisTx,
    alreadyResolved: !confirmedInThisTx && !updatedQ,
    staleClaimLost: false,
    reconciledStatus: updatedQ ? nextQueueStatus : null,
  };
}

/**
 * Transactional wrapper around confirmProviderTerminationAndReconcileInTx with write-conflict retries.
 */
async function confirmProviderTerminationAndReconcile(params = {}) {
  for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
    try {
      return await runInMongoTransaction(
        (session) => confirmProviderTerminationAndReconcileInTx({ ...params, session }),
        { requireTransaction: true }
      );
    } catch (txErr) {
      if (isWriteConflictError(txErr) && txAttempt < 6) {
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
        continue;
      }
      throw txErr;
    }
  }
}

/**
 * Centralized transactional Campaign Pause/Cancel cross-call propagation helper.
 * Executes strictly sequentially inside the caller's active MongoDB replica-set transaction:
 * - Paused: leaves pending/retry_scheduled queued (blocked from lease by Campaign.status),
 *   evicts leased items safely with fenceToken+1, closes open CallSessions/CallAttempts cleanly
 *   preserving handover/opt-out precedence, marks pendingProviderTermination, and parks active
 *   executions in 'prepared' while preserving logical execution identity until termination confirms.
 * - Cancelled: cancels ALL non-terminal CallQueue rows (pending/leased/dispatching/retry_scheduled/prepared),
 *   closes all open CallSessions/CallAttempts, preserves pendingExecutionIdempotencyKey on any row
 *   whose provider termination is pending/failed, and collects post-commit terminationTargets.
 */
async function propagateCampaignStopInTx({
  campaignId,
  targetStatus,
  reason = '',
  actor = null,
  req = null,
  now = new Date(),
  session,
  auditIdempotencyKey = '',
} = {}) {
  if (LIVE_CALLING_ENABLED || RECORDING_ENABLED) {
    throw new CallingError('Unsafe live calling or recording runtime flag enabled.', {
      statusCode: 503,
      code: CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED,
    });
  }

  if (!session) {
    throw new CallingError('propagateCampaignStopInTx requires an active MongoDB transaction session.', {
      statusCode: 500,
      code: 'TRANSACTION_SESSION_REQUIRED',
    });
  }

  if (!['paused', 'cancelled', 'completed'].includes(targetStatus)) {
    throw new CallingError(`Unsupported campaign stop propagation status: ${targetStatus}`, {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const isCancel = targetStatus === 'cancelled';
  const isCompleted = targetStatus === 'completed';
  const isTerminalStop = isCancel || isCompleted;
  const sanitizedReason = redactPiiFromText(reason || '').trim().slice(0, 300);
  const effectiveReason =
    sanitizedReason ||
    (isCompleted ? 'Campaign completed' : isCancel ? 'Campaign cancelled' : 'Campaign paused');

  const openSessions = await CallSession.find({
    campaignId,
    status: 'prepared',
  })
    .sort({ createdAt: 1, _id: 1 })
    .session(session);

  const closedSessionIds = [];
  const terminationTargets = [];
  const closedByQueueId = new Map();

  for (const openSess of openSessions) {
    const preserveOptOut = Boolean(
      openSess.optOutDetected === true ||
        openSess.conversationStage === 'opted_out' ||
        openSess.telephonyState === 'opted_out'
    );
    const preserveHandover = Boolean(
      !preserveOptOut &&
        (openSess.requiresHumanHandover === true ||
          openSess.conversationStage === 'handover' ||
          openSess.telephonyState === 'handover')
    );

    const hasActiveTelephony = Boolean(
      openSess.telephonyState && openSess.telephonyState !== 'not_applicable'
    );

    let nextTelephonyState = 'not_applicable';
    if (preserveOptOut) {
      nextTelephonyState = hasActiveTelephony ? 'opted_out' : 'not_applicable';
    } else if (preserveHandover) {
      nextTelephonyState =
        openSess.telephonyState === 'handover'
          ? 'handover'
          : hasActiveTelephony
            ? 'cancelled'
            : 'not_applicable';
    } else if (hasActiveTelephony) {
      nextTelephonyState = 'cancelled';
    }

    const needsProviderTermination = Boolean(
      (openSess.executionMode === 'simulated_fastapi' ||
        openSess.providerCallId ||
        hasActiveTelephony) &&
        openSess.providerTerminationStatus !== 'completed'
    );

    const closeStatus = isTerminalStop || preserveOptOut || preserveHandover ? 'cancelled' : 'interrupted';
    const closeCode = isCompleted
      ? 'CAMPAIGN_COMPLETED'
      : isCancel
        ? 'CAMPAIGN_CANCELLED'
        : 'CAMPAIGN_PAUSED';
    const terminationReasonCode = isCompleted
      ? 'campaign_completed'
      : isCancel
        ? 'campaign_cancelled'
        : 'campaign_paused';

    const sessionSet = {
      status: closeStatus,
      outcome: closeStatus,
      endedAt: openSess.endedAt || now,
      telephonyState: nextTelephonyState,
      pendingTurnId: '',
      pendingTurnLeaseToken: '',
      pendingTurnLeaseExpiresAt: null,
      ...(openSess.failureCode ? {} : { failureCode: closeCode }),
      ...(openSess.failureReason ? {} : { failureReason: effectiveReason }),
      ...(openSess.terminalReason ? {} : { terminalReason: terminationReasonCode }),
    };

    if (
      needsProviderTermination &&
      openSess.providerTerminationStatus !== 'pending' &&
      openSess.providerTerminationStatus !== 'failed'
    ) {
      sessionSet.pendingProviderTermination = true;
      sessionSet.providerTerminationStatus = 'pending';
      sessionSet.providerTerminationReason = terminationReasonCode;
      sessionSet.providerTerminationRequestedAt = openSess.providerTerminationRequestedAt || now;
    }

    const closedSess = await CallSession.findOneAndUpdate(
      { _id: openSess._id, status: 'prepared' },
      {
        $set: sessionSet,
        $inc: { pendingTurnFenceToken: 1 },
      },
      { new: true, runValidators: true, session }
    );

    if (closedSess) {
      closedSessionIds.push(closedSess._id);
      await CallAttempt.updateMany(
        {
          callSessionId: closedSess._id,
          status: { $in: ['prepared', 'ringing', 'answered'] },
        },
        {
          $set: {
            status: closeStatus,
            endedAt: now,
            failureCode: closeCode,
            failureReason: effectiveReason,
          },
        },
        { session }
      );

      closedByQueueId.set(String(closedSess.callQueueId), {
        session: closedSess,
        needsProviderTermination,
        preserveOptOut,
        preserveHandover,
      });

      if (needsProviderTermination && closedSess.providerTerminationStatus === 'pending') {
        terminationTargets.push({
          callSessionId: String(closedSess._id),
          reason: terminationReasonCode,
        });
      }
    }
  }

  // Also detect any previously-closed session still holding an unresolved provider termination
  // (e.g. pause happened earlier, termination still pending/failed, and now campaign cancels)
  const existingUnresolvedSessions = await CallSession.find({
    campaignId,
    $or: [
      { pendingProviderTermination: true },
      { providerTerminationStatus: { $in: ['pending', 'failed'] } },
    ],
  })
    .select('_id callQueueId providerTerminationStatus providerTerminationReason')
    .session(session)
    .lean();

  const unresolvedQueueIdSet = new Set(
    existingUnresolvedSessions.map((row) => String(row.callQueueId))
  );
  for (const [qIdStr, info] of closedByQueueId.entries()) {
    if (info.needsProviderTermination) {
      unresolvedQueueIdSet.add(qIdStr);
    }
  }

  const queueCandidates = await CallQueue.find({
    campaignId,
    status: { $in: ['pending', 'leased', 'dispatching', 'retry_scheduled', 'prepared'] },
  })
    .sort({ createdAt: 1, _id: 1 })
    .session(session);

  let cancelledQueueCount = 0;
  let releasedLeaseQueueCount = 0;
  let parkedPendingTerminationQueueCount = 0;
  let pausedRetryScheduledQueueCount = 0;
  let preservedPausedQueueCount = 0;

  for (const q of queueCandidates) {
    const qIdStr = String(q._id);
    const closedInfo = closedByQueueId.get(qIdStr) || null;
    const hasUnresolvedTerm = unresolvedQueueIdSet.has(qIdStr);

    if (isTerminalStop) {
      const cancelSet = {
        status: 'cancelled',
        leaseToken: null,
        workerId: null,
        operationId: null,
        leaseExpiresAt: null,
        cancelledReason: effectiveReason,
        terminalReason: effectiveReason,
        completedAt: q.completedAt || now,
        updatedBy: actor?._id || null,
      };
      if (!hasUnresolvedTerm) {
        cancelSet.activeSessionId = null;
        cancelSet.pendingExecutionIdempotencyKey = null;
      }
      if (closedInfo?.session?.attemptNumber) {
        cancelSet.attemptCount = Math.max(q.attemptCount || 0, closedInfo.session.attemptNumber);
      }

      const updatedQ = await CallQueue.findOneAndUpdate(
        { _id: q._id, status: q.status, fenceToken: q.fenceToken },
        {
          $set: cancelSet,
          $inc: { fenceToken: 1 },
        },
        { new: true, session }
      );
      if (updatedQ) {
        cancelledQueueCount += 1;
      }
      continue;
    }

    // Campaign Pause rules
    if (q.status === 'pending') {
      preservedPausedQueueCount += 1;
      continue;
    }

    if (q.status === 'retry_scheduled' && !hasUnresolvedTerm && !closedInfo) {
      if (!q.pendingExecutionIdempotencyKey && !q.activeSessionId) {
        preservedPausedQueueCount += 1;
        continue;
      }
      const danglingSess = q.activeSessionId
        ? await CallSession.findById(q.activeSessionId)
            .select('_id status pendingProviderTermination providerTerminationStatus')
            .session(session)
            .lean()
        : null;
      const stillOpenOrTerminating = Boolean(
        danglingSess &&
          (danglingSess.status === 'prepared' ||
            danglingSess.pendingProviderTermination === true ||
            danglingSess.providerTerminationStatus === 'pending' ||
            danglingSess.providerTerminationStatus === 'failed')
      );
      if (!stillOpenOrTerminating) {
        const cleanedQ = await CallQueue.findOneAndUpdate(
          { _id: q._id, status: 'retry_scheduled', fenceToken: q.fenceToken },
          {
            $set: {
              activeSessionId: null,
              pendingExecutionIdempotencyKey: null,
              lastFailureCode: 'CAMPAIGN_PAUSED',
              lastFailureReason: effectiveReason,
              updatedBy: actor?._id || null,
            },
            $inc: {
              logicalAttemptCycle: 1,
              fenceToken: 1,
            },
          },
          { new: true, session }
        );
        if (cleanedQ) {
          pausedRetryScheduledQueueCount += 1;
        }
        continue;
      }
      preservedPausedQueueCount += 1;
      continue;
    }

    if (q.status === 'leased') {
      const revertStatus =
        (q.attemptCount || 0) === 0 && !q.pendingExecutionIdempotencyKey && !q.activeSessionId
          ? 'pending'
          : 'retry_scheduled';
      const updatedQ = await CallQueue.findOneAndUpdate(
        { _id: q._id, status: 'leased', fenceToken: q.fenceToken },
        {
          $set: {
            status: revertStatus,
            leaseToken: null,
            workerId: null,
            operationId: null,
            leaseExpiresAt: null,
            lastFailureCode: 'CAMPAIGN_PAUSED',
            lastFailureReason: effectiveReason,
            updatedBy: actor?._id || null,
          },
          $inc: { fenceToken: 1 },
        },
        { new: true, session }
      );
      if (updatedQ) {
        releasedLeaseQueueCount += 1;
      }
      continue;
    }

    // dispatching or prepared
    const effectiveAttemptCount = Math.max(
      q.attemptCount || 0,
      closedInfo?.session?.attemptNumber || 0
    );

    if (hasUnresolvedTerm) {
      const updatedQ = await CallQueue.findOneAndUpdate(
        { _id: q._id, status: q.status, fenceToken: q.fenceToken },
        {
          $set: {
            status: 'prepared',
            attemptCount: effectiveAttemptCount,
            leaseToken: null,
            workerId: null,
            operationId: null,
            leaseExpiresAt: null,
            ...(closedInfo?.session?._id ? { activeSessionId: closedInfo.session._id } : {}),
            lastFailureCode: 'CAMPAIGN_PAUSED',
            lastFailureReason: effectiveReason,
            updatedBy: actor?._id || null,
          },
          $inc: { fenceToken: 1 },
        },
        { new: true, session }
      );
      if (updatedQ) {
        parkedPendingTerminationQueueCount += 1;
      }
      continue;
    }

    if (closedInfo && (closedInfo.preserveOptOut || closedInfo.preserveHandover)) {
      const updatedQ = await CallQueue.findOneAndUpdate(
        { _id: q._id, status: q.status, fenceToken: q.fenceToken },
        {
          $set: {
            status: 'cancelled',
            attemptCount: effectiveAttemptCount,
            leaseToken: null,
            workerId: null,
            operationId: null,
            leaseExpiresAt: null,
            activeSessionId: null,
            pendingExecutionIdempotencyKey: null,
            completedAt: now,
            terminalReason: 'Closed during campaign pause with handover or opt-out preserved.',
            updatedBy: actor?._id || null,
          },
          $inc: { fenceToken: 1 },
        },
        { new: true, session }
      );
      if (updatedQ) {
        cancelledQueueCount += 1;
      }
      continue;
    }

    // No unresolved provider termination and no handover/opt-out (e.g., dry-run or pre-session dispatching)
    if (!closedInfo) {
      const revertStatus =
        (q.attemptCount || 0) === 0 && !q.pendingExecutionIdempotencyKey
          ? 'pending'
          : 'retry_scheduled';
      const updatedQ = await CallQueue.findOneAndUpdate(
        { _id: q._id, status: q.status, fenceToken: q.fenceToken },
        {
          $set: {
            status: revertStatus,
            leaseToken: null,
            workerId: null,
            operationId: null,
            leaseExpiresAt: null,
            lastFailureCode: 'CAMPAIGN_PAUSED',
            lastFailureReason: effectiveReason,
            updatedBy: actor?._id || null,
          },
          $inc: { fenceToken: 1 },
        },
        { new: true, session }
      );
      if (updatedQ) {
        releasedLeaseQueueCount += 1;
      }
      continue;
    }

    const exhausted = effectiveAttemptCount >= (q.maxAttempts || 3);
    const nextPausedQueueStatus = exhausted ? 'failed' : 'retry_scheduled';
    const cooldownMs = (q.cooldownMinutes || 60) * 60 * 1000;
    const updatedQ = await CallQueue.findOneAndUpdate(
      { _id: q._id, status: q.status, fenceToken: q.fenceToken },
      {
        $set: {
          status: nextPausedQueueStatus,
          attemptCount: effectiveAttemptCount,
          lastAttemptAt: q.lastAttemptAt || closedInfo.session?.startedAt || now,
          leaseToken: null,
          workerId: null,
          leaseExpiresAt: null,
          activeSessionId: null,
          pendingExecutionIdempotencyKey: null,
          lastFailureCode: 'CAMPAIGN_PAUSED',
          lastFailureReason: effectiveReason,
          ...(exhausted
            ? {
                completedAt: now,
                terminalReason: 'Retry limit reached during campaign pause.',
              }
            : {
                nextAttemptAt: new Date(now.getTime() + cooldownMs),
              }),
          updatedBy: actor?._id || null,
        },
        $inc: {
          fenceToken: 1,
          logicalAttemptCycle: 1,
        },
      },
      { new: true, session }
    );
    if (updatedQ) {
      pausedRetryScheduledQueueCount += 1;
    }
  }

  await recordSanitizedCallingAudit({
    req,
    actor,
    action: isCompleted
      ? 'CAMPAIGN_CALL_PROPAGATION_COMPLETED'
      : isCancel
        ? 'CAMPAIGN_CALL_PROPAGATION_CANCELLED'
        : 'CAMPAIGN_CALL_PROPAGATION_PAUSED',
    resourceType: 'campaign',
    resourceId: campaignId,
    status: 'success',
    session,
    auditIdempotencyKey,
    details: {
      campaignId,
      targetStatus,
      cancelledQueueCount,
      releasedLeaseQueueCount,
      parkedPendingTerminationQueueCount,
      pausedRetryScheduledQueueCount,
      preservedPausedQueueCount,
      closedSessionCount: closedSessionIds.length,
      pendingTerminationCount: terminationTargets.length,
    },
  });

  return {
    targetStatus,
    cancelledQueueCount,
    releasedLeaseQueueCount,
    parkedPendingTerminationQueueCount,
    pausedRetryScheduledQueueCount,
    preservedPausedQueueCount,
    closedSessionIds,
    terminationTargets,
    unresolvedQueueCount: unresolvedQueueIdSet.size,
  };
}

/**
 * Post-commit recovery helper for unresolved campaign provider terminations
 * (e.g. after transient Python unavailability or Node process restart).
 */
async function recoverPendingCampaignTerminations({
  campaignId,
  bridgeService = aiEngineBridgeService,
  now = new Date(),
  req = null,
  actor = null,
  workerId = 'campaign-recovery',
  respectBackoff = false,
  includeExhausted = false,
  _testHooks = null,
} = {}) {
  await ensureTransactionSupportOrThrow();

  const unresolved = await CallSession.find({
    campaignId,
    pendingProviderTermination: true,
    providerTerminationStatus: { $in: ['pending', 'failed'] },
    ...(includeExhausted ? {} : { terminationRetryExhausted: { $ne: true } }),
  })
    .select('_id providerTerminationReason')
    .sort({ providerTerminationRequestedAt: 1, createdAt: 1 })
    .lean();

  if (unresolved.length === 0) {
    return [];
  }

  const targets = unresolved.map((row) => ({
    callSessionId: String(row._id),
    reason: row.providerTerminationReason || 'cancelled',
  }));

  return flushPendingProviderTerminations({
    terminationTargets: targets,
    bridgeService,
    now,
    req,
    actor,
    workerId,
    respectBackoff,
    includeExhausted,
    _testHooks,
  });
}

/**
 * Bounded Stage 2B-D recovery orchestrator across stale queue leases, unresolved provider
 * terminations (with claim fencing, exponential backoff & verified restart reconciliation),
 * and any orphaned parked 'prepared' queues whose CallSession already resolved.
 */
async function reconcileStaleAndPendingRecoveries({
  actor = null,
  payload = {},
  now = null,
  req = null,
  bridgeService = aiEngineBridgeService,
  systemSweeper = false,
  workerId = 'stage2bd-recovery-sweeper',
  _testHooks = null,
} = {}) {
  if (!systemSweeper) {
    await assertCanDispatchCalls(actor, { req, action: 'CALL_RECOVERY_RUN' });
  }
  await ensureTransactionSupportOrThrow();

  const hasExplicitNow = now instanceof Date;
  const recoveryConfig = getTerminationRecoveryConfig();
  const effectiveNow =
    typeof _testHooks?.getNow === 'function'
      ? _testHooks.getNow()
      : hasExplicitNow
        ? now
        : new Date();
  const parsedInput = {
    campaignId: payload?.campaignId || undefined,
    limit: Math.min(
      Math.max(Number.parseInt(payload?.limit || recoveryConfig.sweeperBatchLimit, 10) || 25, 1),
      100
    ),
    includeExhausted: Boolean(payload?.includeExhausted === true),
    respectBackoff:
      payload?.respectBackoff !== undefined ? Boolean(payload.respectBackoff) : true,
  };

  if (parsedInput.campaignId && !mongoose.isValidObjectId(parsedInput.campaignId)) {
    throw new CallingError('Invalid campaignId.', { statusCode: 400, code: 'VALIDATION_ERROR' });
  }

  // Pass 1: Recover expired leased/dispatching CallQueue items (boxing simulated sessions into pending termination)
  const staleRes = await recoverStaleQueueOperations({
    actor,
    now: effectiveNow,
    req,
    skipAuth: true,
    payload: {
      ...(parsedInput.campaignId ? { campaignId: parsedInput.campaignId } : {}),
      limit: parsedInput.limit,
    },
  });

  // Pass 2: Scan due unresolved provider terminations (within claim/backoff predicates)
  const terminationQuery = {
    pendingProviderTermination: true,
    providerTerminationStatus: { $in: ['pending', 'failed'] },
    ...(parsedInput.campaignId ? { campaignId: parsedInput.campaignId } : {}),
    ...(parsedInput.includeExhausted ? {} : { terminationRetryExhausted: { $ne: true } }),
    $and: [
      {
        $or: [
          { terminationClaimedUntil: null },
          { terminationClaimedUntil: { $lte: effectiveNow } },
        ],
      },
      ...(parsedInput.respectBackoff
        ? [
            {
              $or: [
                { terminationNextRetryAt: null },
                { terminationNextRetryAt: { $lte: effectiveNow } },
              ],
            },
          ]
        : []),
    ],
  };

  const candidateSessions = await CallSession.find(terminationQuery)
    .select('_id providerTerminationReason')
    .sort({ terminationNextRetryAt: 1, providerTerminationRequestedAt: 1, createdAt: 1 })
    .limit(parsedInput.limit)
    .lean();

  const targetMap = new Map();
  for (const t of staleRes.pendingTerminationTargets || []) {
    targetMap.set(String(t.callSessionId), t);
  }
  for (const s of candidateSessions) {
    const idStr = String(s._id);
    if (!targetMap.has(idStr)) {
      targetMap.set(idStr, {
        callSessionId: idStr,
        reason: s.providerTerminationReason || 'cancelled',
      });
    }
  }

  const targets = [...targetMap.values()].slice(0, parsedInput.limit);
  let termResults = [];
  if (targets.length > 0) {
    termResults = await flushPendingProviderTerminations({
      terminationTargets: targets,
      bridgeService,
      ...(hasExplicitNow ? { now } : {}),
      req,
      actor,
      workerId,
      respectBackoff: parsedInput.respectBackoff,
      includeExhausted: parsedInput.includeExhausted,
      _testHooks,
    });
  }

  // Pass 3: Sweep any parked 'prepared' CallQueue items whose activeSessionId is already resolved
  const parkedQueues = await CallQueue.find({
    status: 'prepared',
    activeSessionId: { $ne: null },
    ...(parsedInput.campaignId ? { campaignId: parsedInput.campaignId } : {}),
  })
    .select('_id activeSessionId')
    .sort({ updatedAt: 1 })
    .limit(parsedInput.limit)
    .lean();

  let orphanedQueuesReconciled = 0;
  for (const pq of parkedQueues) {
    const sessStatus = await CallSession.findById(pq.activeSessionId)
      .select('_id pendingProviderTermination providerTerminationStatus')
      .lean();
    if (
      sessStatus &&
      sessStatus.pendingProviderTermination === false &&
      ['completed', 'lost_on_restart'].includes(sessStatus.providerTerminationStatus)
    ) {
      const recRes = await confirmProviderTerminationAndReconcile({
        callSessionId: sessStatus._id,
        resolutionStatus: sessStatus.providerTerminationStatus,
        now: resolveNowSafe(effectiveNow, _testHooks),
        req,
        actor,
        incrementTerminationAttempts: false,
        recordTerminationAudit: false,
      });
      if (recRes && recRes.reconciledStatus) {
        orphanedQueuesReconciled += 1;
      }
    }
  }

  return {
    recoveredStaleQueueCount: staleRes.recoveredCount || 0,
    terminationsScanned: targets.length,
    terminationsCompleted: termResults.filter((r) => r.status === 'completed').length,
    terminationsLostOnRestart: termResults.filter((r) => r.status === 'lost_on_restart').length,
    terminationsFailed: termResults.filter((r) => r.status === 'failed').length,
    terminationsExhausted: termResults.filter((r) => r.exhausted === true).length,
    terminationsSkipped: termResults.filter((r) => String(r.status).startsWith('skipped')).length,
    orphanedQueuesReconciled,
  };
}

function resolveNowSafe(fallbackNow, _testHooks) {
  return typeof _testHooks?.getNow === 'function' ? _testHooks.getNow() : fallbackNow;
}

/**
 * Cancels all active/retry/prepared queue items for a lead when opt-out or DNC is recorded.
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
      status: { $in: [...CallQueue.ACTIVE_QUEUE_STATUSES] },
    },
    {
      $set: {
        status: 'cancelled',
        leaseToken: null,
        workerId: null,
        operationId: null,
        leaseExpiresAt: null,
        activeSessionId: null,
        pendingExecutionIdempotencyKey: null,
        cancelledReason: sanitizedReason,
        terminalReason: sanitizedReason,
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

/**
 * Creates a guarded periodic recovery sweeper with re-entrancy protection and clean stop().
 * Performs zero database writes when MongoDB transaction support is unavailable.
 */
function createRecoverySweeper({
  intervalMs = 30000,
  batchLimit = 25,
  bridgeService = aiEngineBridgeService,
  workerId = `sweeper_${process.pid}`,
} = {}) {
  let timer = null;
  let running = false;
  let stopped = false;

  async function runOnce() {
    if (running || stopped) {
      return { skippedReentrancy: true };
    }
    running = true;
    try {
      return await reconcileStaleAndPendingRecoveries({
        actor: null,
        systemSweeper: true,
        payload: { limit: batchLimit, respectBackoff: true, includeExhausted: false },
        bridgeService,
        workerId,
      });
    } catch (err) {
      safeCallingLogger.warn('Recovery sweeper tick skipped or failed cleanly', {
        errorCode: err?.code || 'RECOVERY_SWEEP_FAILED',
      });
      return { errorCode: err?.code || 'RECOVERY_SWEEP_FAILED' };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer || stopped) return;
    timer = setInterval(() => {
      void runOnce();
    }, intervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    runOnce,
    start,
    stop,
    isRunning: () => running,
  };
}

/**
 * Manually cancels an active ('prepared') CallSession inside a mandatory replica-set TX:
 * - Rejects already-terminal sessions with HTTP 409
 * - Fences out any in-flight Step 5C/6D turns (pendingTurnFenceToken+1 & clears lease token)
 * - Preserves opt-out and human-handover precedence
 * - Closes open CallAttempt & cancels CallQueue without incrementing logicalAttemptCycle
 * - Preserves pendingExecutionIdempotencyKey while simulated_fastapi termination flushes
 *   strictly post-commit via Stage 2B-D claim-fenced flushPendingProviderTerminations().
 */
async function cancelCallSession({
  actor,
  callSessionId,
  payload = {},
  now: rawNow = null,
  req = null,
  bridgeService = aiEngineBridgeService,
  _testHooks = null,
} = {}) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_SESSION_CANCEL' });

  if (!callSessionId || !mongoose.isValidObjectId(String(callSessionId))) {
    throw new CallingError('Invalid callSessionId.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }

  const input = parseOrThrow(cancelCallSessionSchema, payload);
  await ensureTransactionSupportOrThrow();

  const hasExplicitNow = rawNow instanceof Date;
  const now = hasExplicitNow ? rawNow : new Date();
  const effectiveReason =
    redactPiiFromText(input.reason || 'Call session manually cancelled by Admin.')
      .trim()
      .slice(0, 300) || 'Call session manually cancelled by Admin.';

  let txResult = null;
  for (let txAttempt = 1; txAttempt <= 6; txAttempt += 1) {
    try {
      txResult = await runInMongoTransaction(
        async (session) => {
          const latestSess = await CallSession.findById(callSessionId).session(session);
          if (!latestSess) {
            throw new CallingError('CallSession not found.', {
              statusCode: 404,
              code: CALLING_COMPLIANCE_ERRORS.CALL_SESSION_NOT_FOUND,
            });
          }

          if (latestSess.status !== 'prepared') {
            throw new CallingError(
              `CallSession is already in '${latestSess.status}' state and cannot be cancelled.`,
              {
                statusCode: 409,
                code: CALLING_COMPLIANCE_ERRORS.CALL_SESSION_ALREADY_TERMINAL,
              }
            );
          }

          const hasActiveTelephony = Boolean(
            latestSess.telephonyState && latestSess.telephonyState !== 'not_applicable'
          );
          const preserveOptOut = Boolean(
            latestSess.optOutDetected === true ||
              latestSess.conversationStage === 'opted_out' ||
              latestSess.telephonyState === 'opted_out'
          );
          const preserveHandover = Boolean(
            !preserveOptOut &&
              (latestSess.requiresHumanHandover === true ||
                latestSess.conversationStage === 'handover' ||
                latestSess.telephonyState === 'handover')
          );

          let nextTelephonyState = 'not_applicable';
          if (preserveOptOut) {
            nextTelephonyState = hasActiveTelephony ? 'opted_out' : 'not_applicable';
          } else if (preserveHandover) {
            nextTelephonyState =
              latestSess.telephonyState === 'handover'
                ? 'handover'
                : hasActiveTelephony
                  ? 'cancelled'
                  : 'not_applicable';
          } else if (hasActiveTelephony) {
            nextTelephonyState = 'cancelled';
          }

          const needsProviderTermination = Boolean(
            (isSimulatedFastApiProviderSession(latestSess) ||
              latestSess.providerCallId ||
              hasActiveTelephony) &&
              latestSess.providerTerminationStatus !== 'completed' &&
              latestSess.providerTerminationStatus !== 'lost_on_restart'
          );

          const sessionSet = {
            status: 'cancelled',
            outcome: 'cancelled',
            endedAt: latestSess.endedAt || now,
            telephonyState: nextTelephonyState,
            pendingTurnId: '',
            pendingTurnLeaseToken: '',
            pendingTurnLeaseExpiresAt: null,
            failureCode: latestSess.failureCode || 'CALL_SESSION_CANCELLED',
            failureReason: latestSess.failureReason || effectiveReason,
            terminalReason: latestSess.terminalReason || effectiveReason,
          };

          if (
            needsProviderTermination &&
            latestSess.providerTerminationStatus !== 'pending' &&
            latestSess.providerTerminationStatus !== 'failed'
          ) {
            sessionSet.pendingProviderTermination = true;
            sessionSet.providerTerminationStatus = 'pending';
            sessionSet.providerTerminationReason = 'cancelled';
            sessionSet.providerTerminationRequestedAt =
              latestSess.providerTerminationRequestedAt || now;
          }

          const cancelledSess = await CallSession.findOneAndUpdate(
            { _id: latestSess._id, status: 'prepared' },
            {
              $set: sessionSet,
              $inc: { pendingTurnFenceToken: 1 },
            },
            { new: true, runValidators: true, session }
          );

          if (!cancelledSess) {
            throw new CallingError(
              'CallSession state changed concurrently and is no longer cancellable.',
              {
                statusCode: 409,
                code: CALLING_COMPLIANCE_ERRORS.CALL_SESSION_ALREADY_TERMINAL,
              }
            );
          }

          const closedAttempt = await CallAttempt.findOneAndUpdate(
            {
              callSessionId: cancelledSess._id,
              attemptNumber: cancelledSess.attemptNumber,
              status: { $in: ['prepared', 'ringing', 'answered'] },
            },
            {
              $set: {
                status: 'cancelled',
                endedAt: now,
                failureCode: 'CALL_SESSION_CANCELLED',
                failureReason: effectiveReason,
              },
            },
            { new: true, session }
          );

          const fallbackAttempt =
            closedAttempt ||
            (await CallAttempt.findOne({
              callSessionId: cancelledSess._id,
              attemptNumber: cancelledSess.attemptNumber,
            }).session(session));

          const queueDoc = await CallQueue.findById(cancelledSess.callQueueId).session(session);
          let updatedQueue = queueDoc;
          if (
            queueDoc &&
            ['pending', 'leased', 'dispatching', 'retry_scheduled', 'prepared'].includes(
              queueDoc.status
            )
          ) {
            const queueSet = {
              status: 'cancelled',
              attemptCount: Math.max(queueDoc.attemptCount || 0, cancelledSess.attemptNumber || 1),
              leaseToken: null,
              workerId: null,
              operationId: null,
              leaseExpiresAt: null,
              cancelledReason: effectiveReason,
              terminalReason: effectiveReason,
              completedAt: queueDoc.completedAt || now,
              updatedBy: actor._id,
            };
            if (!needsProviderTermination) {
              queueSet.activeSessionId = null;
              queueSet.pendingExecutionIdempotencyKey = null;
            }
            updatedQueue = await CallQueue.findOneAndUpdate(
              { _id: queueDoc._id, status: queueDoc.status, fenceToken: queueDoc.fenceToken },
              {
                $set: queueSet,
                $inc: { fenceToken: 1 },
              },
              { new: true, session }
            );
          }

          await recordSanitizedCallingAudit({
            req,
            actor,
            action: 'CALL_SESSION_CANCELLED',
            resourceType: 'call_session',
            resourceId: cancelledSess._id,
            status: 'success',
            session,
            details: {
              callQueueId: cancelledSess.callQueueId,
              campaignId: cancelledSess.campaignId,
              leadId: cancelledSess.leadId,
              maskedMobile: cancelledSess.maskedMobile,
              needsProviderTermination,
              preserveOptOut,
              preserveHandover,
            },
          });

          return {
            callSession: cancelledSess,
            callAttempt: fallbackAttempt,
            callQueue: updatedQueue,
            terminationTargets: needsProviderTermination
              ? [{ callSessionId: String(cancelledSess._id), reason: 'cancelled' }]
              : [],
          };
        },
        { requireTransaction: true }
      );
      break;
    } catch (txErr) {
      if (isWriteConflictError(txErr) && txAttempt < 6) {
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 35)));
        continue;
      }
      throw txErr;
    }
  }

  if (
    _testHooks &&
    typeof _testHooks.afterCancelTxBeforeTerminationFlush === 'function'
  ) {
    await _testHooks.afterCancelTxBeforeTerminationFlush({
      callSession: txResult.callSession,
      callQueue: txResult.callQueue,
      terminationTargets: txResult.terminationTargets,
    });
  }

  if (txResult.terminationTargets && txResult.terminationTargets.length > 0) {
    await flushPendingProviderTerminations({
      terminationTargets: txResult.terminationTargets,
      bridgeService,
      ...(hasExplicitNow ? { now } : {}),
      req,
      actor,
    });

    const [reloadedSess, reloadedAttempt, reloadedQueue] = await Promise.all([
      CallSession.findById(txResult.callSession._id),
      txResult.callAttempt ? CallAttempt.findById(txResult.callAttempt._id) : null,
      txResult.callQueue ? CallQueue.findById(txResult.callQueue._id) : null,
    ]);
    return sanitizeCallingHttpPayload({
      callSession: reloadedSess || txResult.callSession,
      callAttempt: reloadedAttempt || txResult.callAttempt,
      callQueue: reloadedQueue || txResult.callQueue,
    });
  }

  return sanitizeCallingHttpPayload({
    callSession: txResult.callSession,
    callAttempt: txResult.callAttempt,
    callQueue: txResult.callQueue,
  });
}

/**
 * Contract-aligned stale queue/session recovery API (`POST /api/calls/recover-stale`),
 * reusing recoverStaleQueueOperations() and Stage 2B-D claim-fenced flushPendingProviderTerminations().
 */
async function recoverStaleCallsCompat({
  actor,
  payload = {},
  now: rawNow = null,
  req = null,
  bridgeService = aiEngineBridgeService,
} = {}) {
  await assertCanDispatchCalls(actor, { req, action: 'CALL_QUEUE_RECOVER' });
  const input = parseOrThrow(recoverStaleCallsSchema, payload);
  const hasExplicitNow = rawNow instanceof Date;
  const now = hasExplicitNow ? rawNow : new Date();

  const staleRes = await recoverStaleQueueOperations({
    actor,
    payload: {
      ...(input.campaignId ? { campaignId: input.campaignId } : {}),
      limit: input.limit,
    },
    now,
    req,
    skipAuth: true,
  });

  if (staleRes.pendingTerminationTargets && staleRes.pendingTerminationTargets.length > 0) {
    await flushPendingProviderTerminations({
      terminationTargets: staleRes.pendingTerminationTargets,
      bridgeService,
      ...(hasExplicitNow ? { now } : {}),
      req,
      actor,
    });
  }

  return {
    recoveredQueueCount: staleRes.recoveredCount || 0,
    recoveredSessionCount: staleRes.recoveredSessionCount || 0,
    recoveredItems: (staleRes.recoveredItems || []).map((item) => sanitizeCallingHttpQueue(item)),
  };
}

module.exports = {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  isSimulatedFastApiProviderSession,
  assertCanDispatchCalls,
  evaluatePreDialCompliance,
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  dispatchNextQueuedCall,
  scheduleQueueRetry,
  recoverStaleQueueOperations,
  recoverStaleCallsCompat,
  cancelCallSession,
  cancelQueuedCallsForLeadOptOut,
  propagateLeadOptOutInTx,
  propagateCampaignStopInTx,
  flushPendingProviderTerminations,
  confirmProviderTerminationAndReconcileInTx,
  confirmProviderTerminationAndReconcile,
  recoverPendingCampaignTerminations,
  reconcileStaleAndPendingRecoveries,
  createRecoverySweeper,
  findUnresolvedProviderTerminationSession,
  sanitizeCallingHttpPayload,
};
