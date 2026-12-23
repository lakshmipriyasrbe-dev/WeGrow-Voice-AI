const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4';

const {
  env,
  validateInternalCallEventsCallbackUrl,
  getRequiredInternalCallEventsCallbackUrl,
} = require('../src/config/env');
const { createApp } = require('../src/app');
const {
  ROLES,
  PERMISSIONS,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
const { hashPassword } = require('../src/utils/password');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { signInternalRequest } = require('../src/utils/internalServiceAuth');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED, CALLING_COMPLIANCE_ERRORS } = require('../src/utils/callingCompliance');
const { runInMongoTransaction } = require('../src/utils/mongoTransaction');
const {
  propagateLeadOptOutInTx,
  flushPendingProviderTerminations,
  acquireCallQueueLease,
  prepareCallDispatch,
} = require('../src/services/callingComplianceService');
const { markLeadOptOut } = require('../src/services/leadService');
const { processInternalCallEvent } = require('../src/services/telephonyEventService');
const { processSimulatedTurn } = require('../src/services/conversationTurnService');
const { processSimulatedSpeechTurn } = require('../src/services/speechTurnService');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');

const User = require('../src/models/User');
const Lead = require('../src/models/Lead');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');
const AuditLog = require('../src/models/AuditLog');
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');

const TEST_BRIDGE_SECRET = 'stage2ba_internal_hmac_secret_min_32_characters_01';

function buildMinimalWavBuffer({ sampleRate = 16000, channels = 1, sampleCount = 160 } = {}) {
  const pcmData = Buffer.alloc(sampleCount * channels * 2);
  for (let i = 0; i < sampleCount * channels; i += 1) {
    pcmData.writeInt16LE((i % 7) * 50, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
}

async function seedOptOutScenario({
  suffix = '01',
  primaryTelephonyState = 'in_progress',
} = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const now = new Date('2026-12-21T08:00:00.000Z');
  const pwHash = await hashPassword('WeGrowStage2BATestPass123!');

  const admin = await User.create({
    name: `Admin ${unique}`,
    email: `admin-2ba-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staffAllowed = await User.create({
    name: `Staff Allowed ${unique}`,
    email: `staff-ok-2ba-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const staffForbidden = await User.create({
    name: `Staff Forbidden ${unique}`,
    email: `staff-no-2ba-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF).filter(
      (p) => p !== PERMISSIONS.LEADS_OPT_OUT
    ),
    isActive: true,
  });

  const last5 = String(Math.floor(10000 + Math.random() * 89999));
  const rawMobile = `98765${last5}`;
  const mobile = `+91${rawMobile}`;
  const lead = await Lead.create({
    studentName: `Student ${unique}`,
    rawMobile,
    normalizedMobile: mobile,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2BA-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const series = await KnowledgeSeries.create({
    slug: `fswd-2ba-${unique}`,
    title: `FSWD Series ${unique}`,
    type: 'course',
    category: 'Courses',
    language: 'ta-en',
    nextVersionNumber: 2,
    latestApprovedVersion: 1,
    allocationState: 'ready',
    syncStatus: 'synced',
    createdBy: admin._id,
  });

  const kb = await KnowledgeBase.create({
    seriesId: series._id,
    version: 1,
    title: 'Full Stack Web Development',
    type: 'course',
    category: 'Courses',
    language: 'ta-en',
    summary: '6 months program',
    content: 'The Full Stack Web Development course duration is 6 months at WeGrow Skill Campus.',
    status: 'approved',
    syncStatus: 'synced',
    approvedBy: admin._id,
    approvedAt: now,
    createdBy: admin._id,
  });

  const agentLinkedKb = [
    {
      knowledgeBaseId: kb._id,
      seriesId: series._id,
      version: kb.version,
      type: kb.type,
      language: kb.language,
      title: kb.title,
    },
  ];

  const agent = await AiAgent.create({
    name: `Agent 2BA ${unique}`,
    slug: `agent-2ba-${unique}`,
    identity: 'WeGrow Admissions Assistant',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Helpful',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Answer strictly from approved WeGrow knowledge.',
      objectives: ['Answer course duration questions'],
      introductionInstructions: 'Identify as AI counsellor.',
      enquiryHandlingInstructions: 'Use approved knowledge only.',
      followUpQuestions: ['Preferred batch?'],
      closingInstructions: 'Thank the student politely.',
      unclearOrUnrelatedInstructions: 'Escalate to human counsellor.',
    },
    escalationRules: {
      escalateToHumanOnComplaints: true,
      escalateOnComplexFeeDispute: true,
      escalateOnOptOutRequest: true,
      maxConsecutiveClarifications: 2,
      escalationMessage: 'A human counsellor will contact you shortly.',
    },
    linkedKnowledgeVersions: agentLinkedKb,
    status: 'active',
    isOperational: true,
    activeVersion: 1,
    syncStatus: 'synced',
    activatedAt: now,
    complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
    createdBy: admin._id,
  });

  const snapshotHash = computeAgentSnapshotHash({
    agentId: agent._id,
    version: 1,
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

  const agentVersion = await AiAgentVersion.create({
    agentId: agent._id,
    version: 1,
    operationId: `op_2ba_ver_${unique}`,
    fenceToken: 1,
    commitState: 'committed',
    snapshotHash,
    configSnapshot: {
      name: agent.name,
      identity: agent.identity,
      roleTitle: agent.roleTitle,
      personalityStyle: agent.personalityStyle,
      welcomeGreeting: agent.welcomeGreeting,
      primaryLanguage: agent.primaryLanguage,
      supportedLanguages: agent.supportedLanguages,
      linkedKnowledgeVersions: agentLinkedKb,
    },
    committedAt: now,
    createdBy: admin._id,
  });

  const makeCampaign = async (label, extra = {}) =>
    Campaign.create({
      name: `Campaign ${label} ${unique}`,
      description: `Stage 2B-A ${label}`,
      objective: 'Admissions outreach',
      language: 'ta-en',
      status: 'active',
      startDate: new Date('2026-12-01T00:00:00.000Z'),
      endDate: new Date('2027-02-01T00:00:00.000Z'),
      callingWindow: {
        startTime: '09:30',
        endTime: '19:30',
        timezone: 'Asia/Kolkata',
        allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      },
      createdBy: admin._id,
      ...extra,
    });

  const campaignPrimary = await makeCampaign('Primary', { assignedStaff: [staffAllowed._id] });
  const campaignPending = await makeCampaign('Pending');
  const campaignLeased = await makeCampaign('Leased');
  const campaignDispatching = await makeCampaign('Dispatching');
  const campaignRetry = await makeCampaign('Retry');
  const campaignPreparedSecondary = await makeCampaign('PreparedSecondary');
  const campaignHandoverSecondary = await makeCampaign('HandoverSecondary');
  const campaignAlreadyTerminal = await makeCampaign('Terminal');

  const complianceFields = {
    linkedKnowledgeVersions: [
      {
        knowledgeBaseId: kb._id,
        seriesId: series._id,
        version: 1,
        type: 'course',
        language: 'ta-en',
        status: 'approved',
        approvedAt: now,
      },
    ],
    consentSnapshot: {
      consentStatus: 'granted',
      consentSource: lead.consentSource,
      consentEvidenceRef: lead.consentEvidenceRef,
      consentRecordedAt: now,
    },
    eligibilityDecision: {
      decision: 'allowed',
      checkedAt: now,
      isCampaignEligible: true,
      hasVerifiedCallingConsent: true,
      preQueueCheckPassed: true,
      preDispatchCheckPassed: true,
      scheduleTimezone: 'Asia/Kolkata',
      campaignStartDateKey: campaignPrimary.startDateKey,
      campaignEndDateKey: campaignPrimary.endDateKey,
      reasonCodes: [],
      decisionHash: 'd'.repeat(64),
    },
  };

  const makeMembershipAndQueue = async (camp, tag, status, queueOverrides = {}) => {
    const cl = await CampaignLead.create({
      campaignId: camp._id,
      leadId: lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: admin._id,
    });
    const q = await CallQueue.create({
      campaignId: camp._id,
      leadId: lead._id,
      campaignLeadId: cl._id,
      agentId: agent._id,
      agentVersionId: agentVersion._id,
      agentVersion: 1,
      agentSnapshotHash: snapshotHash,
      ...complianceFields,
      maskedMobile: `+91XXXXXX${last5.slice(-4)}`,
      mobileHash: 'e'.repeat(64),
      idempotencyKey: `q_2ba_${tag}_${unique}`,
      requestPayloadHash: 'f'.repeat(64),
      status,
      attemptCount: status === 'pending' ? 0 : 1,
      logicalAttemptCycle: 1,
      pendingExecutionIdempotencyKey:
        status === 'dispatching' || status === 'prepared' ? `exec_2ba_${tag}_${unique}` : null,
      maxAttempts: 3,
      cooldownMinutes: 60,
      fenceToken: 1,
      nextAttemptAt: now,
      ...(status === 'leased' || status === 'dispatching'
        ? {
            workerId: `worker_${tag}`,
            operationId: `op_q_${tag}_${unique}`,
            leaseToken: `lease_tok_${tag}_${unique}`,
            leaseExpiresAt: new Date(Date.now() + 60000),
          }
        : {}),
      createdBy: admin._id,
      ...queueOverrides,
    });
    return { cl, q };
  };

  const primary = await makeMembershipAndQueue(campaignPrimary, 'prim', 'prepared');
  const pendingQ = await makeMembershipAndQueue(campaignPending, 'pend', 'pending');
  const leasedQ = await makeMembershipAndQueue(campaignLeased, 'leas', 'leased');
  const dispatchingQ = await makeMembershipAndQueue(campaignDispatching, 'disp', 'dispatching');
  const retryQ = await makeMembershipAndQueue(campaignRetry, 'retr', 'retry_scheduled');
  const preparedSecQ = await makeMembershipAndQueue(campaignPreparedSecondary, 'prep2', 'prepared');
  const handoverSecQ = await makeMembershipAndQueue(campaignHandoverSecondary, 'hand2', 'prepared');
  const completedQ = await makeMembershipAndQueue(campaignAlreadyTerminal, 'done', 'completed', {
    terminalReason: 'already_completed',
    completedAt: now,
  });

  const makeSessionAndAttempt = async ({ camp, cl, q, tag, telephonyState, extraSession = {} }) => {
    const sess = await CallSession.create({
      callQueueId: q._id,
      campaignId: camp._id,
      campaignLeadId: cl._id,
      leadId: lead._id,
      agentId: agent._id,
      agentVersionId: agentVersion._id,
      agentVersion: 1,
      agentSnapshotHash: snapshotHash,
      ...complianceFields,
      dispatchIdempotencyKey: `disp_2ba_${tag}_${unique}`,
      operationId: `op_2ba_${tag}_${unique}`,
      fenceToken: 1,
      attemptNumber: 1,
      direction: 'outbound',
      executionMode: 'simulated_fastapi',
      isSimulated: true,
      telephonyProvider: telephonyState === 'not_applicable' ? '' : 'simulated_local_adapter',
      telephonyState,
      providerCallId: telephonyState === 'not_applicable' ? '' : `sim_call_2ba_${tag}_${unique}`,
      logicalIdempotencyKey: `exec_2ba_${tag}_${unique}`,
      maskedMobile: `+91XXXXXX${last5.slice(-4)}`,
      dialedMobileHash: 'e'.repeat(64),
      dispatchedBy: admin._id,
      createdBy: admin._id,
      status: 'prepared',
      ...extraSession,
    });

    await CallQueue.updateOne({ _id: q._id }, { $set: { activeSessionId: sess._id } });

    const att = await CallAttempt.create({
      callSessionId: sess._id,
      callQueueId: q._id,
      campaignId: camp._id,
      campaignLeadId: cl._id,
      leadId: lead._id,
      agentId: agent._id,
      agentVersionId: agentVersion._id,
      agentVersion: 1,
      ...complianceFields,
      attemptNumber: 1,
      attemptIdempotencyKey: `att_2ba_${tag}_${unique}`,
      operationId: `op_2ba_${tag}_${unique}`,
      fenceToken: 1,
      status: telephonyState === 'ringing' ? 'ringing' : telephonyState === 'answered' ? 'answered' : 'prepared',
      adapterMode: 'simulated_fastapi',
      maskedMobile: `+91XXXXXX${last5.slice(-4)}`,
      dialedMobileHash: 'e'.repeat(64),
      createdBy: admin._id,
    });
    return { sess, att };
  };

  const primaryCall = await makeSessionAndAttempt({
    camp: campaignPrimary,
    cl: primary.cl,
    q: primary.q,
    tag: 'prim',
    telephonyState: primaryTelephonyState,
  });
  const secondaryCall = await makeSessionAndAttempt({
    camp: campaignPreparedSecondary,
    cl: preparedSecQ.cl,
    q: preparedSecQ.q,
    tag: 'sec',
    telephonyState: 'in_progress',
  });
  const handoverCall = await makeSessionAndAttempt({
    camp: campaignHandoverSecondary,
    cl: handoverSecQ.cl,
    q: handoverSecQ.q,
    tag: 'hand',
    telephonyState: 'handover',
    extraSession: {
      requiresHumanHandover: true,
      conversationStage: 'handover',
      handoverReason: 'Complex scholarship fee question',
      handoverFlaggedAt: now,
    },
  });

  return {
    unique,
    now,
    rawMobile,
    admin,
    staffAllowed,
    staffForbidden,
    lead,
    agent,
    kb,
    campaigns: {
      campaignPrimary,
      campaignPending,
      campaignLeased,
      campaignDispatching,
      campaignRetry,
      campaignPreparedSecondary,
      campaignHandoverSecondary,
      campaignAlreadyTerminal,
    },
    queues: {
      primaryQ: primary.q,
      pendingQ: pendingQ.q,
      leasedQ: leasedQ.q,
      dispatchingQ: dispatchingQ.q,
      retryQ: retryQ.q,
      preparedSecQ: preparedSecQ.q,
      handoverSecQ: handoverSecQ.q,
      completedQ: completedQ.q,
    },
    sessions: {
      primarySession: primaryCall.sess,
      secondarySession: secondaryCall.sess,
      handoverSession: handoverCall.sess,
    },
    attempts: {
      primaryAttempt: primaryCall.att,
      secondaryAttempt: secondaryCall.att,
      handoverAttempt: handoverCall.att,
    },
  };
}

async function loginBearer(app, email, password = 'WeGrowStage2BATestPass123!') {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password });
  assert.equal(res.status, 200);
  return res.body.token;
}

test('Module 7 Stage 2B-A: Centralized transactional opt-out propagation, concurrency, external termination & lease safety', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2BATest' });
  t.after(async () => {
    await rsMongo.stop();
  });

  await Promise.all([
    User.syncIndexes(),
    Lead.syncIndexes(),
    Campaign.syncIndexes(),
    CampaignLead.syncIndexes(),
    CallQueue.syncIndexes(),
    CallSession.syncIndexes(),
    CallAttempt.syncIndexes(),
    AuditLog.syncIndexes(),
  ]);

  await t.test('1. Safety flags, Decision C explicit callback URL validation, RBAC, and missing lead check', async () => {
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);
    assert.equal(env.INTERNAL_CALL_EVENTS_CALLBACK_URL, '');

    assert.throws(
      () => getRequiredInternalCallEventsCallbackUrl(''),
      /INTERNAL_CALL_EVENTS_CALLBACK_URL must be explicitly configured/
    );
    assert.throws(
      () => validateInternalCallEventsCallbackUrl('not-a-url', { required: true }),
      /Invalid INTERNAL_CALL_EVENTS_CALLBACK_URL/
    );
    assert.throws(
      () => validateInternalCallEventsCallbackUrl('ftp://example.com/hook', { required: true }),
      /Allowed: http, https/
    );
    assert.equal(
      validateInternalCallEventsCallbackUrl('http://127.0.0.1:5000/api/internal/call-events/', {
        required: true,
      }),
      'http://127.0.0.1:5000/api/internal/call-events'
    );

    const app = createApp({ enableLoginRateLimit: false });
    const fx = await seedOptOutScenario({ suffix: 'rbac' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffAllowedToken = await loginBearer(app, fx.staffAllowed.email);
    const staffForbiddenToken = await loginBearer(app, fx.staffForbidden.email);

    // Unauthorized Staff (lacking leads:opt_out) -> 403 and zero state mutation
    const denyRes = await request(app)
      .post(`/api/leads/${fx.lead._id}/opt-out`)
      .set('Authorization', `Bearer ${staffForbiddenToken}`)
      .send({ reason: 'Unauthorized attempt' });
    assert.equal(denyRes.status, 403);
    const untouchedLead = await Lead.findById(fx.lead._id).lean();
    assert.equal(untouchedLead.doNotCall, false);

    // Missing Lead -> 404
    const missingRes = await request(app)
      .post('/api/leads/67b1ffffffffffffffffffff/opt-out')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Nonexistent lead' });
    assert.equal(missingRes.status, 404);

    // Authorized Staff with leads:opt_out succeeds -> cancels ALL active & prepared queues + open sessions
    const okStaffRes = await request(app)
      .post(`/api/leads/${fx.lead._id}/opt-out`)
      .set('Authorization', `Bearer ${staffAllowedToken}`)
      .send({ reason: `Student ${fx.rawMobile} said do not call` });
    assert.equal(okStaffRes.status, 200);
    assert.equal(okStaffRes.body.lead.doNotCall, true);
    assert.equal(okStaffRes.body.lead.status, 'opted_out');
    assert.equal(okStaffRes.body.lead.consentStatus, 'opted_out');

    for (const q of [
      fx.queues.primaryQ,
      fx.queues.pendingQ,
      fx.queues.leasedQ,
      fx.queues.dispatchingQ,
      fx.queues.retryQ,
      fx.queues.preparedSecQ,
      fx.queues.handoverSecQ,
    ]) {
      const updatedQ = await CallQueue.findById(q._id).lean();
      assert.equal(updatedQ.status, 'cancelled');
      assert.equal(updatedQ.fenceToken, 2);
      assert.equal(updatedQ.leaseToken, null);
      assert.equal(updatedQ.workerId, null);
      assert.equal(updatedQ.activeSessionId, null);
      assert.equal(updatedQ.pendingExecutionIdempotencyKey, null);
    }

    // Already terminal queue remains protected (never regressed or re-fenced)
    const untouchedDoneQ = await CallQueue.findById(fx.queues.completedQ._id).lean();
    assert.equal(untouchedDoneQ.status, 'completed');
    assert.equal(untouchedDoneQ.fenceToken, 1);

    // Active sessions closed; handover metadata preserved on handoverSession
    const updatedPrimarySess = await CallSession.findById(fx.sessions.primarySession._id).lean();
    assert.equal(updatedPrimarySess.status, 'cancelled');
    assert.equal(updatedPrimarySess.optOutDetected, true);
    assert.equal(updatedPrimarySess.conversationStage, 'opted_out');
    assert.equal(updatedPrimarySess.telephonyState, 'opted_out');

    const updatedHandoverSess = await CallSession.findById(fx.sessions.handoverSession._id).lean();
    assert.equal(updatedHandoverSess.status, 'cancelled');
    assert.equal(updatedHandoverSess.requiresHumanHandover, true);
    assert.equal(updatedHandoverSess.telephonyState, 'handover');
    assert.equal(updatedHandoverSess.optOutDetected, true);

    // Repeated Admin REST opt-out is idempotent
    const repeatAdminRes = await request(app)
      .post(`/api/leads/${fx.lead._id}/opt-out`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Duplicate opt-out click' });
    assert.equal(repeatAdminRes.status, 200);
    assert.equal(repeatAdminRes.body.lead.doNotCall, true);

    // Audit logs sanitize PII (rawMobile never written)
    const audits = await AuditLog.find({ resourceId: String(fx.lead._id) }).lean();
    assert.ok(audits.length >= 2);
    for (const log of audits) {
      assert.equal(JSON.stringify(log).includes(fx.rawMobile), false);
    }
  });

  await t.test('2. Rollback leaves zero partial updates & never calls Python on aborted transaction', async () => {
    const fx = await seedOptOutScenario({ suffix: 'rollback' });
    let terminateCalled = 0;
    const mockBridge = {
      async terminateSimulatedCall() {
        terminateCalled += 1;
        return { data: {} };
      },
    };

    await assert.rejects(
      () =>
        markLeadOptOut({
          leadId: String(fx.lead._id),
          reason: 'Should roll back',
          actor: fx.admin,
          bridgeService: mockBridge,
          _testHooks: {
            async beforeCommitAudit() {
              throw new Error('Injected rollback failure after opt-out writes.');
            },
          },
        }),
      /Injected rollback failure after opt-out writes/
    );

    assert.equal(terminateCalled, 0);
    const freshLead = await Lead.findById(fx.lead._id).lean();
    assert.equal(freshLead.doNotCall, false);
    assert.equal(freshLead.status, 'new');

    for (const q of [fx.queues.pendingQ, fx.queues.preparedSecQ, fx.queues.leasedQ]) {
      const checkQ = await CallQueue.findById(q._id).lean();
      assert.notEqual(checkQ.status, 'cancelled');
      assert.equal(checkQ.fenceToken, 1);
    }
    const checkSess = await CallSession.findById(fx.sessions.primarySession._id).lean();
    assert.equal(checkSess.status, 'prepared');
    assert.equal(checkSess.optOutDetected, false);
  });

  await t.test('3. External termination commits BEFORE HTTP call, persists failures safely, and is idempotent', async () => {
    const fx = await seedOptOutScenario({ suffix: 'extterm' });
    let observedCommittedInDbDuringHttp = false;
    let callCount = 0;

    const failingThenSucceedingBridge = {
      async terminateSimulatedCall(sessionId) {
        callCount += 1;
        const dbLead = await Lead.findById(fx.lead._id).lean();
        const dbQueue = await CallQueue.findById(fx.queues.preparedSecQ._id).lean();
        observedCommittedInDbDuringHttp =
          dbLead.doNotCall === true && dbQueue.status === 'cancelled';

        if (callCount <= 2) {
          const err = new Error(`Simulated upstream timeout for student ${fx.rawMobile}`);
          err.code = 'AI_ENGINE_TIMEOUT';
          throw err;
        }
        return { data: { callSessionId: sessionId, lifecycleState: 'cancelled' } };
      },
    };

    const optLead = await markLeadOptOut({
      leadId: String(fx.lead._id),
      reason: 'Stop calling immediately',
      actor: fx.admin,
      bridgeService: failingThenSucceedingBridge,
    });
    assert.equal(optLead.doNotCall, true);
    assert.equal(observedCommittedInDbDuringHttp, true);

    // Failed post-commit termination retains pending/failed state without leaking raw mobile
    const failedPrimary = await CallSession.findById(fx.sessions.primarySession._id).lean();
    assert.equal(failedPrimary.pendingProviderTermination, true);
    assert.equal(failedPrimary.providerTerminationStatus, 'failed');
    assert.equal(failedPrimary.providerTerminationAttempts, 1);
    assert.equal(failedPrimary.providerTerminationLastError.includes(fx.rawMobile), false);

    // Subsequent retry succeeds cleanly and second flush is idempotent
    const retryRes = await flushPendingProviderTerminations({
      terminationTargets: [
        { callSessionId: String(fx.sessions.primarySession._id), reason: 'opted_out' },
        { callSessionId: String(fx.sessions.secondarySession._id), reason: 'opted_out' },
      ],
      bridgeService: failingThenSucceedingBridge,
    });
    assert.deepEqual(
      retryRes.map((r) => r.status),
      ['completed', 'completed']
    );

    const callsBeforeRepeatFlush = callCount;
    const repeatRes = await flushPendingProviderTerminations({
      terminationTargets: [
        { callSessionId: String(fx.sessions.primarySession._id), reason: 'opted_out' },
      ],
      bridgeService: failingThenSucceedingBridge,
    });
    assert.equal(callCount, callsBeforeRepeatFlush);
    assert.equal(repeatRes[0].status, 'skipped_already_resolved');
  });

  await t.test('4. Cross-module webhook, M6 conversation turn & speech turn opt-outs share centralized TX propagation', async () => {
    // a) Webhook call.opted_out cancels other active/prepared queues & closes secondary sessions + invokes post-commit terminate
    const wFx = await seedOptOutScenario({ suffix: 'webhook' });
    const terminatedIds = [];
    const webhookRes = await processInternalCallEvent({
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_2ba_${wFx.unique}`,
        providerCallId: wFx.sessions.primarySession.providerCallId,
        callSessionId: String(wFx.sessions.primarySession._id),
        executionMode: 'simulated',
        isSimulated: true,
        liveCallingEnabled: false,
        recordingEnabled: false,
        eventType: 'call.opted_out',
        telephonyState: 'opted_out',
        sequenceNumber: 2,
        eventTimestamp: '2026-12-21T10:00:00Z',
      },
      bridgeService: {
        async terminateSimulatedCall(sid) {
          terminatedIds.push(sid);
          return { data: {} };
        },
      },
    });
    assert.equal(webhookRes.telephonyState, 'opted_out');
    assert.equal(webhookRes.callQueueStatus, 'cancelled');
    assert.ok(terminatedIds.includes(String(wFx.sessions.secondarySession._id)));
    assert.equal((await Lead.findById(wFx.lead._id).lean()).doNotCall, true);
    assert.equal((await CallQueue.findById(wFx.queues.pendingQ._id).lean()).status, 'cancelled');

    // Subsequent M6 turn on closed secondary session rejects strictly with SESSION_OPTED_OUT
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: wFx.admin,
          callSessionId: String(wFx.sessions.secondarySession._id),
          payload: { turnId: 'turn_after_webhook_optout', studentMessage: 'Hello?' },
        }),
      (err) => err && err.statusCode === 409 && err.code === 'SESSION_OPTED_OUT'
    );

    // b) Webhook opt-out against already-handover source session preserves handover telephonyState while enforcing opt-out
    const hFx = await seedOptOutScenario({ suffix: 'handkeep', primaryTelephonyState: 'handover' });
    await CallSession.updateOne(
      { _id: hFx.sessions.primarySession._id },
      {
        $set: {
          requiresHumanHandover: true,
          conversationStage: 'handover',
          handoverReason: 'Fee escalation',
        },
      }
    );
    const hRes = await processInternalCallEvent({
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_2ba_hand_${hFx.unique}`,
        providerCallId: hFx.sessions.primarySession.providerCallId,
        callSessionId: String(hFx.sessions.primarySession._id),
        executionMode: 'simulated',
        isSimulated: true,
        liveCallingEnabled: false,
        recordingEnabled: false,
        eventType: 'call.opted_out',
        telephonyState: 'opted_out',
        sequenceNumber: 2,
        eventTimestamp: '2026-12-21T10:01:00Z',
      },
      bridgeService: { async terminateSimulatedCall() { return { data: {} }; } },
    });
    assert.equal(hRes.telephonyState, 'handover');
    const hLead = await Lead.findById(hFx.lead._id).lean();
    assert.equal(hLead.doNotCall, true);

    // c) M6 conversation turn opt-out closes prepared secondary queues & secondary active sessions
    const tFx = await seedOptOutScenario({ suffix: 'turnopt', primaryTelephonyState: 'answered' });
    const termTurnIds = [];
    const turnOptRes = await processSimulatedTurn({
      actor: tFx.admin,
      callSessionId: String(tFx.sessions.primarySession._id),
      payload: { turnId: 'turn_2ba_optout', studentMessage: 'Please stop calling me' },
      bridgeClient: {
        async terminateSimulatedCall(sid) {
          termTurnIds.push(sid);
          return { data: {} };
        },
        async processConversationTurn(sid, reqPayload) {
          return {
            data: {
              callSessionId: sid,
              turnId: reqPayload.turnId,
              assistantMessage: 'Understood, we have marked Do-Not-Call.',
              conversationStage: 'opted_out',
              detectedLanguage: 'en',
              citedKnowledgeIds: [],
              requiresHumanHandover: false,
              handoverReason: '',
              optOutDetected: true,
              optOutConfidence: 'explicit',
              optOutReason: 'Explicit opt-out during turn',
              ambiguousRefusal: false,
              safetyFlags: [],
              providerMeta: {
                provider: 'mock',
                model: 'mock-v1',
                usedFallback: false,
                latencyMs: 1.0,
                estimatedCostUsd: null,
                estimatedCostInr: null,
              },
            },
          };
        },
      },
    });
    assert.equal(turnOptRes.callSession.telephonyState, 'opted_out');
    assert.equal((await CallQueue.findById(tFx.queues.preparedSecQ._id).lean()).status, 'cancelled');
    assert.ok(termTurnIds.includes(String(tFx.sessions.secondarySession._id)));

    // d) M6 speech turn opt-out closes prepared secondary queues & secondary active sessions
    const sFx = await seedOptOutScenario({ suffix: 'speechopt', primaryTelephonyState: 'answered' });
    const wavBuf = buildMinimalWavBuffer();
    const termSpeechIds = [];
    const speechOptRes = await processSimulatedSpeechTurn({
      actor: sFx.admin,
      callSessionId: String(sFx.sessions.primarySession._id),
      payload: {
        turnId: 'speech_2ba_optout',
        audioFormat: 'wav',
        sampleRate: '16000',
        channels: '1',
        mockScenario: 'opt_out_en',
      },
      audioFile: {
        originalname: 'optout.wav',
        mimetype: 'audio/wav',
        size: wavBuf.length,
        buffer: wavBuf,
      },
      bridgeClient: {
        async terminateSimulatedCall(sid) {
          termSpeechIds.push(sid);
          return { data: {} };
        },
        async processSpeechTurn(sid, reqPayload) {
          return {
            data: {
              requestId: `req_sp_${sFx.unique}`,
              correlationId: `corr_sp_${sFx.unique}`,
              callSessionId: sid,
              turnId: reqPayload.turnId,
              studentTranscript: 'Stop calling me immediately',
              assistantMessage: 'Understood, we will not call again.',
              detectedLanguage: 'en',
              conversationStage: 'opted_out',
              citedKnowledgeIds: [],
              providerMeta: { provider: 'mock', model: 'mock-v1', usedFallback: false },
              requiresHumanHandover: false,
              handoverReason: '',
              optOutDetected: true,
              optOutConfidence: 'explicit',
              optOutReason: 'Explicit speech opt-out',
              ambiguousRefusal: false,
              safetyFlags: [],
              stt: {
                provider: 'mock_stt',
                status: 'success',
                transcript: 'Stop calling me immediately',
                detectedLanguage: 'en',
                confidence: 0.96,
                inputDurationMs: 10,
                durationValidated: true,
                transcriptLength: 27,
              },
              tts: {
                provider: 'mock_tts',
                voiceId: 'wegrow_en_neutral_mock',
                audioFormat: 'wav',
                sampleRate: 16000,
                channels: 1,
                durationMs: 10,
                outputAudioBytes: wavBuf.length,
                outputAudioBase64: wavBuf.toString('base64'),
              },
              pipelineMeta: {
                stt_latency_ms: 1,
                tts_latency_ms: 1,
                output_audio_sha256: 'a'.repeat(64),
                output_audio_validated: true,
                tts_executed: true,
              },
            },
          };
        },
      },
    });
    assert.equal(speechOptRes.callSession.telephonyState, 'opted_out');
    assert.equal((await CallQueue.findById(sFx.queues.preparedSecQ._id).lean()).status, 'cancelled');
    assert.ok(termSpeechIds.includes(String(sFx.sessions.secondarySession._id)));
  });

  await t.test('5. Concurrency races: REST + webhook opt-out, turn + speech opt-out, duplicate webhook, lease vs opt-out, and lease vs paused/cancelled campaign', async () => {
    const mockOkBridge = { async terminateSimulatedCall() { return { data: {} }; } };

    // a) Concurrent REST markLeadOptOut + webhook call.opted_out converge cleanly
    const c1 = await seedOptOutScenario({ suffix: 'conc_rw' });
    const [restOutcome, webhookOutcome] = await Promise.allSettled([
      markLeadOptOut({
        leadId: String(c1.lead._id),
        reason: 'REST concurrent opt-out',
        actor: c1.admin,
        bridgeService: mockOkBridge,
      }),
      processInternalCallEvent({
        payload: {
          providerName: 'simulated_local_adapter',
          providerEventId: `evt_conc_${c1.unique}`,
          providerCallId: c1.sessions.primarySession.providerCallId,
          callSessionId: String(c1.sessions.primarySession._id),
          executionMode: 'simulated',
          isSimulated: true,
          liveCallingEnabled: false,
          recordingEnabled: false,
          eventType: 'call.opted_out',
          telephonyState: 'opted_out',
          sequenceNumber: 2,
          eventTimestamp: '2026-12-21T10:10:00Z',
        },
        bridgeService: mockOkBridge,
      }),
    ]);
    assert.equal(restOutcome.status, 'fulfilled');
    assert.ok(
      webhookOutcome.status === 'fulfilled' ||
        webhookOutcome.reason?.code === 'IDEMPOTENCY_CONFLICT'
    );
    assert.equal((await Lead.findById(c1.lead._id).lean()).doNotCall, true);
    assert.equal((await CallQueue.findById(c1.queues.pendingQ._id).lean()).status, 'cancelled');

    // Duplicate webhook replay returns ignored_duplicate cleanly
    const dupRes = await processInternalCallEvent({
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_conc_${c1.unique}`,
        providerCallId: c1.sessions.primarySession.providerCallId,
        callSessionId: String(c1.sessions.primarySession._id),
        executionMode: 'simulated',
        isSimulated: true,
        liveCallingEnabled: false,
        recordingEnabled: false,
        eventType: 'call.opted_out',
        telephonyState: 'opted_out',
        sequenceNumber: 2,
        eventTimestamp: '2026-12-21T10:10:00+00:00',
      },
      bridgeService: mockOkBridge,
    });
    if (webhookOutcome.status === 'fulfilled' && webhookOutcome.value.processingStatus === 'processed') {
      assert.equal(dupRes.idempotentReplay, true);
      assert.equal(dupRes.processingStatus, 'ignored_duplicate');
    }

    // b) Concurrent conversation turn opt-out + speech turn opt-out on same session serialize without corruption
    const c2 = await seedOptOutScenario({ suffix: 'conc_ts', primaryTelephonyState: 'answered' });
    const wavBuf = buildMinimalWavBuffer();
    const [textRace, speechRace] = await Promise.allSettled([
      processSimulatedTurn({
        actor: c2.admin,
        callSessionId: String(c2.sessions.primarySession._id),
        payload: { turnId: 'race_turn_optout', studentMessage: 'Stop calling' },
        bridgeClient: {
          async terminateSimulatedCall() { return { data: {} }; },
          async processConversationTurn(sid, reqPayload) {
            return {
              data: {
                callSessionId: sid,
                turnId: reqPayload.turnId,
                assistantMessage: 'Opt-out recorded.',
                conversationStage: 'opted_out',
                detectedLanguage: 'en',
                citedKnowledgeIds: [],
                requiresHumanHandover: false,
                handoverReason: '',
                optOutDetected: true,
                optOutConfidence: 'explicit',
                optOutReason: 'Text opt-out',
                ambiguousRefusal: false,
                safetyFlags: [],
                providerMeta: {
                  provider: 'mock',
                  model: 'mock-v1',
                  usedFallback: false,
                  latencyMs: 1.0,
                  estimatedCostUsd: null,
                  estimatedCostInr: null,
                },
              },
            };
          },
        },
      }),
      processSimulatedSpeechTurn({
        actor: c2.admin,
        callSessionId: String(c2.sessions.primarySession._id),
        payload: {
          turnId: 'race_speech_optout',
          audioFormat: 'wav',
          sampleRate: '16000',
          channels: '1',
          mockScenario: 'opt_out_en',
        },
        audioFile: {
          originalname: 'race.wav',
          mimetype: 'audio/wav',
          size: wavBuf.length,
          buffer: wavBuf,
        },
        bridgeClient: {
          async terminateSimulatedCall() { return { data: {} }; },
          async processSpeechTurn(sid, reqPayload) {
            return {
              data: {
                requestId: `req_race_${c2.unique}`,
                correlationId: `corr_race_${c2.unique}`,
                callSessionId: sid,
                turnId: reqPayload.turnId,
                studentTranscript: 'Do not call me',
                assistantMessage: 'Opt-out recorded.',
                detectedLanguage: 'en',
                conversationStage: 'opted_out',
                citedKnowledgeIds: [],
                providerMeta: { provider: 'mock', model: 'mock-v1', usedFallback: false },
                requiresHumanHandover: false,
                handoverReason: '',
                optOutDetected: true,
                optOutConfidence: 'explicit',
                optOutReason: 'Speech opt-out',
                ambiguousRefusal: false,
                safetyFlags: [],
                stt: {
                  provider: 'mock_stt',
                  status: 'success',
                  transcript: 'Do not call me',
                  detectedLanguage: 'en',
                  confidence: 0.95,
                  inputDurationMs: 10,
                  durationValidated: true,
                  transcriptLength: 14,
                },
                tts: {
                  provider: 'mock_tts',
                  voiceId: 'wegrow_en_neutral_mock',
                  audioFormat: 'wav',
                  sampleRate: 16000,
                  channels: 1,
                  durationMs: 10,
                  outputAudioBytes: wavBuf.length,
                  outputAudioBase64: wavBuf.toString('base64'),
                },
                pipelineMeta: {
                  stt_latency_ms: 1,
                  tts_latency_ms: 1,
                  output_audio_sha256: 'b'.repeat(64),
                  output_audio_validated: true,
                  tts_executed: true,
                },
              },
            };
          },
        },
      }),
    ]);
    const succeededCount = [textRace, speechRace].filter((r) => r.status === 'fulfilled').length;
    assert.equal(succeededCount, 1);
    const loser = [textRace, speechRace].find((r) => r.status === 'rejected');
    assert.ok(
      ['CONCURRENT_TURN_IN_PROGRESS', 'SESSION_OPTED_OUT'].includes(loser.reason?.code)
    );
    assert.equal((await Lead.findById(c2.lead._id).lean()).doNotCall, true);

    // c) Queue lease vs concurrent opt-out: cancelled queue increments fenceToken -> prepareCallDispatch rejects stale lease
    const lFx = await seedOptOutScenario({ suffix: 'lease_opt' });
    const leaseTime = new Date(lFx.now.getTime() + 60 * 1000); // Deterministic +1m offset on controlled clock (Mon 13:31 IST)
    const leased = await acquireCallQueueLease({
      actor: lFx.admin,
      now: leaseTime,
      payload: { campaignId: String(lFx.campaigns.campaignPending._id), workerId: 'worker-race' },
    });
    assert.equal(leased.acquired, true);

    await runInMongoTransaction(
      (session) =>
        propagateLeadOptOutInTx({
          leadId: lFx.lead._id,
          reason: 'Concurrent opt-out before dispatch',
          actor: lFx.admin,
          now: leaseTime,
          session,
        }),
      { requireTransaction: true }
    );

    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: lFx.admin,
          now: leaseTime,
          payload: {
            callQueueId: String(lFx.queues.pendingQ._id),
            leaseToken: leased.leaseToken,
            operationId: leased.operationId,
            fenceToken: leased.fenceToken,
            dispatchIdempotencyKey: `disp_stale_opt_${lFx.unique}`,
            mode: 'compliance_dry_run',
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE
    );

    // d) Decision B: Paused / cancelled campaign excluded upfront & blocked under concurrent pause inside TX
    const pFx = await seedOptOutScenario({ suffix: 'pause_lease' });
    await Campaign.updateOne(
      { _id: pFx.campaigns.campaignPending._id },
      { $set: { status: 'paused', pausedAt: leaseTime } }
    );
    const pausedRes = await acquireCallQueueLease({
      actor: pFx.admin,
      now: leaseTime,
      payload: { campaignId: String(pFx.campaigns.campaignPending._id), workerId: 'worker-paused' },
    });
    assert.equal(pausedRes.acquired, false);

    // Concurrent pause occurring after candidate query but before commit aborts lease cleanly
    let injectedConcurrentPause = false;
    const concPauseRes = await acquireCallQueueLease({
      actor: pFx.admin,
      now: leaseTime,
      payload: { campaignId: String(pFx.campaigns.campaignRetry._id), workerId: 'worker-conc-pause' },
      _testHooks: {
        async beforeLeaseUpdateInTx() {
          if (!injectedConcurrentPause) {
            injectedConcurrentPause = true;
            await Campaign.updateOne(
              { _id: pFx.campaigns.campaignRetry._id },
              { $set: { status: 'paused', pausedAt: new Date() } }
            );
          }
        },
      },
    });
    assert.equal(concPauseRes.acquired, false);
    const retryQAfterPauseRace = await CallQueue.findById(pFx.queues.retryQ._id).lean();
    assert.equal(retryQAfterPauseRace.status, 'retry_scheduled');
    assert.equal(retryQAfterPauseRace.leaseToken, null);

    // Pre-cancelled campaign & concurrent campaign cancellation inside TX also prevent leasing
    const cFx = await seedOptOutScenario({ suffix: 'cancel_lease' });
    await Campaign.updateOne(
      { _id: cFx.campaigns.campaignPending._id },
      { $set: { status: 'cancelled', cancelledAt: leaseTime, cancellationReason: 'Test cancel' } }
    );
    const cancelledRes = await acquireCallQueueLease({
      actor: cFx.admin,
      now: leaseTime,
      payload: { campaignId: String(cFx.campaigns.campaignPending._id), workerId: 'worker-cancelled' },
    });
    assert.equal(cancelledRes.acquired, false);

    let injectedConcurrentCancel = false;
    const concCancelRes = await acquireCallQueueLease({
      actor: cFx.admin,
      now: leaseTime,
      payload: { campaignId: String(cFx.campaigns.campaignRetry._id), workerId: 'worker-conc-cancel' },
      _testHooks: {
        async beforeLeaseUpdateInTx() {
          if (!injectedConcurrentCancel) {
            injectedConcurrentCancel = true;
            await Campaign.updateOne(
              { _id: cFx.campaigns.campaignRetry._id },
              { $set: { status: 'cancelled', cancelledAt: new Date() } }
            );
          }
        },
      },
    });
    assert.equal(concCancelRes.acquired, false);
    const retryQAfterCancelRace = await CallQueue.findById(cFx.queues.retryQ._id).lean();
    assert.equal(retryQAfterCancelRace.status, 'retry_scheduled');
    assert.equal(retryQAfterCancelRace.leaseToken, null);
  });

  await t.test('6. Standalone MongoDB fails closed 503 TRANSACTIONS_UNSUPPORTED with zero partial mutations', async (t6) => {
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    t6.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const unique = `standalone_2ba_${Date.now()}`;
    const admin = await User.create({
      name: 'Standalone Admin',
      email: `standalone-2ba-${unique}@wegrow.test`,
      passwordHash: await hashPassword('StandalonePass123!'),
      role: ROLES.ADMIN,
      permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
      isActive: true,
    });
    const lead = await Lead.create({
      studentName: 'Standalone Student',
      rawMobile: '9876501122',
      normalizedMobile: '+919876501122',
      source: 'manual',
      status: 'new',
      doNotCall: false,
      consentStatus: 'granted',
      consentSource: 'web_form',
      consentEvidenceRef: 'FORM-SA-1',
      createdBy: admin._id,
    });

    await assert.rejects(
      () =>
        markLeadOptOut({
          leadId: String(lead._id),
          reason: 'Standalone fail closed',
          actor: admin,
        }),
      (err) => err && err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
    );

    await assert.rejects(
      () =>
        acquireCallQueueLease({
          actor: admin,
          payload: { workerId: 'standalone-worker' },
        }),
      (err) => err && err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
    );

    const app = createApp({ enableLoginRateLimit: false });
    const token = await loginBearer(app, admin.email, 'StandalonePass123!');
    const restRes = await request(app)
      .post(`/api/leads/${lead._id}/opt-out`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Standalone REST' });
    assert.equal(restRes.status, 503);
    assert.equal(restRes.body.code, 'TRANSACTIONS_UNSUPPORTED');

    const leadCheck = await Lead.findById(lead._id).lean();
    assert.equal(leadCheck.doNotCall, false);
    assert.equal(leadCheck.status, 'new');
  });
});
