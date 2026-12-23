const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4';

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
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
} = require('../src/utils/callingCompliance');
const {
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  dispatchNextQueuedCall,
  propagateLeadOptOutInTx,
} = require('../src/services/callingComplianceService');
const { processInternalCallEvent } = require('../src/services/telephonyEventService');
const { createAiEngineBridge } = require('../src/services/aiEngineBridgeService');
const { runInMongoTransaction } = require('../src/utils/mongoTransaction');
const { getFreePort, startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');

const User = require('../src/models/User');
const Lead = require('../src/models/Lead');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');
const AuditLog = require('../src/models/AuditLog');
const OperationIdempotency = require('../src/models/OperationIdempotency');
const InternalAuthNonce = require('../src/models/InternalAuthNonce');
const ProviderWebhookEvent = require('../src/models/ProviderWebhookEvent');
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');

const TEST_BRIDGE_SECRET = 'stage2bb_internal_hmac_secret_min_32_characters_01';

async function startTempFastApiServer(port, secret) {
  const aiEngineDir = path.resolve(__dirname, '../../ai-engine');
  const pythonExe = path.join(aiEngineDir, '.venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(pythonExe)) {
    throw new Error(`Python venv executable not found at ${pythonExe}`);
  }

  const proc = spawn(
    pythonExe,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: aiEngineDir,
      env: {
        ...process.env,
        APP_ENV: 'test',
        TELEPHONY_MODE: 'simulated',
        SIMULATION_ENDPOINTS_ENABLED: 'false',
        LIVE_CALLING_ENABLED: 'false',
        RECORDING_ENABLED: 'false',
        STT_ENABLED: 'false',
        TTS_ENABLED: 'false',
        LLM_ENABLED: 'false',
        OPENAI_ENABLED: 'false',
        SARVAM_ENABLED: 'false',
        DIRECT_DB_ACCESS_ENABLED: 'false',
        RUN_OPENAI_MANUAL_TEST: 'false',
        INTERNAL_SERVICE_SECRET: secret,
        INTERNAL_AUTH_MAX_SKEW_SECONDS: '60',
      },
      stdio: 'ignore',
    }
  );

  const start = Date.now();
  while (Date.now() - start < 20000) {
    try {
      const signed = signInternalRequest({
        method: 'GET',
        path: '/internal/v1/health',
        rawBody: '',
        secret,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: `health_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      });
      const res = await fetch(`http://127.0.0.1:${port}/internal/v1/health`, {
        headers: signed.headers,
      });
      if (res.status === 200) {
        return proc;
      }
    } catch {
      // Wait for uvicorn startup
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  proc.kill('SIGKILL');
  throw new Error(`FastAPI server on port ${port} did not become ready within 20s`);
}

async function stopTempFastApiServer(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 2500)),
  ]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

async function seedStage2BBFixture({
  suffix = '01',
  leadOverrides = {},
  campaignOverrides = {},
  agentOverrides = {},
} = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const now = new Date();
  const startDay = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const endDay = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const pwHash = await hashPassword('WeGrowStage2BBPass123!');

  const admin = await User.create({
    name: `Admin 2BB ${unique}`,
    email: `admin-2bb-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staff = await User.create({
    name: `Staff 2BB ${unique}`,
    email: `staff-2bb-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const last5 = String(Math.floor(10000 + Math.random() * 89999));
  const rawMobile = `98765${last5}`;
  const normalizedMobile = `+91${rawMobile}`;

  const lead = await Lead.create({
    studentName: `Student ${unique}`,
    rawMobile,
    normalizedMobile,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2BB-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
    ...leadOverrides,
  });

  const series = await KnowledgeSeries.create({
    slug: `fswd-2bb-${unique}`,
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
    name: `Agent 2BB ${unique}`,
    slug: `agent-2bb-${unique}`,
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
    ...agentOverrides,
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
    operationId: `op_2bb_ver_${unique}`,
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

  const campaign = await Campaign.create({
    name: `Campaign 2BB ${unique}`,
    description: 'Stage 2B-B async dispatch campaign',
    objective: 'Admissions outreach',
    language: 'ta-en',
    status: 'active',
    startDate: startDay,
    endDate: endDay,
    callingWindow: {
      startTime: '00:00',
      endTime: '23:59',
      timezone: 'Asia/Kolkata',
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    },
    createdBy: admin._id,
    ...campaignOverrides,
  });

  const membership = await CampaignLead.create({
    campaignId: campaign._id,
    leadId: lead._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: admin._id,
  });

  return {
    unique,
    now,
    rawMobile,
    admin,
    staff,
    lead,
    agent,
    agentVersion,
    kb,
    campaign,
    membership,
  };
}

async function loginBearer(app, email) {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password: 'WeGrowStage2BBPass123!' });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function clearQueuesAndCalls() {
  await Promise.all([
    CallAttempt.deleteMany({}),
    CallSession.deleteMany({}),
    CallQueue.deleteMany({}),
    OperationIdempotency.deleteMany({ scope: 'call_dispatch_next' }),
    ProviderWebhookEvent.deleteMany({}),
    InternalAuthNonce.deleteMany({}),
  ]);
}

test('Module 7 Stage 2B-B: Async queue dispatch orchestration, idempotency, callback retry reuse & race safety', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2BBTest' });
  const prevFastApiUrl = process.env.FASTAPI_BASE_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
  const prevCallbackUrl = process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL;

  const fastapiPort = await getFreePort();
  const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
  process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;

  const app = createApp({ enableLoginRateLimit: false });
  let callbackFaultMode = 'none'; // 'none' | 'fail_404'
  const httpServer = http.createServer((req, res) => {
    if (callbackFaultMode === 'fail_404' && req.url === '/api/internal/call-events') {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ code: 'SIMULATED_CALLBACK_TEMP_DOWN', message: 'Temporary callback failure' }));
      return;
    }
    return app(req, res);
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const nodePort = httpServer.address().port;
  const callbackEndpointUrl = `http://127.0.0.1:${nodePort}/api/internal/call-events`;

  t.after(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
    await stopTempFastApiServer(fastapiProc);
    if (prevFastApiUrl === undefined) delete process.env.FASTAPI_BASE_URL;
    else process.env.FASTAPI_BASE_URL = prevFastApiUrl;
    if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
    else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    if (prevCallbackUrl === undefined) delete process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL;
    else process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = prevCallbackUrl;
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
    OperationIdempotency.syncIndexes(),
    InternalAuthNonce.syncIndexes(),
    ProviderWebhookEvent.syncIndexes(),
    AuditLog.syncIndexes(),
  ]);

  await t.test('A & B. Auth, missing/invalid callback URL (503 before lease), live block, dry-run, enqueue Gate #1 & conflicts', async () => {
    await clearQueuesAndCalls();
    delete process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL;

    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    const fx = await seedStage2BBFixture({ suffix: 'ab' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staff.email);

    // 401 unauthenticated
    const unauthEnq = await request(app).post('/api/calls/queue/enqueue').send({});
    assert.equal(unauthEnq.status, 401);
    const unauthDisp = await request(app).post('/api/calls/queue/dispatch-next').send({});
    assert.equal(unauthDisp.status, 401);

    // 403 Staff dispatch denied
    const staffEnq = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        leadId: String(fx.lead._id),
        agentId: String(fx.agent._id),
        idempotencyKey: 'enq_staff_denied_01',
      });
    assert.equal(staffEnq.status, 403);

    const staffDisp = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ workerId: 'w-staff', dispatchIdempotencyKey: 'disp_staff_denied_01' });
    assert.equal(staffDisp.status, 403);

    // Gate #1 blocks ineligible Lead (DNC)
    const dncLead = await Lead.create({
      studentName: 'Blocked DNC',
      rawMobile: '9876509988',
      normalizedMobile: '+919876509988',
      source: 'manual',
      status: 'opted_out',
      doNotCall: true,
      consentStatus: 'opted_out',
      createdBy: fx.admin._id,
    });
    await CampaignLead.create({
      campaignId: fx.campaign._id,
      leadId: dncLead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'excluded',
      addedBy: fx.admin._id,
    });
    const blockedEnq = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        leadId: String(dncLead._id),
        agentId: String(fx.agent._id),
        idempotencyKey: 'enq_blocked_dnc_01',
      });
    assert.equal(blockedEnq.status, 422);
    assert.equal(blockedEnq.body.code, CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL);

    // Valid enqueue + replay + 409 mismatch + duplicate campaign/lead conflict
    const enqPayload = {
      campaignId: String(fx.campaign._id),
      leadId: String(fx.lead._id),
      agentId: String(fx.agent._id),
      idempotencyKey: `enq_ok_${fx.unique}`,
    };
    const enqRes = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(enqPayload);
    assert.equal(enqRes.status, 200);
    assert.equal(enqRes.body.idempotentReplay, false);
    assert.equal(enqRes.body.queueItem.status, 'pending');
    assert.equal(enqRes.body.queueItem.requestPayloadHash, undefined);
    assert.equal(enqRes.body.queueItem.mobileHash, undefined);
    assert.equal(enqRes.body.queueItem.leaseToken, undefined);

    const enqReplay = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(enqPayload);
    assert.equal(enqReplay.status, 200);
    assert.equal(enqReplay.body.idempotentReplay, true);

    const enqConflict = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...enqPayload, cooldownMinutes: 120 });
    assert.equal(enqConflict.status, 409);
    assert.equal(enqConflict.body.code, CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT);

    const dupActiveQueue = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...enqPayload, idempotencyKey: `enq_other_${fx.unique}` });
    assert.equal(dupActiveQueue.status, 409);
    assert.equal(dupActiveQueue.body.code, CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM);

    // Decision 3: Missing INTERNAL_CALL_EVENTS_CALLBACK_URL -> 503 BEFORE acquiring any lease
    const missingCbRes = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        workerId: 'worker-missing-cb',
        dispatchIdempotencyKey: `disp_missing_cb_${fx.unique}`,
      });
    assert.equal(missingCbRes.status, 503);
    assert.equal(missingCbRes.body.success, false);
    assert.equal(missingCbRes.body.code, 'INTERNAL_CALLBACK_URL_NOT_CONFIGURED');
    assert.equal(missingCbRes.body.message, 'Internal callback URL is not configured.');

    // Invalid callback URL fails closed without leaking URL string
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = 'ftp://secret-internal-host.local/bad';
    const invalidCbRes = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        workerId: 'worker-invalid-cb',
        dispatchIdempotencyKey: `disp_invalid_cb_${fx.unique}`,
      });
    assert.equal(invalidCbRes.status, 503);
    assert.equal(invalidCbRes.body.code, 'INTERNAL_CALLBACK_URL_NOT_CONFIGURED');
    assert.equal(JSON.stringify(invalidCbRes.body).includes('secret-internal-host'), false);
    delete process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL;

    // Queue item remained untouched ('pending', fenceToken: 0)
    const untouchedQ = await CallQueue.findById(enqRes.body.queueItem._id).lean();
    assert.equal(untouchedQ.status, 'pending');
    assert.equal(untouchedQ.fenceToken, 0);

    // Live mode fails closed 503 LIVE_CALLING_DISABLED
    const liveRes = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        workerId: 'worker-live',
        dispatchIdempotencyKey: `disp_live_${fx.unique}`,
        mode: 'live',
      });
    assert.equal(liveRes.status, 503);
    assert.equal(liveRes.body.code, CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED);

    // Dry-run executes compliance only and never calls Python
    const dryRes = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaign._id),
        workerId: 'worker-dry',
        dispatchIdempotencyKey: `disp_dry_${fx.unique}`,
        mode: 'compliance_dry_run',
      });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.body.acquired, true);
    assert.equal(dryRes.body.callSession.executionMode, 'compliance_dry_run');
    assert.equal(dryRes.body.callSession.providerCallId, '');
    assert.equal(dryRes.body.callSession.dispatchRequestHash, undefined);
  });

  await t.test('C, D & E. Live FastAPI async dispatch, empty queue, pre-Python TX rollback, concurrent workers & dispatch idempotency', async () => {
    await clearQueuesAndCalls();
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

    const fx1 = await seedStage2BBFixture({ suffix: 'live1' });
    const adminToken = await loginBearer(app, fx1.admin.email);

    // Empty queue returns acquired: false cleanly and replays idempotently without leasing later additions
    const emptyKey = `disp_empty_${fx1.unique}`;
    const emptyRes = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx1.campaign._id),
        workerId: 'worker-empty-1',
        dispatchIdempotencyKey: emptyKey,
      });
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.body.acquired, false);
    assert.equal(emptyRes.body.idempotentReplay, false);
    assert.equal(emptyRes.body.queueItem, null);

    // Enqueue fx1 after emptyRes
    const enq1 = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx1.campaign._id),
        leadId: String(fx1.lead._id),
        agentId: String(fx1.agent._id),
        idempotencyKey: `enq_live1_${fx1.unique}`,
      });
    assert.equal(enq1.status, 200);

    // Exact replay of emptyKey still returns acquired: false (does NOT lease enq1!)
    const emptyReplay = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx1.campaign._id),
        workerId: 'worker-empty-2',
        dispatchIdempotencyKey: emptyKey,
      });
    assert.equal(emptyReplay.status, 200);
    assert.equal(emptyReplay.body.acquired, false);
    assert.equal(emptyReplay.body.idempotentReplay, true);

    // Conflicting payload on emptyKey returns 409
    const emptyConflict = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx1.campaign._id),
        workerId: 'worker-empty-2',
        dispatchIdempotencyKey: emptyKey,
        mode: 'compliance_dry_run',
      });
    assert.equal(emptyConflict.status, 409);
    assert.equal(emptyConflict.body.code, CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT);

    // Pre-Python TX rollback never calls Python and leaves zero CallSession/CallAttempt
    const leasePre = await acquireCallQueueLease({
      actor: fx1.admin,
      payload: { campaignId: String(fx1.campaign._id), workerId: 'worker-pre-rb' },
    });
    assert.equal(leasePre.acquired, true);
    let pyPreCalls = 0;
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fx1.admin,
          payload: {
            callQueueId: String(leasePre.queueItem._id),
            leaseToken: leasePre.leaseToken,
            operationId: leasePre.operationId,
            fenceToken: leasePre.fenceToken,
            dispatchIdempotencyKey: `disp_pre_rb_${fx1.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: {
            async executeSimulatedCall() {
              pyPreCalls += 1;
              return {};
            },
          },
          _testHooks: {
            async failBeforePrePythonCommit() {
              throw new Error('Injected pre-Python TX failure');
            },
          },
        }),
      /Injected pre-Python TX failure/
    );
    assert.equal(pyPreCalls, 0);
    assert.equal(await CallSession.countDocuments({ callQueueId: leasePre.queueItem._id }), 0);
    assert.equal(await CallAttempt.countDocuments({ callQueueId: leasePre.queueItem._id }), 0);
    await CallQueue.updateOne(
      { _id: leasePre.queueItem._id },
      { $set: { status: 'pending', leaseToken: null, workerId: null, leaseExpiresAt: null } }
    );

    // Pre-Python commit proof: verify CallSession & CallAttempt exist in MongoDB BEFORE HTTP call runs
    let persistedBeforeHttp = false;
    const leaseOrder = await acquireCallQueueLease({
      actor: fx1.admin,
      payload: { campaignId: String(fx1.campaign._id), workerId: 'worker-commit-order' },
    });
    assert.equal(leaseOrder.acquired, true);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    const orderRes = await prepareCallDispatch({
      actor: fx1.admin,
      payload: {
        callQueueId: String(leaseOrder.queueItem._id),
        leaseToken: leaseOrder.leaseToken,
        operationId: leaseOrder.operationId,
        fenceToken: leaseOrder.fenceToken,
        dispatchIdempotencyKey: `disp_order_${fx1.unique}`,
        mode: 'simulated_fastapi',
        dispatchMode: 'async_webhook',
      },
      bridgeService: liveBridge,
      _testHooks: {
        async beforePythonHttpCall({ callSession, callAttempt }) {
          const [sInDb, aInDb] = await Promise.all([
            CallSession.findById(callSession._id).lean(),
            CallAttempt.findById(callAttempt._id).lean(),
          ]);
          persistedBeforeHttp = Boolean(sInDb && sInDb.status === 'prepared' && aInDb);
        },
      },
    });
    assert.equal(persistedBeforeHttp, true);
    assert.ok(orderRes.callSession.providerCallId);
    assert.ok(orderRes.callSession.engineProcessInstanceId);
    assert.ok(orderRes.callSession.engineStartedAt);
    assert.equal(orderRes.callSession.telephonyState, 'initiated');
    assert.equal(orderRes.callSession.lastWebhookSequence, 1);
    assert.equal(orderRes.queueItem.status, 'prepared');
    assert.ok(orderRes.queueItem.pendingExecutionIdempotencyKey);

    // Concurrent workers race: 5 workers compete via HTTP for 1 queued item -> strictly 1 succeeds
    await clearQueuesAndCalls();
    const fx2 = await seedStage2BBFixture({ suffix: 'conc_workers' });
    const admin2Token = await loginBearer(app, fx2.admin.email);
    await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        campaignId: String(fx2.campaign._id),
        leadId: String(fx2.lead._id),
        agentId: String(fx2.agent._id),
        idempotencyKey: `enq_conc_${fx2.unique}`,
      });

    const raceResults = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        request(app)
          .post('/api/calls/queue/dispatch-next')
          .set('Authorization', `Bearer ${admin2Token}`)
          .send({
            campaignId: String(fx2.campaign._id),
            workerId: `worker-conc-${n}`,
            dispatchIdempotencyKey: `disp_worker_race_${n}_${fx2.unique}`,
          })
      )
    );
    const acquiredOnes = raceResults.filter((r) => r.status === 200 && r.body.acquired === true);
    const emptyOnes = raceResults.filter((r) => r.status === 200 && r.body.acquired === false);
    assert.equal(acquiredOnes.length, 1);
    assert.equal(emptyOnes.length, 4);
    assert.equal(await CallSession.countDocuments({ campaignId: fx2.campaign._id }), 1);

    // Dispatch idempotency replay (even with different workerId) & concurrent identical key race
    const winningKey = `disp_idem_win_${fx2.unique}`;
    await CallQueue.create({
      ...(await CallQueue.findOne({ campaignId: fx2.campaign._id }).lean()),
      _id: new mongoose.Types.ObjectId(),
      campaignLeadId: new mongoose.Types.ObjectId(),
      leadId: (
        await Lead.create({
          studentName: 'Student Idem 2',
          rawMobile: '9876540088',
          normalizedMobile: '+919876540088',
          source: 'manual',
          status: 'new',
          consentStatus: 'granted',
          consentSource: 'web',
          consentEvidenceRef: 'WEB-IDEM-2',
          createdBy: fx2.admin._id,
        })
      )._id,
      idempotencyKey: `q_extra_idem_${fx2.unique}`,
      status: 'pending',
      attemptCount: 0,
      fenceToken: 0,
      activeSessionId: null,
      pendingExecutionIdempotencyKey: null,
    });
    const fx2Lead3 = await Lead.create({
      studentName: 'Student Idem 3',
      rawMobile: '9876540089',
      normalizedMobile: '+919876540089',
      source: 'manual',
      status: 'new',
      consentStatus: 'granted',
      consentSource: 'web',
      consentEvidenceRef: 'WEB-IDEM-3',
      createdBy: fx2.admin._id,
    });
    await CampaignLead.create({
      campaignId: fx2.campaign._id,
      leadId: fx2Lead3._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fx2.admin._id,
    });
    const qExtra2 = await CallQueue.findOne({ idempotencyKey: `q_extra_idem_${fx2.unique}` });
    await CampaignLead.create({
      campaignId: fx2.campaign._id,
      leadId: qExtra2.leadId,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fx2.admin._id,
    });
    await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${admin2Token}`)
      .send({
        campaignId: String(fx2.campaign._id),
        leadId: String(fx2Lead3._id),
        agentId: String(fx2.agent._id),
        idempotencyKey: `enq_idem3_${fx2.unique}`,
      });

    // Concurrent identical dispatchIdempotencyKey requests -> single dispatch + exact replay
    const [idemA, idemB] = await Promise.all([
      request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${admin2Token}`)
        .send({
          campaignId: String(fx2.campaign._id),
          workerId: 'worker-idem-a',
          dispatchIdempotencyKey: winningKey,
        }),
      request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${admin2Token}`)
        .send({
          campaignId: String(fx2.campaign._id),
          workerId: 'worker-idem-b',
          dispatchIdempotencyKey: winningKey,
        }),
    ]);
    assert.equal(idemA.status, 200);
    assert.equal(idemB.status, 200);
    assert.equal(idemA.body.callSession._id, idemB.body.callSession._id);
    assert.equal(
      [idemA.body.idempotentReplay, idemB.body.idempotentReplay].filter(Boolean).length,
      1
    );
    // The third lead remained pending and was NOT leased by replay
    const stillPendingThird = await CallQueue.findOne({ leadId: fx2Lead3._id }).lean();
    assert.equal(stillPendingThird.status, 'pending');
  });

  await t.test('F. Async callback ordering: early answered/completed/handover/opted_out webhook before HTTP return is never overwritten', async () => {
    await clearQueuesAndCalls();
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

    const scenarios = [
      { label: 'early_answered', eventType: 'call.answered', telephonyState: 'answered', expectedSessStatus: 'prepared', expectedQStatus: 'prepared' },
      { label: 'early_completed', eventType: 'call.completed', telephonyState: 'completed', expectedSessStatus: 'completed', expectedQStatus: 'completed' },
      { label: 'early_handover', eventType: 'call.handover', telephonyState: 'handover', expectedSessStatus: 'prepared', expectedQStatus: 'prepared' },
      { label: 'early_opted_out', eventType: 'call.opted_out', telephonyState: 'opted_out', expectedSessStatus: 'completed', expectedQStatus: 'cancelled' },
    ];

    for (const sc of scenarios) {
      const fx = await seedStage2BBFixture({ suffix: sc.label });
      await enqueueCompliantCall({
        actor: fx.admin,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.lead._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_${sc.label}_${fx.unique}`,
        },
      });
      const lease = await acquireCallQueueLease({
        actor: fx.admin,
        payload: { campaignId: String(fx.campaign._id), workerId: `worker-${sc.label}` },
      });
      assert.equal(lease.acquired, true);

      const mockHttpBridge = {
        async executeSimulatedCall(execPayload) {
          // Return slightly older seq=1 initiated state in HTTP response
          return {
            data: {
              idempotencyKey: execPayload.idempotencyKey,
              idempotentReplay: false,
              correlationId: execPayload.correlationId,
              callSessionId: execPayload.callSessionId,
              callQueueId: execPayload.callQueueId,
              campaignId: execPayload.campaignId,
              leadId: execPayload.leadId,
              agentId: execPayload.agentId,
              agentVersion: execPayload.agentConfig.agentVersion,
              language: execPayload.language,
              mode: 'simulated',
              dispatchMode: 'async_webhook',
              engineProcessInstanceId: 'eng_mock_ord_1',
              engineStartedAt: '2026-12-22T06:00:00.000Z',
              sequenceNumber: 1,
              isSimulated: true,
              placeholderConversation: true,
              liveCallingEnabled: false,
              recordingEnabled: false,
              llmUsed: false,
              sttUsed: false,
              ttsUsed: false,
              providerCallId: `sim_ord_${fx.unique}`,
              lifecycleState: 'initiated',
              maskedMobile: fx.lead.normalizedMobile.slice(0, 3) + 'XXXXXX' + fx.lead.normalizedMobile.slice(-4),
              approvedKnowledgeCount: 1,
              telephonyEvents: [],
              conversationTurns: [],
              createdAt: '2026-12-22T06:00:00.000Z',
              endedAt: null,
            },
          };
        },
      };

      const runDispatch = () =>
        prepareCallDispatch({
          actor: fx.admin,
          payload: {
            callQueueId: String(lease.queueItem._id),
            leaseToken: lease.leaseToken,
            operationId: lease.operationId,
            fenceToken: lease.fenceToken,
            dispatchIdempotencyKey: `disp_${sc.label}_${fx.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: mockHttpBridge,
          _testHooks: {
            async beforePostHttpFinalize({ callSession }) {
              // Simulate newer webhook arriving at seq=3 BEFORE HTTP finalizer runs
              const evtPayload = {
                providerName: 'simulated_local_adapter',
                providerEventId: `evt_${sc.label}_${fx.unique}`,
                providerCallId: `sim_ord_${fx.unique}`,
                callSessionId: String(callSession._id),
                executionMode: 'simulated',
                isSimulated: true,
                liveCallingEnabled: false,
                recordingEnabled: false,
                eventType: sc.eventType,
                telephonyState: sc.telephonyState,
                sequenceNumber: 3,
                eventTimestamp: '2026-12-22T06:01:00Z',
              };
              const rawBody = JSON.stringify(evtPayload);
              const signed = signInternalRequest({
                method: 'POST',
                path: '/api/internal/call-events',
                rawBody,
                secret: TEST_BRIDGE_SECRET,
                timestamp: Math.floor(Date.now() / 1000),
                nonce: `nonce_${sc.label}_${fx.unique}`.slice(0, 48),
              });
              const whRes = await request(app)
                .post('/api/internal/call-events')
                .set('Content-Type', 'application/json')
                .set(signed.headers)
                .send(rawBody);
              assert.equal(whRes.status, 200);
            },
          },
        });

      if (sc.telephonyState === 'opted_out') {
        // Opted-out during HTTP call aborts stale finalization with 409 LEAD_OPTED_OUT and never resurrects state
        await assert.rejects(
          runDispatch,
          (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
        );
      } else {
        const res = await runDispatch();
        assert.equal(res.callSession.telephonyState, sc.telephonyState);
        assert.equal(res.callSession.lastWebhookSequence, 3);
        assert.equal(res.callSession.status, sc.expectedSessStatus);
        assert.equal(res.queueItem.status, sc.expectedQStatus);
      }

      const persistedSess = await CallSession.findOne({ callQueueId: lease.queueItem._id }).lean();
      assert.equal(persistedSess.telephonyState, sc.telephonyState);
      assert.equal(persistedSess.status, sc.expectedSessStatus);
      assert.equal(persistedSess.lastWebhookSequence, 3);
    }
  });

  await t.test('G. All 5 partial-failure cases & same-CallSession live Python existingCallReused retry proof', async () => {
    await clearQueuesAndCalls();
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

    // 1. Python never receives request (ECONNREFUSED) -> preserves CallSession, retries cleanly reusing same CallSession ID
    const f1 = await seedStage2BBFixture({ suffix: 'fail1_unreach' });
    const adminToken1 = await loginBearer(app, f1.admin.email);
    await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken1}`)
      .send({
        campaignId: String(f1.campaign._id),
        leadId: String(f1.lead._id),
        agentId: String(f1.agent._id),
        idempotencyKey: `enq_f1_${f1.unique}`,
        cooldownMinutes: 5,
      });

    const deadPort = await getFreePort();
    process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${deadPort}`;
    const fail1Res = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken1}`)
      .send({
        campaignId: String(f1.campaign._id),
        workerId: 'w-f1-a1',
        dispatchIdempotencyKey: `disp_f1_a1_${f1.unique}`,
      });
    assert.equal(fail1Res.status, 503);

    const f1QueueMid = await CallQueue.findOne({ campaignId: f1.campaign._id }).lean();
    assert.equal(f1QueueMid.status, 'retry_scheduled');
    assert.ok(f1QueueMid.activeSessionId);
    assert.ok(f1QueueMid.pendingExecutionIdempotencyKey);
    const f1OriginalSessionId = String(f1QueueMid.activeSessionId);
    const f1SessMid = await CallSession.findById(f1OriginalSessionId).lean();
    assert.equal(f1SessMid.status, 'prepared');
    const f1Attempt1 = await CallAttempt.findOne({ callSessionId: f1SessMid._id, attemptNumber: 1 }).lean();
    assert.equal(f1Attempt1.status, 'interrupted');

    // Retry Attempt #2 once Python is reachable (advance nextAttemptAt and CallAttempt timestamp past cooldown)
    process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
    await CallQueue.updateOne({ _id: f1QueueMid._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await CallAttempt.updateOne({ _id: f1Attempt1._id }, { $set: { startedAt: new Date(Date.now() - 10 * 60 * 1000) } });
    const retry1Res = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken1}`)
      .send({
        campaignId: String(f1.campaign._id),
        workerId: 'w-f1-a2',
        dispatchIdempotencyKey: `disp_f1_a2_${f1.unique}`,
      });
    assert.equal(retry1Res.status, 200);
    assert.equal(retry1Res.body.callSession._id, f1OriginalSessionId);
    assert.equal(retry1Res.body.callAttempt.attemptNumber, 2);
    assert.equal(await CallSession.countDocuments({ callQueueId: f1QueueMid._id }), 1);

    // 2. Python receives request, rejects before creating session (422 UNSUPPORTED_AGENT_LANGUAGE) -> zero reusable session left
    const f2 = await seedStage2BBFixture({ suffix: 'fail2_predial', campaignOverrides: { language: 'ta' } });
    await AiAgent.updateOne({ _id: f2.agent._id }, { $set: { supportedLanguages: ['en'] } });
    // Bypass agent update version mismatch by calling bridge where Python rejects language 422
    const lease2 = await (async () => {
      await CampaignLead.updateOne({ campaignId: f2.campaign._id }, {});
      await AiAgent.updateOne({ _id: f2.agent._id }, { $set: { supportedLanguages: ['ta', 'en', 'ta-en'] } });
      await enqueueCompliantCall({
        actor: f2.admin,
        payload: {
          campaignId: String(f2.campaign._id),
          leadId: String(f2.lead._id),
          agentId: String(f2.agent._id),
          idempotencyKey: `enq_f2_${f2.unique}`,
        },
      });
      return acquireCallQueueLease({
        actor: f2.admin,
        payload: { campaignId: String(f2.campaign._id), workerId: 'w-f2' },
      });
    })();
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: f2.admin,
          payload: {
            callQueueId: String(lease2.queueItem._id),
            leaseToken: lease2.leaseToken,
            operationId: lease2.operationId,
            fenceToken: lease2.fenceToken,
            dispatchIdempotencyKey: `disp_f2_${f2.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: {
            async executeSimulatedCall() {
              const err = new Error("Requested call language 'ta' is not supported by Agent.");
              err.statusCode = 422;
              err.code = 'UNSUPPORTED_AGENT_LANGUAGE';
              throw err;
            },
          },
        }),
      (err) => err && err.code === 'UNSUPPORTED_AGENT_LANGUAGE'
    );
    const f2QAfter = await CallQueue.findById(lease2.queueItem._id).lean();
    assert.equal(f2QAfter.status, 'failed');
    assert.equal(f2QAfter.activeSessionId, null);
    assert.equal(f2QAfter.pendingExecutionIdempotencyKey, null);

    // 3. LIVE PYTHON: Python creates call, Node callback endpoint returns 503 (`callback_failed`),
    // then retry uses same CallSession ID & same pendingExecutionIdempotencyKey -> Python returns existingCallReused: true!
    const f3 = await seedStage2BBFixture({ suffix: 'fail3_cbfail' });
    const adminToken3 = await loginBearer(app, f3.admin.email);
    await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken3}`)
      .send({
        campaignId: String(f3.campaign._id),
        leadId: String(f3.lead._id),
        agentId: String(f3.agent._id),
        idempotencyKey: `enq_f3_${f3.unique}`,
        cooldownMinutes: 5,
      });

    callbackFaultMode = 'fail_404';
    const cbFailAttempt1 = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken3}`)
      .send({
        campaignId: String(f3.campaign._id),
        workerId: 'w-f3-a1',
        dispatchIdempotencyKey: `disp_f3_a1_${f3.unique}`,
      });
    callbackFaultMode = 'none';
    assert.ok([404, 502, 503, 504].includes(cbFailAttempt1.status));

    const f3QMid = await CallQueue.findOne({ campaignId: f3.campaign._id }).lean();
    assert.equal(f3QMid.status, 'retry_scheduled');
    assert.ok(f3QMid.activeSessionId);
    const originalExecKey = f3QMid.pendingExecutionIdempotencyKey;
    assert.ok(originalExecKey);
    const f3OriginalSessionId = String(f3QMid.activeSessionId);
    const f3SessMid = await CallSession.findById(f3OriginalSessionId).lean();
    assert.equal(f3SessMid.status, 'prepared');
    const f3Att1 = await CallAttempt.findOne({ callSessionId: f3OriginalSessionId, attemptNumber: 1 }).lean();
    assert.equal(f3Att1.status, 'interrupted');

    // Cooldown elapses -> Attempt #2 executes against LIVE FastAPI -> Python reuses exact session (existingCallReused: true) & delivers webhook!
    await CallQueue.updateOne({ _id: f3QMid._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await CallAttempt.updateOne({ _id: f3Att1._id }, { $set: { startedAt: new Date(Date.now() - 10 * 60 * 1000) } });
    const cbRetry2 = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken3}`)
      .send({
        campaignId: String(f3.campaign._id),
        workerId: 'w-f3-a2',
        dispatchIdempotencyKey: `disp_f3_a2_${f3.unique}`,
      });
    assert.equal(cbRetry2.status, 200);
    assert.equal(cbRetry2.body.callSession._id, f3OriginalSessionId);
    assert.equal(cbRetry2.body.callSession.idempotentReplayFromEngine, true);
    assert.ok(cbRetry2.body.callSession.providerCallId);
    assert.equal(cbRetry2.body.callSession.telephonyState, 'initiated');
    assert.equal(cbRetry2.body.callSession.lastWebhookSequence, 1);
    assert.equal(cbRetry2.body.callAttempt.attemptNumber, 2);
    assert.equal(cbRetry2.body.queueItem.status, 'prepared');
    assert.equal(cbRetry2.body.queueItem.pendingExecutionIdempotencyKey, originalExecKey);
    assert.equal(await CallSession.countDocuments({ callQueueId: f3QMid._id }), 1);

    // 4. Callback succeeds BEFORE Node response times out -> state stays webhook-owned (NOT reverted to retry_scheduled)
    const f4 = await seedStage2BBFixture({ suffix: 'fail4_cb_ok_timeout' });
    await enqueueCompliantCall({
      actor: f4.admin,
      payload: {
        campaignId: String(f4.campaign._id),
        leadId: String(f4.lead._id),
        agentId: String(f4.agent._id),
        idempotencyKey: `enq_f4_${f4.unique}`,
      },
    });
    const lease4 = await acquireCallQueueLease({
      actor: f4.admin,
      payload: { campaignId: String(f4.campaign._id), workerId: 'w-f4' },
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: f4.admin,
          payload: {
            callQueueId: String(lease4.queueItem._id),
            leaseToken: lease4.leaseToken,
            operationId: lease4.operationId,
            fenceToken: lease4.fenceToken,
            dispatchIdempotencyKey: `disp_f4_${f4.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: {
            async executeSimulatedCall(execPayload) {
              // Python sends callback via HTTP BEFORE Node times out waiting for HTTP response
              const liveBridgeReal = createAiEngineBridge({
                baseUrl: `http://127.0.0.1:${fastapiPort}`,
                secret: TEST_BRIDGE_SECRET,
                timeoutMs: 10000,
              });
              await liveBridgeReal.executeSimulatedCall(execPayload, {
                correlationId: execPayload.correlationId,
              });
              const timeoutErr = new Error('Simulated Node socket timeout waiting for response');
              timeoutErr.statusCode = 504;
              timeoutErr.code = CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT;
              throw timeoutErr;
            },
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT
    );
    const f4Sess = await CallSession.findOne({ callQueueId: lease4.queueItem._id }).lean();
    const f4Q = await CallQueue.findById(lease4.queueItem._id).lean();
    assert.ok(f4Sess.providerCallId);
    assert.equal(f4Sess.telephonyState, 'initiated');
    assert.equal(f4Sess.lastWebhookSequence, 1);
    assert.equal(f4Q.status, 'prepared');

    // 5. Node receives Python HTTP 200, post-HTTP finalization TX fails -> clean rollback, no corrupted partial finalization
    const f5 = await seedStage2BBFixture({ suffix: 'fail5_posttx' });
    await enqueueCompliantCall({
      actor: f5.admin,
      payload: {
        campaignId: String(f5.campaign._id),
        leadId: String(f5.lead._id),
        agentId: String(f5.agent._id),
        idempotencyKey: `enq_f5_${f5.unique}`,
      },
    });
    const lease5 = await acquireCallQueueLease({
      actor: f5.admin,
      payload: { campaignId: String(f5.campaign._id), workerId: 'w-f5' },
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: f5.admin,
          payload: {
            callQueueId: String(lease5.queueItem._id),
            leaseToken: lease5.leaseToken,
            operationId: lease5.operationId,
            fenceToken: lease5.fenceToken,
            dispatchIdempotencyKey: `disp_f5_${f5.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: createAiEngineBridge({
            baseUrl: `http://127.0.0.1:${fastapiPort}`,
            secret: TEST_BRIDGE_SECRET,
            timeoutMs: 10000,
          }),
          _testHooks: {
            async failAfterPythonBeforeFinalize() {
              throw new Error('Injected post-HTTP finalization rollback failure');
            },
          },
        }),
      /Injected post-HTTP finalization rollback failure/
    );
    const f5QAfter = await CallQueue.findById(lease5.queueItem._id).lean();
    assert.ok(f5QAfter.pendingExecutionIdempotencyKey);
    assert.ok(f5QAfter.activeSessionId);
  });

  await t.test('H. Compliance races: opt-out & campaign pause before lease, before Gate #2, and during Python HTTP call', async () => {
    await clearQueuesAndCalls();
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

    // 1. Opt-out during Python HTTP call -> finalizer fails with 409 LEAD_OPTED_OUT, cancels queue/session, flushes terminate
    const r1 = await seedStage2BBFixture({ suffix: 'race_opt_http' });
    await enqueueCompliantCall({
      actor: r1.admin,
      payload: {
        campaignId: String(r1.campaign._id),
        leadId: String(r1.lead._id),
        agentId: String(r1.agent._id),
        idempotencyKey: `enq_r1_${r1.unique}`,
      },
    });
    const leaseR1 = await acquireCallQueueLease({
      actor: r1.admin,
      payload: { campaignId: String(r1.campaign._id), workerId: 'w-r1' },
    });
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: r1.admin,
          payload: {
            callQueueId: String(leaseR1.queueItem._id),
            leaseToken: leaseR1.leaseToken,
            operationId: leaseR1.operationId,
            fenceToken: leaseR1.fenceToken,
            dispatchIdempotencyKey: `disp_r1_${r1.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: liveBridge,
          _testHooks: {
            async beforePostHttpFinalize() {
              await runInMongoTransaction(
                (session) =>
                  propagateLeadOptOutInTx({
                    leadId: r1.lead._id,
                    reason: 'Concurrent opt-out mid-HTTP',
                    actor: r1.admin,
                    session,
                  }),
                { requireTransaction: true }
              );
            },
          },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
    );
    const r1SessAfter = await CallSession.findOne({ callQueueId: leaseR1.queueItem._id }).lean();
    assert.equal(r1SessAfter.status, 'cancelled');
    assert.equal(r1SessAfter.optOutDetected, true);
    assert.equal(r1SessAfter.providerTerminationStatus, 'completed');

    // 2. Campaign paused before lease -> dispatch-next returns acquired: false
    const r2 = await seedStage2BBFixture({ suffix: 'race_camp_pause' });
    await enqueueCompliantCall({
      actor: r2.admin,
      payload: {
        campaignId: String(r2.campaign._id),
        leadId: String(r2.lead._id),
        agentId: String(r2.agent._id),
        idempotencyKey: `enq_r2_${r2.unique}`,
      },
    });
    await Campaign.updateOne({ _id: r2.campaign._id }, { $set: { status: 'paused', pausedAt: new Date() } });
    const adminR2Token = await loginBearer(app, r2.admin.email);
    const pausedDisp = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminR2Token}`)
      .send({
        campaignId: String(r2.campaign._id),
        workerId: 'w-paused',
        dispatchIdempotencyKey: `disp_paused_${r2.unique}`,
      });
    assert.equal(pausedDisp.status, 200);
    assert.equal(pausedDisp.body.acquired, false);

    // 3. Campaign paused between lease and Gate #2 -> Gate #2 blocks CAMPAIGN_NOT_ACTIVE without calling Python
    await Campaign.updateOne({ _id: r2.campaign._id }, { $set: { status: 'active' } });
    const leaseR2 = await acquireCallQueueLease({
      actor: r2.admin,
      payload: { campaignId: String(r2.campaign._id), workerId: 'w-r2-gate2' },
    });
    await Campaign.updateOne({ _id: r2.campaign._id }, { $set: { status: 'paused', pausedAt: new Date() } });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: r2.admin,
          payload: {
            callQueueId: String(leaseR2.queueItem._id),
            leaseToken: leaseR2.leaseToken,
            operationId: leaseR2.operationId,
            fenceToken: leaseR2.fenceToken,
            dispatchIdempotencyKey: `disp_r2_g2_${r2.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: {
            async executeSimulatedCall() {
              throw new Error('Python MUST NOT be called when Gate #2 detects paused campaign');
            },
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE
    );

    // 4. Campaign paused during Python HTTP call -> finalizer aborts with 409 CAMPAIGN_NOT_ACTIVE without reviving
    const r3 = await seedStage2BBFixture({ suffix: 'race_camp_http' });
    await enqueueCompliantCall({
      actor: r3.admin,
      payload: {
        campaignId: String(r3.campaign._id),
        leadId: String(r3.lead._id),
        agentId: String(r3.agent._id),
        idempotencyKey: `enq_r3_${r3.unique}`,
      },
    });
    const leaseR3 = await acquireCallQueueLease({
      actor: r3.admin,
      payload: { campaignId: String(r3.campaign._id), workerId: 'w-r3-http' },
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: r3.admin,
          payload: {
            callQueueId: String(leaseR3.queueItem._id),
            leaseToken: leaseR3.leaseToken,
            operationId: leaseR3.operationId,
            fenceToken: leaseR3.fenceToken,
            dispatchIdempotencyKey: `disp_r3_http_${r3.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: liveBridge,
          _testHooks: {
            async beforePostHttpFinalize() {
              await Campaign.updateOne(
                { _id: r3.campaign._id },
                { $set: { status: 'paused', pausedAt: new Date() } }
              );
            },
          },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE
    );
  });

  await t.test('I. Standalone MongoDB fails closed 503 TRANSACTIONS_UNSUPPORTED on dispatch-next', async (tI) => {
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    tI.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;
    const admin = await User.create({
      name: 'Standalone 2BB Admin',
      email: `standalone-2bb-${Date.now()}@wegrow.test`,
      passwordHash: await hashPassword('Standalone2BBPass!'),
      role: ROLES.ADMIN,
      permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
      isActive: true,
    });
    const token = await (async () => {
      const r = await request(app)
        .post('/api/auth/login')
        .set('X-Auth-Client', 'bearer')
        .send({ email: admin.email, password: 'Standalone2BBPass!' });
      return r.body.token;
    })();

    const res = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${token}`)
      .send({
        workerId: 'standalone-worker',
        dispatchIdempotencyKey: `disp_sa_2bb_${Date.now()}`,
      });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'TRANSACTIONS_UNSUPPORTED');
  });

  await t.test('J. C1 regression: async_webhook early terminal & failure callbacks preserve outcome without 409', async () => {
    await clearQueuesAndCalls();
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // 1) Live Python failure modes firing real async webhooks before Phase 3B finalization
    const liveModes = [
      { mode: 'network_error', expectedQueueStatus: 'retry_scheduled', expectedCycle: 2 },
      { mode: 'provider_timeout', expectedQueueStatus: 'retry_scheduled', expectedCycle: 2 },
      { mode: 'invalid_number', expectedQueueStatus: 'failed', expectedCycle: 1 },
    ];

    for (const tc of liveModes) {
      const fx = await seedStage2BBFixture({ suffix: `c1_live_${tc.mode}` });
      await enqueueCompliantCall({
        actor: fx.admin,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.lead._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_c1_${tc.mode}_${fx.unique}`,
        },
      });
      const adminToken = await loginBearer(app, fx.admin.email);
      const dispKey = `disp_c1_${tc.mode}_${fx.unique}`;

      const res1 = await request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaign._id),
          workerId: `w-c1-${tc.mode}`,
          dispatchIdempotencyKey: dispKey,
          mode: 'simulated_fastapi',
          dispatchMode: 'async_webhook',
          simulationFailureMode: tc.mode,
        });
      assert.equal(res1.status, 200, `${tc.mode}: expected 200, got ${res1.status} (${JSON.stringify(res1.body)})`);
      assert.equal(res1.body.acquired, true);

      // Replay returns cached idempotent response cleanly
      const resReplay = await request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaign._id),
          workerId: `w-c1-${tc.mode}`,
          dispatchIdempotencyKey: dispKey,
          mode: 'simulated_fastapi',
          dispatchMode: 'async_webhook',
          simulationFailureMode: tc.mode,
        });
      assert.equal(resReplay.status, 200);
      assert.equal(resReplay.body.idempotentReplay, true);

      const qAfter = await CallQueue.findById(res1.body.queueItem._id).lean();
      assert.equal(qAfter.status, tc.expectedQueueStatus);
      assert.equal(qAfter.logicalAttemptCycle, tc.expectedCycle);

      const attAfter = await CallAttempt.findById(res1.body.callAttempt._id).lean();
      assert.ok(attAfter.providerCallId);
      assert.equal(attAfter.providerName, 'simulated_local_adapter');

      const idemStorageKey = require('crypto')
        .createHash('sha256')
        .update(`call_dispatch_next:${dispKey}`)
        .digest('hex');
      const idemAfter = await OperationIdempotency.findOne({
        scope: 'call_dispatch_next',
        idempotencyKey: idemStorageKey,
      }).lean();
      assert.equal(idemAfter.status, 'completed');
    }

    // 2) Concurrent early callbacks delivered right before Phase 3B finalization
    const concurrentEvents = [
      { label: 'busy', telephonyState: 'busy', eventType: 'call.busy.simulated', expectedQueue: 'retry_scheduled' },
      { label: 'no_answer', telephonyState: 'no_answer', eventType: 'call.no_answer.simulated', expectedQueue: 'retry_scheduled' },
      { label: 'rejected', telephonyState: 'rejected', eventType: 'call.rejected.simulated', expectedQueue: 'failed' },
      { label: 'mid_call_disconnect', telephonyState: 'interrupted', eventType: 'call.interrupted.simulated', expectedQueue: 'retry_scheduled' },
    ];

    for (const tc of concurrentEvents) {
      const fx = await seedStage2BBFixture({ suffix: `c1_conc_${tc.label}` });
      await enqueueCompliantCall({
        actor: fx.admin,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.lead._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_c1_conc_${tc.label}_${fx.unique}`,
        },
      });
      const lease = await acquireCallQueueLease({
        actor: fx.admin,
        payload: { campaignId: String(fx.campaign._id), workerId: `w-conc-${tc.label}` },
      });

      const prepRes = await prepareCallDispatch({
        actor: fx.admin,
        payload: {
          callQueueId: String(lease.queueItem._id),
          leaseToken: lease.leaseToken,
          operationId: lease.operationId,
          fenceToken: lease.fenceToken,
          dispatchIdempotencyKey: `disp_c1_conc_${tc.label}_${fx.unique}`,
          mode: 'simulated_fastapi',
          dispatchMode: 'async_webhook',
        },
        bridgeService: liveBridge,
        _testHooks: {
          async beforePostHttpFinalize(ctx) {
            const sessDoc = await CallSession.findOne({ callQueueId: lease.queueItem._id }).lean();
            await processInternalCallEvent({
              payload: {
                providerName: 'simulated_local_adapter',
                providerEventId: `evt_conc_${tc.label}_${fx.unique}`,
                providerCallId:
                  ctx?.bridgeExecution?.providerCallId ||
                  sessDoc.providerCallId ||
                  `sim_conc_${tc.label}_${fx.unique}`,
                callSessionId: String(sessDoc._id),
                eventType: tc.eventType,
                telephonyState: tc.telephonyState,
                sequenceNumber: 2,
                eventTimestamp: new Date().toISOString(),
              },
            });
          },
        },
      });
      assert.equal(prepRes.idempotentReplay, false);
      const qFinal = await CallQueue.findById(lease.queueItem._id).lean();
      assert.equal(qFinal.status, tc.expectedQueue);
      assert.ok(prepRes.callAttempt.providerCallId);
    }

    // 3) Stale lease / recovery advancing recoveryCount during Phase 2 HTTP must STILL fail with 409
    const fxStale = await seedStage2BBFixture({ suffix: 'c1_stale_rec' });
    await enqueueCompliantCall({
      actor: fxStale.admin,
      payload: {
        campaignId: String(fxStale.campaign._id),
        leadId: String(fxStale.lead._id),
        agentId: String(fxStale.agent._id),
        idempotencyKey: `enq_c1_stale_${fxStale.unique}`,
      },
    });
    const staleLease = await acquireCallQueueLease({
      actor: fxStale.admin,
      payload: { campaignId: String(fxStale.campaign._id), workerId: 'w-c1-stale' },
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fxStale.admin,
          payload: {
            callQueueId: String(staleLease.queueItem._id),
            leaseToken: staleLease.leaseToken,
            operationId: staleLease.operationId,
            fenceToken: staleLease.fenceToken,
            dispatchIdempotencyKey: `disp_c1_stale_${fxStale.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: liveBridge,
          _testHooks: {
            async beforePostHttpFinalize() {
              await CallQueue.updateOne(
                { _id: staleLease.queueItem._id },
                {
                  $set: {
                    status: 'pending',
                    leaseToken: null,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    operationId: null,
                  },
                  $inc: { fenceToken: 1, recoveryCount: 1 },
                }
              );
            },
          },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE
    );
  });
});
