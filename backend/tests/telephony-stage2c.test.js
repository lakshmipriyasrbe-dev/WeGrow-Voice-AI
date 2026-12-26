const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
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
const { ROLES, PERMISSIONS, getDefaultPermissionsForRole } = require('../src/config/permissions');
const { hashPassword } = require('../src/utils/password');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { signInternalRequest } = require('../src/utils/internalServiceAuth');
const { getTodayCalendarDateKey, DEFAULT_TIMEZONE } = require('../src/utils/campaignSchedule');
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
  cancelCallSession,
  reconcileStaleAndPendingRecoveries,
} = require('../src/services/callingComplianceService');
const { processSimulatedTurn } = require('../src/services/conversationTurnService');
const { processSimulatedSpeechTurn } = require('../src/services/speechTurnService');
const { transitionCampaignLifecycle } = require('../src/services/campaignService');
const { processInternalCallEvent } = require('../src/services/telephonyEventService');
const { createAiEngineBridge } = require('../src/services/aiEngineBridgeService');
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
const ConversationTurn = require('../src/models/ConversationTurn');
const SpeechTurnStaging = require('../src/models/SpeechTurnStaging');
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');

const TEST_BRIDGE_SECRET = 'stage2c_internal_hmac_secret_min_32_characters_001';

function shiftCalendarDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function buildValidWavPcm16Buffer(durationSamples = 1600, sampleRate = 16000, channels = 1) {
  const dataBytes = durationSamples * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // AudioFormat = PCM (1)
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34); // BitsPerSample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

async function loginBearer(app, email, password = 'WeGrowStage2CTestPass123!') {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function seedStage2CFixture({ suffix = '01' } = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const startDate = shiftCalendarDateKey(todayIst, -2);
  const endDate = shiftCalendarDateKey(todayIst, 10);
  const now = new Date();
  const pwHash = await hashPassword('WeGrowStage2CTestPass123!');

  const admin = await User.create({
    name: `Admin ${unique}`,
    email: `admin-2c-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staffAssigned = await User.create({
    name: `Staff Assigned ${unique}`,
    email: `staff-a-2c-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const staffNoPerm = await User.create({
    name: `Staff NoPerm ${unique}`,
    email: `staff-np-2c-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: [PERMISSIONS.DASHBOARD_READ, PERMISSIONS.LEADS_READ, PERMISSIONS.CAMPAIGNS_READ],
    isActive: true,
  });

  const raw1 = `98765${String(10000 + Math.floor(Math.random() * 89999))}`;
  const raw2 = `98764${String(10000 + Math.floor(Math.random() * 89999))}`;

  const lead1 = await Lead.create({
    studentName: `Student Visible ${unique}`,
    rawMobile: raw1,
    normalizedMobile: `+91${raw1}`,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2C-A-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const lead2 = await Lead.create({
    studentName: `SecretUnassignedStudent ${unique}`,
    rawMobile: raw2,
    normalizedMobile: `+91${raw2}`,
    course: 'AI & Data Science',
    qualification: 'B.Tech',
    preferredLanguage: 'en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2C-B-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const series = await KnowledgeSeries.create({
    slug: `fswd-2c-${unique}`,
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

  const linkedKb = [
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
    name: `Agent 2C ${unique}`,
    slug: `agent-2c-${unique}`,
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
    linkedKnowledgeVersions: linkedKb,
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

  await AiAgentVersion.create({
    agentId: agent._id,
    version: 1,
    operationId: `op_2c_ver_${unique}`,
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
      linkedKnowledgeVersions: linkedKb,
    },
    committedAt: now,
    createdBy: admin._id,
  });

  const campaignAssigned = await Campaign.create({
    name: `Assigned Campaign ${unique}`,
    description: 'Staff Assigned Outreach',
    objective: 'Admissions guidance',
    language: 'ta-en',
    status: 'active',
    assignedStaff: [staffAssigned._id],
    startDate,
    endDate,
    callingWindow: {
      startTime: '00:00',
      endTime: '23:59',
      timezone: DEFAULT_TIMEZONE,
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    },
    callingPolicy: { maxAttemptsPerCampaignLead: 3, minAttemptCooldownMinutes: 5 },
    createdBy: admin._id,
  });

  const campaignUnassigned = await Campaign.create({
    name: `Unassigned Campaign ${unique}`,
    description: 'Admin-only Outreach',
    objective: 'Admissions guidance',
    language: 'ta-en',
    status: 'active',
    assignedStaff: [],
    startDate,
    endDate,
    callingWindow: {
      startTime: '00:00',
      endTime: '23:59',
      timezone: DEFAULT_TIMEZONE,
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    },
    callingPolicy: { maxAttemptsPerCampaignLead: 3, minAttemptCooldownMinutes: 5 },
    createdBy: admin._id,
  });

  await CampaignLead.create({
    campaignId: campaignAssigned._id,
    leadId: lead1._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: admin._id,
  });

  await CampaignLead.create({
    campaignId: campaignUnassigned._id,
    leadId: lead2._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: admin._id,
  });

  return {
    unique,
    now,
    admin,
    staffAssigned,
    staffNoPerm,
    lead1,
    lead2,
    raw1,
    raw2,
    agent,
    campaignAssigned,
    campaignUnassigned,
  };
}

test('Module 7 Stage 2C: Call history, detail, follow-up, manual cancel, turn fencing & recover-stale APIs', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2CTest' });
  const fastapiPort = await getFreePort();
  const callbackPort = await getFreePort();
  let fastapiProc = null;
  let callbackServer = null;

  const app = createApp({ enableLoginRateLimit: false });
  const callbackEndpointUrl = `http://127.0.0.1:${callbackPort}/api/internal/call-events`;

  const prevEnv = {
    FASTAPI_BASE_URL: process.env.FASTAPI_BASE_URL,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
    INTERNAL_CALL_EVENTS_CALLBACK_URL: process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL,
  };

  process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;
  process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = callbackEndpointUrl;

  callbackServer = http.createServer(app);
  await new Promise((resolve) => callbackServer.listen(callbackPort, '127.0.0.1', resolve));
  fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);

  t.after(async () => {
    await stopTempFastApiServer(fastapiProc);
    if (callbackServer) {
      await new Promise((resolve) => callbackServer.close(resolve));
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rsMongo.stop();
  });

  await Promise.all([
    User.syncIndexes(),
    Lead.syncIndexes(),
    Campaign.syncIndexes(),
    CampaignLead.syncIndexes(),
    KnowledgeSeries.syncIndexes(),
    KnowledgeBase.syncIndexes(),
    AiAgent.syncIndexes(),
    AiAgentVersion.syncIndexes(),
    OperationIdempotency.syncIndexes(),
    InternalAuthNonce.syncIndexes(),
    ProviderWebhookEvent.syncIndexes(),
    ConversationTurn.syncIndexes(),
    SpeechTurnStaging.syncIndexes(),
    CallQueue.syncIndexes(),
    CallSession.syncIndexes(),
    CallAttempt.syncIndexes(),
  ]);

  async function clearAll() {
    await Promise.all([
      User.deleteMany({}),
      Lead.deleteMany({}),
      Campaign.deleteMany({}),
      CampaignLead.deleteMany({}),
      KnowledgeSeries.deleteMany({}),
      KnowledgeBase.deleteMany({}),
      AiAgent.deleteMany({}),
      AiAgentVersion.deleteMany({}),
      AuditLog.deleteMany({}),
      OperationIdempotency.deleteMany({}),
      InternalAuthNonce.deleteMany({}),
      ProviderWebhookEvent.deleteMany({}),
      ConversationTurn.deleteMany({}),
      SpeechTurnStaging.deleteMany({}),
      CallQueue.deleteMany({}),
      CallSession.deleteMany({}),
      CallAttempt.deleteMany({}),
    ]);
  }

  async function enqueueAndDispatch({
    actor,
    campaign,
    lead,
    agent,
    now,
    suffix,
    mode = 'simulated_fastapi',
    markAnswered = false,
    bridgeService = undefined,
  }) {
    const liveBridge =
      bridgeService ||
      createAiEngineBridge({
        baseUrl: `http://127.0.0.1:${fastapiPort}`,
        secret: TEST_BRIDGE_SECRET,
        timeoutMs: 10000,
      });

    await enqueueCompliantCall({
      actor,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_${suffix}_${Date.now()}_${Math.random()}`,
        cooldownMinutes: 5,
      },
    });

    if (mode === 'compliance_dry_run') {
      const lease = await acquireCallQueueLease({
        actor,
        now,
        payload: { campaignId: String(campaign._id), workerId: 'w-dry' },
      });
      return prepareCallDispatch({
        actor,
        now,
        payload: {
          callQueueId: String(lease.queueItem._id),
          leaseToken: lease.leaseToken,
          operationId: lease.operationId,
          fenceToken: lease.fenceToken,
          dispatchIdempotencyKey: `disp_dry_${suffix}_${Date.now()}_${Math.random()}`,
          mode: 'compliance_dry_run',
        },
      });
    }

    const dispRes = await dispatchNextQueuedCall({
      actor,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'w-2c-sim',
        dispatchIdempotencyKey: `disp_sim_${suffix}_${Date.now()}_${Math.random()}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });

    if (markAnswered && dispRes?.callSession) {
      await processInternalCallEvent({
        now,
        payload: {
          providerName: 'simulated_local_adapter',
          providerEventId: `evt_ans_${suffix}_${Date.now()}_${Math.random()}`,
          providerCallId: dispRes.callSession.providerCallId,
          callSessionId: String(dispRes.callSession._id),
          eventType: 'call.answered.simulated',
          telephonyState: 'answered',
          sequenceNumber: 2,
          eventTimestamp: now.toISOString(),
        },
      });
    }

    return dispRes;
  }

  await t.test('1. GET /api/calls, GET /api/calls/:id, filters, route order, Staff isolation & zero PII leaks', async () => {
    await clearAll();
    const fx = await seedStage2CFixture({ suffix: 'list_detail' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staffAssigned.email);
    const staffNoPermToken = await loginBearer(app, fx.staffNoPerm.email);

    const d1 = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: fx.now,
      suffix: 'c1',
      markAnswered: true,
    });
    const d2 = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: new Date(fx.now.getTime() + 1000),
      suffix: 'c2',
    });

    // Execute one turn on d1 so turnsCount and CallSession fields populate cleanly
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    await processSimulatedTurn({
      actor: fx.admin,
      callSessionId: String(d1.callSession._id),
      payload: {
        turnId: 'turn_2c_list_01',
        studentMessage: 'Course fees evvalavu?',
        language: 'ta-en',
      },
      bridgeClient: liveBridge,
    });

    // Flag d2 for handover for filter test
    await CallSession.updateOne(
      { _id: d2.callSession._id },
      { $set: { requiresHumanHandover: true, handoverReason: 'Fee clarification' } }
    );

    // Admin list paginated + filters
    const adminList = await request(app)
      .get('/api/calls?page=1&limit=10')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminList.status, 200);
    assert.equal(adminList.body.items.length, 2);
    assert.equal(adminList.body.pagination.total, 2);

    const serializedAll = JSON.stringify(adminList.body);
    assert.equal(serializedAll.includes(fx.raw1), false);
    assert.equal(serializedAll.includes(fx.raw2), false);
    assert.equal(serializedAll.includes('dialedMobileHash'), false);
    assert.equal(serializedAll.includes('pendingTurnLeaseToken'), false);
    assert.equal(serializedAll.includes('terminationClaimToken'), false);

    // Filter requiresHumanHandover=true
    const handoverFilter = await request(app)
      .get('/api/calls?requiresHumanHandover=true')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(handoverFilter.status, 200);
    assert.equal(handoverFilter.body.items.length, 1);
    assert.equal(handoverFilter.body.items[0]._id, String(d2.callSession._id));

    // Escaped search regex on Campaign 1 student
    const searchAssigned = await request(app)
      .get(`/api/calls?search=${encodeURIComponent('Student Visible')}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(searchAssigned.status, 200);
    assert.equal(searchAssigned.body.items.length, 1);
    assert.equal(searchAssigned.body.items[0]._id, String(d1.callSession._id));

    // Staff scoped isolation: search for Campaign 2's student MUST return 0 items!
    const staffSearchUnassigned = await request(app)
      .get('/api/calls?search=SecretUnassignedStudent')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffSearchUnassigned.status, 200);
    assert.equal(staffSearchUnassigned.body.items.length, 0);
    assert.equal(staffSearchUnassigned.body.pagination.total, 0);

    // Staff filtering explicitly by unassigned campaignId denied 403
    const staffCampDenied = await request(app)
      .get(`/api/calls?campaignId=${fx.campaignUnassigned._id}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffCampDenied.status, 403);

    // Staff missing calls:read denied 403
    const staffNoPermRes = await request(app)
      .get('/api/calls')
      .set('Authorization', `Bearer ${staffNoPermToken}`);
    assert.equal(staffNoPermRes.status, 403);

    // Detail endpoint contract verification + turnsCount parity + zero leaseToken on /turns
    // Also verify Admin vs Staff consentSnapshot privacy parity & spaced/hyphenated handoverReason redaction
    await CallSession.collection.updateOne(
      { _id: d1.callSession._id },
      {
        $set: {
          handoverReason: 'Call back +91 98765 43210 or 98765-11223 or 9876543210 urgently',
        },
      }
    );

    const adminDetailOk = await request(app)
      .get(`/api/calls/${d1.callSession._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminDetailOk.status, 200);
    assert.equal(adminDetailOk.body.attempts.length, 1);
    assert.equal(adminDetailOk.body.attempts[0].consentSnapshot?.consentStatus, 'granted');
    assert.equal(Boolean(adminDetailOk.body.attempts[0].consentSnapshot?.consentEvidenceRef), true);
    assert.equal(Boolean(adminDetailOk.body.attempts[0].consentSnapshot?.consentSource), true);
    assert.equal(adminDetailOk.body.callSession.handoverReason.includes('98765'), false);
    assert.equal(adminDetailOk.body.callSession.handoverReason.includes('43210'), false);
    assert.equal(adminDetailOk.body.callSession.handoverReason.includes('[REDACTED_PHONE]'), true);

    const staffDetailOk = await request(app)
      .get(`/api/calls/${d1.callSession._id}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDetailOk.status, 200);
    assert.equal(staffDetailOk.body.callSession._id, String(d1.callSession._id));
    assert.equal(staffDetailOk.body.campaign._id, String(fx.campaignAssigned._id));
    assert.equal(staffDetailOk.body.lead.maskedMobile.startsWith('+91XXXXXX'), true);
    assert.equal(staffDetailOk.body.lead.normalizedMobile, undefined);
    assert.equal(staffDetailOk.body.lead.rawMobile, undefined);
    assert.equal(staffDetailOk.body.lead.consentEvidenceRef, undefined);
    assert.equal(staffDetailOk.body.agent._id, String(fx.agent._id));
    assert.equal(staffDetailOk.body.attempts.length, 1);
    assert.equal(staffDetailOk.body.attempts[0].dialedMobileHash, undefined);
    assert.equal(staffDetailOk.body.attempts[0].consentSnapshot?.consentStatus, 'granted');
    assert.equal(staffDetailOk.body.attempts[0].consentSnapshot?.consentEvidenceRef, undefined);
    assert.equal(staffDetailOk.body.attempts[0].consentSnapshot?.consentSource, undefined);
    assert.equal(staffDetailOk.body.attempts[0].consentSnapshot?.consentRecordedAt, undefined);
    assert.equal(staffDetailOk.body.callSession.handoverReason.includes('98765'), false);
    assert.equal(staffDetailOk.body.callSession.handoverReason.includes('[REDACTED_PHONE]'), true);
    assert.equal(staffDetailOk.body.turnsCount, 2);

    const staffListCheck = await request(app)
      .get('/api/calls')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffListCheck.status, 200);
    const listedD1 = staffListCheck.body.items.find((row) => row._id === String(d1.callSession._id));
    assert.ok(listedD1);
    assert.equal(listedD1.consentSnapshot, undefined);
    assert.equal(listedD1.handoverReason.includes('98765'), false);
    assert.equal(listedD1.handoverReason.includes('[REDACTED_PHONE]'), true);

    const adminTurnsRes = await request(app)
      .get(`/api/calls/${d1.callSession._id}/turns`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminTurnsRes.status, 200);
    assert.equal(Boolean(adminTurnsRes.body.callSession.consentSnapshot?.consentEvidenceRef), true);

    const turnsRes = await request(app)
      .get(`/api/calls/${d1.callSession._id}/turns`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(turnsRes.status, 200);
    assert.equal(turnsRes.body.callSession.pendingTurnLeaseToken, undefined);
    assert.equal(turnsRes.body.callSession.consentSnapshot?.consentStatus, 'granted');
    assert.equal(turnsRes.body.callSession.consentSnapshot?.consentEvidenceRef, undefined);
    assert.equal(turnsRes.body.callSession.consentSnapshot?.consentSource, undefined);
    assert.equal(turnsRes.body.callSession.consentSnapshot?.consentRecordedAt, undefined);
    assert.equal(turnsRes.body.callSession.handoverReason.includes('98765'), false);
    assert.equal(turnsRes.body.callSession.handoverReason.includes('[REDACTED_PHONE]'), true);

    await CallSession.collection.updateOne(
      { _id: d1.callSession._id },
      { $set: { handoverReason: '' } }
    );

    // Staff detail denied on unassigned campaign
    const staffDetailDenied = await request(app)
      .get(`/api/calls/${d2.callSession._id}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDetailDenied.status, 403);

    // Route & validation checks
    const badId = await request(app)
      .get('/api/calls/not-an-object-id')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(badId.status, 400);

    const missingId = await request(app)
      .get(`/api/calls/${new mongoose.Types.ObjectId()}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(missingId.status, 404);

    const badDateRange = await request(app)
      .get('/api/calls?dateFrom=2026-12-20&dateTo=2026-12-10')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(badDateRange.status, 400);

    const badUnknownQuery = await request(app)
      .get('/api/calls?unknownField=1')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(badUnknownQuery.status, 400);

    // Dashboard & Campaign call analytics are active in Module 9 while preserving simulation-only safety
    const dash = await request(app)
      .get('/api/dashboard/overview?range=7d')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dash.status, 200);
    assert.equal(dash.body.moduleAvailability.calls, true);
    assert.equal(dash.body.callAnalytics.available, true);
    assert.equal(dash.body.callAnalytics.isSimulatedOnly, true);
  });

  await t.test('2. PATCH /api/calls/:id/followup RBAC, CSRF, PII redaction & isolation from Lead/AI eligibility', async () => {
    await clearAll();
    const fx = await seedStage2CFixture({ suffix: 'followup' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staffAssigned.email);
    const staffNoPermToken = await loginBearer(app, fx.staffNoPerm.email);

    const d1 = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: fx.now,
      suffix: 'fu1',
    });
    const d2 = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: fx.now,
      suffix: 'fu2',
    });

    // Complete session 1 so we verify follow-up works on completed/cancelled sessions without re-enabling AI turns
    await cancelCallSession({
      actor: fx.admin,
      callSessionId: String(d1.callSession._id),
      payload: { reason: 'Ready for manual follow-up test' },
      bridgeService: createAiEngineBridge({
        baseUrl: `http://127.0.0.1:${fastapiPort}`,
        secret: TEST_BRIDGE_SECRET,
        timeoutMs: 10000,
      }),
    });

    // Cookie-mode CSRF failure verified cleanly
    const agentHttp = request.agent(app);
    const csrfGet = await agentHttp.get('/api/auth/csrf-token');
    assert.equal(csrfGet.status, 200);
    const loginCookie = await agentHttp
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfGet.body.csrfToken)
      .send({ email: fx.staffAssigned.email, password: 'WeGrowStage2CTestPass123!' });
    assert.equal(loginCookie.status, 200);

    const missingCsrfPatch = await agentHttp
      .patch(`/api/calls/${d1.callSession._id}/followup`)
      .send({ followUpStatus: 'scheduled', followUpNotes: 'Call back tomorrow' });
    assert.equal(missingCsrfPatch.status, 403);

    // Assigned Staff updates follow-up with PII in notes -> PII scrubbed cleanly
    const patchOk = await request(app)
      .patch(`/api/calls/${d1.callSession._id}/followup`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({
        followUpStatus: 'scheduled',
        followUpNotes: 'Call parent at 9876543210 or parent@example.com about fees',
      });
    assert.equal(patchOk.status, 200);
    assert.equal(patchOk.body.callSession.followUpStatus, 'scheduled');
    assert.equal(patchOk.body.callSession.followUpNotes.includes('9876543210'), false);
    assert.equal(patchOk.body.callSession.followUpNotes.includes('parent@example.com'), false);
    assert.equal(patchOk.body.callSession.followUpNotes.includes('[REDACTED_PHONE]'), true);
    assert.equal(patchOk.body.callSession.followUpNotes.includes('[REDACTED_EMAIL]'), true);

    // Verify AuditLog omits raw notes and raw phone
    const fuAudit = await AuditLog.findOne({
      action: 'CALL_FOLLOWUP_UPDATED',
      resourceId: String(d1.callSession._id),
    }).lean();
    assert.ok(fuAudit);
    assert.equal(JSON.stringify(fuAudit).includes('9876543210'), false);
    assert.equal(JSON.stringify(fuAudit).includes('parent@example.com'), false);

    // Lead status & DNC untouched; AI turns remain ineligible (409 SESSION_NOT_ELIGIBLE)
    const leadAfter = await Lead.findById(fx.lead1._id).lean();
    assert.equal(leadAfter.status, 'new');
    assert.equal(leadAfter.doNotCall, false);
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fx.admin,
          callSessionId: String(d1.callSession._id),
          payload: { turnId: 'turn_after_fu', studentMessage: 'Hello again' },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.SESSION_NOT_ELIGIBLE
    );

    // Unassigned Staff -> 403; Staff without permission -> 403; Strict Zod unknown key -> 400
    const unassignedPatch = await request(app)
      .patch(`/api/calls/${d2.callSession._id}/followup`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ followUpStatus: 'completed' });
    assert.equal(unassignedPatch.status, 403);

    const noPermPatch = await request(app)
      .patch(`/api/calls/${d1.callSession._id}/followup`)
      .set('Authorization', `Bearer ${staffNoPermToken}`)
      .send({ followUpStatus: 'completed' });
    assert.equal(noPermPatch.status, 403);

    const badStatusPatch = await request(app)
      .patch(`/api/calls/${d1.callSession._id}/followup`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ followUpStatus: 'invalid_val', extraKey: true });
    assert.equal(badStatusPatch.status, 400);
  });

  await t.test('3. POST /api/calls/:id/cancel lifecycle, termination failure/retry, handover/opt-out & zero cycle bump', async () => {
    await clearAll();
    const fx = await seedStage2CFixture({ suffix: 'cancel_life' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staffAssigned.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // 3A. compliance_dry_run cancellation
    const dryDisp = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: fx.now,
      suffix: 'dry',
      mode: 'compliance_dry_run',
    });

    // Staff denied on cancel (403)
    const staffCancelDeny = await request(app)
      .post(`/api/calls/${dryDisp.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ reason: 'Not allowed' });
    assert.equal(staffCancelDeny.status, 403);

    const dryCancelRes = await request(app)
      .post(`/api/calls/${dryDisp.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Manual dry cancel 9876543210' });
    assert.equal(dryCancelRes.status, 200);
    assert.equal(dryCancelRes.body.callSession.status, 'cancelled');
    assert.equal(dryCancelRes.body.callAttempt.status, 'cancelled');
    assert.equal(dryCancelRes.body.callQueue.status, 'cancelled');
    assert.equal(dryCancelRes.body.callQueue.logicalAttemptCycle, 1);
    assert.equal(JSON.stringify(dryCancelRes.body).includes('9876543210'), false);

    // Re-cancelling terminal session -> 409
    const reCancel = await request(app)
      .post(`/api/calls/${dryDisp.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(reCancel.status, 409);

    // 3B. simulated_fastapi cancellation where Python fails first -> preserves pendingExecutionIdempotencyKey -> retry completes with cycle=1
    const laterNow = new Date(fx.now.getTime() + 65 * 60 * 1000);
    const simDisp = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: laterNow,
      suffix: 'sim_fail_retry',
      bridgeService: liveBridge,
    });
    const origKey = simDisp.queueItem.pendingExecutionIdempotencyKey;
    assert.ok(origKey);

    // Flag handover to confirm cancellation preserves requiresHumanHandover & handover state
    await CallSession.updateOne(
      { _id: simDisp.callSession._id },
      {
        $set: {
          requiresHumanHandover: true,
          conversationStage: 'handover',
          telephonyState: 'handover',
          handoverReason: 'Fee escalation',
        },
      }
    );

    const failTermBridge = {
      async terminateSimulatedCall() {
        const err = new Error('Timeout');
        err.statusCode = 504;
        err.code = CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT;
        throw err;
      },
    };
    const simCancelFailedTerm = await cancelCallSession({
      actor: fx.admin,
      callSessionId: String(simDisp.callSession._id),
      payload: { reason: 'Manual cancel during handover' },
      bridgeService: failTermBridge,
      now: fx.now,
    });

    assert.equal(simCancelFailedTerm.callSession.status, 'cancelled');
    assert.equal(simCancelFailedTerm.callSession.requiresHumanHandover, true);
    assert.equal(simCancelFailedTerm.callSession.telephonyState, 'handover');
    assert.equal(simCancelFailedTerm.callSession.pendingProviderTermination, true);
    assert.equal(simCancelFailedTerm.callSession.providerTerminationStatus, 'failed');
    assert.equal(simCancelFailedTerm.callQueue.status, 'cancelled');
    assert.equal(simCancelFailedTerm.callQueue.pendingExecutionIdempotencyKey, origKey);
    assert.equal(simCancelFailedTerm.callQueue.logicalAttemptCycle, 1);

    // Recovery retries termination and settles cleanly with cycle STILL 1
    const recRes = await reconcileStaleAndPendingRecoveries({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaignAssigned._id), respectBackoff: false },
      bridgeService: liveBridge,
    });
    assert.equal(recRes.terminationsCompleted, 1);
    const qAfterRec = await CallQueue.findById(simDisp.queueItem._id).lean();
    assert.equal(qAfterRec.status, 'cancelled');
    assert.equal(qAfterRec.logicalAttemptCycle, 1);
    assert.equal(qAfterRec.pendingExecutionIdempotencyKey, null);

    // 3C. Cancelling a live simulated_fastapi session where optOutDetected=true preserves opted_out
    await Lead.updateOne(
      { _id: fx.lead2._id },
      { $set: { status: 'new', doNotCall: false, consentStatus: 'granted' } }
    );
    const optDisp = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: fx.now,
      suffix: 'opt_pres',
      bridgeService: liveBridge,
    });
    await CallSession.updateOne(
      { _id: optDisp.callSession._id },
      { $set: { optOutDetected: true, conversationStage: 'opted_out', telephonyState: 'opted_out' } }
    );
    const optCancel = await request(app)
      .post(`/api/calls/${optDisp.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Cancel after opt-out' });
    assert.equal(optCancel.status, 200);
    assert.equal(optCancel.body.callSession.telephonyState, 'opted_out');
    assert.equal(optCancel.body.callSession.providerTerminationStatus, 'completed');
    assert.equal(optCancel.body.callQueue.pendingExecutionIdempotencyKey, null);
    assert.equal(optCancel.body.callQueue.logicalAttemptCycle, 1);
  });

  await t.test('4. Active turn fencing (cancel vs conversation & speech turns), duplicate cancel & delayed webhook races', async () => {
    await clearAll();
    const fx = await seedStage2CFixture({ suffix: 'races' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // 4A. Concurrent cancel vs in-flight M6 text turn
    const dText = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: fx.now,
      suffix: 'turn_race',
      markAnswered: true,
      bridgeService: liveBridge,
    });

    const textTurnPaused = deferred();
    const textTurnRelease = deferred();
    const slowTextTurnPromise = processSimulatedTurn({
      actor: fx.admin,
      callSessionId: String(dText.callSession._id),
      payload: { turnId: 'turn_cancel_race_01', studentMessage: 'Tell me about fees' },
      bridgeClient: liveBridge,
      _testHooks: {
        async onAfterPythonCall() {
          textTurnPaused.resolve();
          await textTurnRelease.promise;
        },
      },
    });
    await textTurnPaused.promise;

    const cancelDuringText = await request(app)
      .post(`/api/calls/${dText.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Cancel beats in-flight turn' });
    assert.equal(cancelDuringText.status, 200);

    textTurnRelease.resolve();
    await assert.rejects(
      () => slowTextTurnPromise,
      (err) => err && (err.statusCode === 409 || err.code === CALLING_COMPLIANCE_ERRORS.STALE_TURN_LEASE)
    );
    assert.equal(
      await ConversationTurn.countDocuments({ callSessionId: dText.callSession._id, role: 'assistant' }),
      0
    );

    // Delayed webhook after completed cancel is ignored safely without reviving
    const lateWhAfterCancel = await processInternalCallEvent({
      now: fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_late_c_${fx.unique}`,
        providerCallId: dText.callSession.providerCallId,
        callSessionId: String(dText.callSession._id),
        eventType: 'call.completed.simulated',
        telephonyState: 'completed',
        sequenceNumber: 2,
        eventTimestamp: fx.now.toISOString(),
      },
    });
    assert.equal(lateWhAfterCancel.processingStatus, 'ignored_out_of_order');

    // 4B. Concurrent cancel vs in-flight M6 speech turn
    const dSpeech = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: fx.now,
      suffix: 'speech_race',
      markAnswered: true,
      bridgeService: liveBridge,
    });
    const speechPaused = deferred();
    const speechRelease = deferred();
    const wavBuf = buildValidWavPcm16Buffer();
    const slowSpeechPromise = processSimulatedSpeechTurn({
      actor: fx.admin,
      callSessionId: String(dSpeech.callSession._id),
      payload: {
        turnId: 'speech_cancel_race_01',
        audioFormat: 'wav',
        sampleRate: 16000,
        channels: 1,
        outputAudioFormat: 'wav',
        outputSampleRate: 16000,
        outputChannels: 1,
        mockScenario: 'tanglish_fees',
      },
      audioFile: { buffer: wavBuf, originalname: 'test.wav', mimetype: 'audio/wav' },
      bridgeClient: liveBridge,
      _testHooks: {
        async onAfterPythonCall() {
          speechPaused.resolve();
          await speechRelease.promise;
        },
      },
    });
    await speechPaused.promise;

    const cancelDuringSpeech = await cancelCallSession({
      actor: fx.admin,
      callSessionId: String(dSpeech.callSession._id),
      payload: { reason: 'Cancel beats speech turn' },
      bridgeService: liveBridge,
    });
    assert.equal(cancelDuringSpeech.callSession.status, 'cancelled');

    speechRelease.resolve();
    await assert.rejects(
      () => slowSpeechPromise,
      (err) => err && (err.statusCode === 409 || err.code === CALLING_COMPLIANCE_ERRORS.STALE_TURN_LEASE)
    );
    assert.equal(await ConversationTurn.countDocuments({ callSessionId: dSpeech.callSession._id }), 0);

    // 4C. Concurrent duplicate cancel -> strictly 1 succeeds (200), 1 rejected (409)
    await Lead.updateOne(
      { _id: fx.lead1._id },
      { $set: { status: 'new', doNotCall: false, consentStatus: 'granted' } }
    );
    const laterRaceNow = new Date(fx.now.getTime() + 65 * 60 * 1000);
    const dDup = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignAssigned,
      lead: fx.lead1,
      agent: fx.agent,
      now: laterRaceNow,
      suffix: 'dup_cancel',
      bridgeService: liveBridge,
    });
    const [dup1, dup2] = await Promise.all([
      request(app)
        .post(`/api/calls/${dDup.callSession._id}/cancel`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Cancel worker 1' }),
      request(app)
        .post(`/api/calls/${dDup.callSession._id}/cancel`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Cancel worker 2' }),
    ]);
    const dupStatuses = [dup1.status, dup2.status].sort();
    assert.deepEqual(dupStatuses, [200, 409]);

    // 4D. Delayed terminal webhook arriving while manually-cancelled simulated_fastapi session still pending termination
    const dWhCancel = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: laterRaceNow,
      suffix: 'wh_cancel',
      bridgeService: liveBridge,
    });
    await assert.rejects(
      () =>
        cancelCallSession({
          actor: fx.admin,
          callSessionId: String(dWhCancel.callSession._id),
          payload: { reason: 'Cancel before webhook' },
          bridgeService: liveBridge,
          _testHooks: {
            async afterCancelTxBeforeTerminationFlush() {
              throw new Error('SKIP_FLUSH');
            },
          },
        }),
      /SKIP_FLUSH/
    );
    const whResolveCancel = await processInternalCallEvent({
      now: fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_res_cancel_${fx.unique}`,
        providerCallId: dWhCancel.callSession.providerCallId,
        callSessionId: String(dWhCancel.callSession._id),
        eventType: 'call.completed.simulated',
        telephonyState: 'completed',
        sequenceNumber: 2,
        eventTimestamp: fx.now.toISOString(),
      },
    });
    assert.equal(whResolveCancel.terminationReconciled, true);
    const qAfterWhCancel = await CallQueue.findById(dWhCancel.queueItem._id).lean();
    assert.equal(qAfterWhCancel.status, 'cancelled');
    assert.equal(qAfterWhCancel.logicalAttemptCycle, 1);
    assert.equal(qAfterWhCancel.pendingExecutionIdempotencyKey, null);
  });

  await t.test('5. POST /api/calls/recover-stale contract, duplicate idempotency, RBAC & standalone fail-closed', async (t5) => {
    await clearAll();
    const fx = await seedStage2CFixture({ suffix: 'recover_stale_api' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staffAssigned.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // Seed an active lease that expires immediately
    const pastNow = new Date(Date.now() - 60000);
    await enqueueCompliantCall({
      actor: fx.admin,
      now: pastNow,
      payload: {
        campaignId: String(fx.campaignAssigned._id),
        leadId: String(fx.lead1._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `enq_rs_api_${fx.unique}`,
        cooldownMinutes: 5,
      },
    });
    const lease = await acquireCallQueueLease({
      actor: fx.admin,
      now: pastNow,
      payload: {
        campaignId: String(fx.campaignAssigned._id),
        workerId: 'w-expired-2c',
        leaseDurationMs: 10000,
      },
    });
    assert.equal(lease.acquired, true);

    // Staff denied on recover-stale
    const staffDeny = await request(app)
      .post('/api/calls/recover-stale')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({});
    assert.equal(staffDeny.status, 403);

    // Admin recover-stale recovers lease cleanly with exact contract fields & zero secret leaks
    const recRes = await request(app)
      .post('/api/calls/recover-stale')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ campaignId: String(fx.campaignAssigned._id), limit: 50 });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.body.recoveredQueueCount, 1);
    assert.equal(typeof recRes.body.recoveredSessionCount, 'number');
    assert.equal(recRes.body.recoveredItems.length, 1);
    assert.equal(recRes.body.recoveredItems[0].leaseToken, undefined);
    assert.equal(recRes.body.recoveredItems[0].mobileHash, undefined);

    // Duplicate recover-stale returns 0 recovered cleanly
    const dupRec = await request(app)
      .post('/api/calls/recover-stale')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ campaignId: String(fx.campaignAssigned._id), limit: 50 });
    assert.equal(dupRec.status, 200);
    assert.equal(dupRec.body.recoveredQueueCount, 0);
    assert.equal(dupRec.body.recoveredItems.length, 0);

    // Standalone MongoDB fails closed 503 TRANSACTIONS_UNSUPPORTED on both cancel & recover-stale
    const dActive = await enqueueAndDispatch({
      actor: fx.admin,
      campaign: fx.campaignUnassigned,
      lead: fx.lead2,
      agent: fx.agent,
      now: fx.now,
      suffix: 'standalone_2c',
      bridgeService: liveBridge,
    });

    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    t5.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const stFx = await seedStage2CFixture({ suffix: 'st2c' });
    const stToken = await loginBearer(app, stFx.admin.email);

    const stRecover = await request(app)
      .post('/api/calls/recover-stale')
      .set('Authorization', `Bearer ${stToken}`)
      .send({});
    assert.equal(stRecover.status, 503);
    assert.equal(stRecover.body.code, 'TRANSACTIONS_UNSUPPORTED');

    const stCancel = await request(app)
      .post(`/api/calls/${dActive.callSession._id}/cancel`)
      .set('Authorization', `Bearer ${stToken}`)
      .send({});
    assert.equal(stCancel.status, 503);
    assert.equal(stCancel.body.code, 'TRANSACTIONS_UNSUPPORTED');
  });
});
