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
  flushPendingProviderTerminations,
} = require('../src/services/callingComplianceService');
const { transitionCampaignLifecycle } = require('../src/services/campaignService');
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

const TEST_BRIDGE_SECRET = 'stage2d_internal_hmac_secret_min_32_characters_001';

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
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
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
        TELEPHONY_PROVIDER: 'simulated',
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

async function loginBearer(app, email, password = 'WeGrowStage2DTestPass123!') {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function sendSignedWebhookEvent({ baseUrl, secret, payload }) {
  const rawBody = JSON.stringify(payload);
  const pathUrl = '/api/internal/call-events';
  const signed = signInternalRequest({
    method: 'POST',
    path: pathUrl,
    rawBody,
    secret,
    timestamp: Math.floor(Date.now() / 1000),
    nonce: `wh_2d_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`,
  });
  const res = await fetch(`${baseUrl}${pathUrl}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...signed.headers,
    },
    body: rawBody,
  });
  return { status: res.status, body: await res.json() };
}

async function waitForServerHealth(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { Connection: 'close' },
      });
      if (res.status === 200 || res.status === 503) {
        return { status: res.status, body: await res.json() };
      }
    } catch {
      // Booting
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Spawned backend server on port ${port} did not become reachable within ${timeoutMs}ms`);
}

async function stopChildProcessHard(proc) {
  if (!proc) return;
  try {
    if (proc.connected && typeof proc.disconnect === 'function') {
      proc.disconnect();
    }
  } catch {
    // Ignore IPC disconnect error
  }
  try {
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  } catch {
    // Ignore stream close errors
  }
  if (proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
}

async function seedStage2DFixture({ suffix = '01' } = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const startDate = shiftCalendarDateKey(todayIst, -2);
  const endDate = shiftCalendarDateKey(todayIst, 10);
  const now = new Date();
  const pwHash = await hashPassword('WeGrowStage2DTestPass123!');

  const admin = await User.create({
    name: `Admin 2D ${unique}`,
    email: `admin-2d-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staff = await User.create({
    name: `Staff 2D ${unique}`,
    email: `staff-2d-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const raw1 = `98761${String(10000 + Math.floor(Math.random() * 89999))}`;
  const raw2 = `98762${String(10000 + Math.floor(Math.random() * 89999))}`;
  const raw3 = `98763${String(10000 + Math.floor(Math.random() * 89999))}`;

  const makeLead = async (idx, name, rawMob) =>
    Lead.create({
      studentName: `${name} ${unique}`,
      rawMobile: rawMob,
      normalizedMobile: `+91${rawMob}`,
      course: 'Full Stack Web Development',
      qualification: 'B.Sc Computer Science',
      preferredLanguage: 'ta-en',
      source: 'manual',
      status: 'new',
      doNotCall: false,
      consentStatus: 'granted',
      consentSource: 'web_enquiry_form',
      consentEvidenceRef: `FORM-2D-${idx}-${unique}`,
      consentRecordedAt: now,
      createdBy: admin._id,
    });

  const lead1 = await makeLead(1, 'E2E Student Assigned', raw1);
  const lead2 = await makeLead(2, 'E2E Student Unassigned', raw2);
  const lead3 = await makeLead(3, 'E2E Student Restart', raw3);

  const series = await KnowledgeSeries.create({
    slug: `fswd-2d-${unique}`,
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
    title: 'Full Stack Web Development Fees & Timings',
    type: 'course',
    category: 'Courses',
    language: 'ta-en',
    summary: '6 months program with weekend batches',
    content: 'The Full Stack Web Development course duration is 6 months with weekend batch timings available at WeGrow Skill Campus.',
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
    name: `Agent 2D ${unique}`,
    slug: `agent-2d-${unique}`,
    identity: 'WeGrow Admissions Assistant',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Helpful',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Answer strictly from approved WeGrow knowledge.',
      objectives: ['Answer course duration and weekend batch questions'],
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
    operationId: `op_2d_ver_${unique}`,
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

  const makeCampaign = (cName, assigned) =>
    Campaign.create({
      name: `${cName} ${unique}`,
      description: 'Stage 2D E2E Campaign',
      objective: 'Admissions outreach',
      language: 'ta-en',
      status: 'active',
      assignedStaff: assigned,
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

  const campaignAssigned = await makeCampaign('E2E Assigned Campaign', [staff._id]);
  const campaignUnassigned = await makeCampaign('E2E Unassigned Campaign', []);
  const campaignRestart = await makeCampaign('E2E Restart Campaign', []);

  await CampaignLead.create([
    {
      campaignId: campaignAssigned._id,
      leadId: lead1._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: admin._id,
    },
    {
      campaignId: campaignUnassigned._id,
      leadId: lead2._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: admin._id,
    },
    {
      campaignId: campaignRestart._id,
      leadId: lead3._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: admin._id,
    },
  ]);

  return {
    unique,
    now,
    admin,
    staff,
    lead1,
    lead2,
    lead3,
    raw1,
    raw2,
    raw3,
    agent,
    campaignAssigned,
    campaignUnassigned,
    campaignRestart,
  };
}

test('Module 7 Stage 2D: Full cross-stage E2E, barrier concurrency closure, negative security & black-box server.js lifecycle', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2DTest' });
  const fastapiPort = await getFreePort();
  const expressPort = await getFreePort();
  let fastapiProc = null;
  let httpServer = null;

  const app = createApp({ enableLoginRateLimit: false });
  const expressBaseUrl = `http://127.0.0.1:${expressPort}`;

  const prevEnv = {
    FASTAPI_BASE_URL: process.env.FASTAPI_BASE_URL,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
    INTERNAL_CALL_EVENTS_CALLBACK_URL: process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL,
    AI_ENGINE_TOPOLOGY_MODE: process.env.AI_ENGINE_TOPOLOGY_MODE,
  };

  process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;
  process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL = `${expressBaseUrl}/api/internal/call-events`;
  delete process.env.AI_ENGINE_TOPOLOGY_MODE;

  httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(expressPort, '127.0.0.1', resolve));
  fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);

  t.after(async () => {
    await stopTempFastApiServer(fastapiProc);
    if (httpServer) {
      if (typeof httpServer.closeAllConnections === 'function') {
        httpServer.closeAllConnections();
      }
      await new Promise((resolve) => httpServer.close(resolve));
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

  await t.test('1. Complete cross-stage HTTP E2E (Enqueue -> FastAPI Dispatch -> Webhooks -> Text & Speech Turns -> Handover/Follow-Up -> Staff History -> Cancel -> Python Restart Recovery -> Locks & PII)', async () => {
    await clearAll();
    const fx = await seedStage2DFixture({ suffix: 'full_e2e' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staff.email);

    // Verify all 9 master safety flags false on Python & Node before E2E flow
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);
    const pyHealth = await createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    }).checkInternalHealth();
    assert.equal(pyHealth.data.mode, 'simulated');
    assert.deepEqual(
      {
        live: pyHealth.data.featureFlags.liveCallingEnabled,
        rec: pyHealth.data.featureFlags.recordingEnabled,
        stt: pyHealth.data.featureFlags.sttEnabled,
        tts: pyHealth.data.featureFlags.ttsEnabled,
        llm: pyHealth.data.featureFlags.llmEnabled,
        oa: pyHealth.data.featureFlags.openaiEnabled,
        sa: pyHealth.data.featureFlags.sarvamEnabled,
        db: pyHealth.data.featureFlags.directDbAccessEnabled,
        man: pyHealth.data.featureFlags.runOpenaiManualTest,
      },
      {
        live: false,
        rec: false,
        stt: false,
        tts: false,
        llm: false,
        oa: false,
        sa: false,
        db: false,
        man: false,
      }
    );

    // Step 1: Enqueue Lead 1 via HTTP
    const enq1 = await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaignAssigned._id),
        leadId: String(fx.lead1._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `e2e_enq_1_${fx.unique}`,
        cooldownMinutes: 5,
      });
    assert.equal(enq1.status, 200);
    assert.equal(enq1.body.queueItem.status, 'pending');

    // Step 2 & 3: Async dispatch through simulated_fastapi -> real Python callback received on /api/internal/call-events
    const disp1 = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaignAssigned._id),
        workerId: 'e2e-worker-01',
        dispatchIdempotencyKey: `e2e_disp_1_${fx.unique}`,
        mode: 'simulated_fastapi',
      });
    assert.equal(disp1.status, 200);
    assert.equal(disp1.body.acquired, true);
    const callSessionId1 = disp1.body.callSession._id;
    const providerCallId1 = disp1.body.callSession.providerCallId;
    assert.ok(providerCallId1);
    assert.equal(
      await ProviderWebhookEvent.countDocuments({ callSessionId: callSessionId1, telephonyState: 'initiated' }),
      1
    );

    // Step 4: Send HMAC-signed ringing (seq 2) and answered (seq 3) webhooks over HTTP
    const whRinging = await sendSignedWebhookEvent({
      baseUrl: expressBaseUrl,
      secret: TEST_BRIDGE_SECRET,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `e2e_wh_ring_${fx.unique}`,
        providerCallId: providerCallId1,
        callSessionId: callSessionId1,
        eventType: 'call.ringing.simulated',
        telephonyState: 'ringing',
        sequenceNumber: 2,
        eventTimestamp: new Date().toISOString(),
      },
    });
    assert.equal(whRinging.status, 200);
    assert.equal(whRinging.body.telephonyState, 'ringing');

    const whAnswered = await sendSignedWebhookEvent({
      baseUrl: expressBaseUrl,
      secret: TEST_BRIDGE_SECRET,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `e2e_wh_ans_${fx.unique}`,
        providerCallId: providerCallId1,
        callSessionId: callSessionId1,
        eventType: 'call.answered.simulated',
        telephonyState: 'answered',
        sequenceNumber: 3,
        eventTimestamp: new Date().toISOString(),
      },
    });
    assert.equal(whAnswered.status, 200);
    assert.equal(whAnswered.body.telephonyState, 'answered');

    // Step 5: Module 6 HTTP text conversation turn
    const textTurnRes = await request(app)
      .post(`/api/calls/${callSessionId1}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        turnId: 'e2e_text_turn_01',
        studentMessage: 'What is the Full Stack Web Development course duration?',
        language: 'en',
      });
    assert.equal(textTurnRes.status, 200);
    assert.equal(textTurnRes.body.studentTurn.turnSequence, 1);
    assert.equal(textTurnRes.body.assistantTurn.turnSequence, 2);
    assert.equal(textTurnRes.body.callSession.pendingTurnLeaseToken, undefined);

    // Step 6: Module 6 HTTP speech turn (real multipart WAV -> Python MockSTT -> Step 5 -> MockTTS)
    const wavBuf = buildValidWavPcm16Buffer();
    const speechTurnRes = await request(app)
      .post(`/api/calls/${callSessionId1}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .field('turnId', 'e2e_speech_turn_02')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('outputAudioFormat', 'wav')
      .field('outputSampleRate', '16000')
      .field('outputChannels', '1')
      .field('mockScenario', 'tanglish_fees')
      .attach('audio', wavBuf, { filename: 'enquiry.wav', contentType: 'audio/wav' });
    assert.equal(speechTurnRes.status, 200);
    assert.ok(speechTurnRes.body.outputAudioBase64);
    assert.equal(speechTurnRes.body.studentTurn.turnSequence, 3);
    assert.equal(speechTurnRes.body.assistantTurn.turnSequence, 4);

    // Step 7: Trigger handover -> verify turn lock 409 SESSION_HANDOVER_REQUIRED + Staff PATCH /followup
    const handoverTurn = await request(app)
      .post(`/api/calls/${callSessionId1}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        turnId: 'e2e_handover_turn_03',
        studentMessage: 'Please transfer me to a human counsellor for fee concession discussion.',
        language: 'en',
      });
    assert.equal(handoverTurn.status, 200);
    assert.equal(handoverTurn.body.callSession.requiresHumanHandover, true);
    assert.equal(handoverTurn.body.callSession.conversationStage, 'handover');

    const blockedTurnAfterHandover = await request(app)
      .post(`/api/calls/${callSessionId1}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        turnId: 'e2e_blocked_turn_04',
        studentMessage: 'Are you still there?',
      });
    assert.equal(blockedTurnAfterHandover.status, 409);
    assert.equal(blockedTurnAfterHandover.body.code, CALLING_COMPLIANCE_ERRORS.SESSION_HANDOVER_REQUIRED);

    const followUpPatch = await request(app)
      .patch(`/api/calls/${callSessionId1}/followup`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({
        followUpStatus: 'scheduled',
        followUpNotes: 'Callback requested at 9876199999 or student2d@example.com',
      });
    assert.equal(followUpPatch.status, 200);
    assert.equal(followUpPatch.body.callSession.followUpStatus, 'scheduled');
    assert.equal(followUpPatch.body.callSession.followUpNotes.includes('9876199999'), false);
    assert.equal(followUpPatch.body.callSession.followUpNotes.includes('student2d@example.com'), false);

    // Step 8 & 9: Staff call history list, detail & turns history (scoped to assigned campaign)
    const staffList = await request(app)
      .get('/api/calls?requiresHumanHandover=true')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffList.status, 200);
    assert.equal(staffList.body.items.length, 1);
    assert.equal(staffList.body.items[0]._id, callSessionId1);

    const staffDetail = await request(app)
      .get(`/api/calls/${callSessionId1}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDetail.status, 200);
    assert.equal(staffDetail.body.turnsCount, 6);
    assert.equal(staffDetail.body.lead.normalizedMobile, undefined);
    assert.equal(staffDetail.body.lead.rawMobile, undefined);

    const staffTurns = await request(app)
      .get(`/api/calls/${callSessionId1}/turns`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffTurns.status, 200);
    assert.equal(staffTurns.body.turns.length, 6);
    assert.equal(staffTurns.body.callSession.pendingTurnLeaseToken, undefined);
    assert.equal(JSON.stringify(staffTurns.body).includes('outputAudioBase64'), false);

    // Step 10: Admin cancellation on Campaign 2 (unassigned to Staff -> Staff denied 403)
    await request(app)
      .post('/api/calls/queue/enqueue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaignUnassigned._id),
        leadId: String(fx.lead2._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `e2e_enq_2_${fx.unique}`,
        cooldownMinutes: 5,
      });
    const disp2 = await request(app)
      .post('/api/calls/queue/dispatch-next')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        campaignId: String(fx.campaignUnassigned._id),
        workerId: 'e2e-worker-02',
        dispatchIdempotencyKey: `e2e_disp_2_${fx.unique}`,
        mode: 'simulated_fastapi',
      });
    assert.equal(disp2.status, 200);
    const callSessionId2 = disp2.body.callSession._id;

    const staffDeny2 = await request(app)
      .get(`/api/calls/${callSessionId2}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffDeny2.status, 403);

    const adminCancel2 = await request(app)
      .post(`/api/calls/${callSessionId2}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'E2E manual cancel 9876200001' });
    assert.equal(adminCancel2.status, 200);
    assert.equal(adminCancel2.body.callSession.status, 'cancelled');
    assert.equal(adminCancel2.body.callQueue.status, 'cancelled');
    assert.equal(adminCancel2.body.callQueue.logicalAttemptCycle, 1);

    // Step 11: Real Python restart reconciliation (multi_instance_unproven fail-closed -> single_instance lost_on_restart)
    const restartPort = await getFreePort();
    let restartPyProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);
    const prevFastApiUrl = process.env.FASTAPI_BASE_URL;
    process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${restartPort}`;
    const restartBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${restartPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    try {
      await request(app)
        .post('/api/calls/queue/enqueue')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaignRestart._id),
          leadId: String(fx.lead3._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `e2e_enq_3_${fx.unique}`,
          cooldownMinutes: 5,
        });
      const disp3 = await request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaignRestart._id),
          workerId: 'e2e-worker-03',
          dispatchIdempotencyKey: `e2e_disp_3_${fx.unique}`,
          mode: 'simulated_fastapi',
        });
      assert.equal(disp3.status, 200);
      const q3Id = disp3.body.queueItem._id;
      const s3Id = disp3.body.callSession._id;

      // Pause Campaign 3 skipping flush so pendingProviderTermination=true persists
      await assert.rejects(
        () =>
          transitionCampaignLifecycle({
            campaignId: String(fx.campaignRestart._id),
            allowedFromStatuses: ['active'],
            targetStatus: 'paused',
            auditAction: 'CAMPAIGN_PAUSED',
            actor: fx.admin,
            now: fx.now,
            bridgeService: restartBridge,
            _testHooks: {
              async afterCampaignTxBeforeTerminationFlush() {
                throw new Error('SKIP_FLUSH_FOR_RESTART');
              },
            },
          }),
        /SKIP_FLUSH_FOR_RESTART/
      );

      // Restart real Python Uvicorn on same port
      await stopTempFastApiServer(restartPyProc);
      restartPyProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);

      // Under default multi_instance_unproven: fails closed ('failed')
      delete process.env.AI_ENGINE_TOPOLOGY_MODE;
      const failClosedRec = await request(app)
        .post('/api/calls/recovery/run')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ campaignId: String(fx.campaignRestart._id) });
      assert.equal(failClosedRec.status, 200);
      assert.equal(failClosedRec.body.terminationsFailed, 1);
      assert.equal((await CallSession.findById(s3Id).lean()).providerTerminationStatus, 'failed');

      // Under single_instance with valid stored engineProcessInstanceId: recovers lost_on_restart
      process.env.AI_ENGINE_TOPOLOGY_MODE = 'single_instance';
      await CallSession.updateOne({ _id: s3Id }, { $set: { terminationNextRetryAt: null } });
      const singleRec = await request(app)
        .post('/api/calls/recovery/run')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ campaignId: String(fx.campaignRestart._id) });
      assert.equal(singleRec.status, 200);
      assert.equal(singleRec.body.terminationsLostOnRestart, 1);
      const q3After = await CallQueue.findById(q3Id).lean();
      assert.equal(q3After.status, 'retry_scheduled');
      assert.equal(q3After.logicalAttemptCycle, 2);
    } finally {
      process.env.FASTAPI_BASE_URL = prevFastApiUrl;
      delete process.env.AI_ENGINE_TOPOLOGY_MODE;
      await stopTempFastApiServer(restartPyProc);
    }

    // Step 12: Audit & PII-redaction sweep across DB artifacts
    const allAudits = await AuditLog.find({}).lean();
    const auditBlob = JSON.stringify(allAudits);
    assert.equal(auditBlob.includes(fx.raw1), false);
    assert.equal(auditBlob.includes(fx.raw2), false);
    assert.equal(auditBlob.includes(fx.raw3), false);
    assert.equal(auditBlob.includes('9876199999'), false);
    assert.equal(auditBlob.includes('student2d@example.com'), false);
    assert.equal(auditBlob.includes(TEST_BRIDGE_SECRET), false);

    // Step 14 & 15: Dashboard & Campaign call analytics are active in Module 9 (simulation-only)
    const dashRes = await request(app)
      .get('/api/dashboard/overview?range=7d')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.moduleAvailability.calls, true);
    assert.equal(dashRes.body.callAnalytics.available, true);
    assert.equal(dashRes.body.callAnalytics.isSimulatedOnly, true);

    const campRes = await request(app)
      .get(`/api/campaigns/${fx.campaignAssigned._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(campRes.status, 200);
    assert.equal(campRes.body.analytics.callMetrics.available, true);
    assert.equal(campRes.body.analytics.callMetrics.isSimulatedOnly, true);
  });

  await t.test('2. Stage 2B-D deterministic barrier closure: Delayed HTTP 5xx race & expired-claim TX abort race', async () => {
    await clearAll();
    const fx = await seedStage2DFixture({ suffix: 'barriers' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    const seedPendingSession = async (campaign, lead, tag) => {
      await request(app)
        .post('/api/calls/queue/enqueue')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(campaign._id),
          leadId: String(lead._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `bar_enq_${tag}_${fx.unique}`,
          cooldownMinutes: 5,
        });
      const disp = await request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(campaign._id),
          workerId: `w-${tag}`,
          dispatchIdempotencyKey: `bar_disp_${tag}_${fx.unique}`,
          mode: 'simulated_fastapi',
        });
      assert.equal(disp.status, 200);
      await assert.rejects(
        () =>
          transitionCampaignLifecycle({
            campaignId: String(campaign._id),
            allowedFromStatuses: ['active'],
            targetStatus: 'paused',
            auditAction: 'CAMPAIGN_PAUSED',
            actor: fx.admin,
            now: fx.now,
            bridgeService: liveBridge,
            _testHooks: {
              async afterCampaignTxBeforeTerminationFlush() {
                throw new Error('SKIP_FLUSH');
              },
            },
          }),
        /SKIP_FLUSH/
      );
      return {
        sessId: disp.body.callSession._id,
        qId: disp.body.queueItem._id,
      };
    };

    // 2A. Delayed HTTP 5xx race after Claim A expires & Worker B acquires Claim B
    const case5xx = await seedPendingSession(fx.campaignAssigned, fx.lead1, '5xx');
    let clock5xx = new Date(fx.now.getTime());
    const http5xxStarted = deferred();
    const http5xxRelease = deferred();

    const workerA5xxPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: case5xx.sessId, reason: 'campaign_paused' }],
      bridgeService: {
        async terminateSimulatedCall() {
          http5xxStarted.resolve();
          await http5xxRelease.promise;
          const err = new Error('Delayed 503 Unavailable');
          err.statusCode = 503;
          err.code = CALLING_COMPLIANCE_ERRORS.AI_ENGINE_UNAVAILABLE;
          throw err;
        },
      },
      workerId: 'worker-A-5xx',
      _testHooks: { getNow: () => clock5xx },
    });

    await http5xxStarted.promise;
    clock5xx = new Date(clock5xx.getTime() + 35000);

    const claimB5xxStarted = deferred();
    const claimB5xxRelease = deferred();
    const workerB5xxPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: case5xx.sessId, reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: clock5xx,
      workerId: 'worker-B-5xx',
      _testHooks: {
        async afterTerminationClaimAcquired() {
          claimB5xxStarted.resolve();
          await claimB5xxRelease.promise;
        },
      },
    });
    await claimB5xxStarted.promise;
    const claimBDocBefore = await CallSession.findById(case5xx.sessId).lean();
    assert.equal(claimBDocBefore.terminationClaimedBy, 'worker-B-5xx');

    // Release delayed 503 from Worker A while Worker B holds Claim B
    http5xxRelease.resolve();
    const resA5xx = await workerA5xxPromise;
    assert.equal(resA5xx[0].status, 'skipped_stale_claim');

    const claimBDocAfterA = await CallSession.findById(case5xx.sessId).lean();
    assert.equal(claimBDocAfterA.terminationClaimToken, claimBDocBefore.terminationClaimToken);
    assert.equal(claimBDocAfterA.terminationClaimedBy, 'worker-B-5xx');
    assert.equal(claimBDocAfterA.providerTerminationAttempts, 0);
    assert.equal(claimBDocAfterA.providerTerminationLastError, '');

    claimB5xxRelease.resolve();
    const resB5xx = await workerB5xxPromise;
    assert.equal(resB5xx[0].status, 'completed');
    assert.equal((await CallQueue.findById(case5xx.qId).lean()).logicalAttemptCycle, 2);

    // 2B. Expired-claim post-HTTP confirmation TX failure: Worker A TX aborts -> releaseOwnClaim CANNOT clobber Claim B
    const caseTxFail = await seedPendingSession(fx.campaignUnassigned, fx.lead2, 'txfail');
    let clockTx = new Date(fx.now.getTime());
    const txConfirmEntered = deferred();
    const txConfirmAbortNow = deferred();

    const workerATxPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: caseTxFail.sessId, reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      workerId: 'worker-A-txrace',
      _testHooks: {
        getNow: () => clockTx,
        async beforeSessionConfirmWriteInTx() {
          txConfirmEntered.resolve();
          await txConfirmAbortNow.promise;
          throw new Error('FORCED_CONFIRMING_TX_ABORT');
        },
      },
    });

    await txConfirmEntered.promise;
    clockTx = new Date(clockTx.getTime() + 35000);

    const claimBTxStarted = deferred();
    const claimBTxRelease = deferred();
    const workerBTxPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: caseTxFail.sessId, reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: clockTx,
      workerId: 'worker-B-txrace',
      _testHooks: {
        async afterTerminationClaimAcquired() {
          claimBTxStarted.resolve();
          await claimBTxRelease.promise;
        },
      },
    });
    await claimBTxStarted.promise;
    const heldClaimB = await CallSession.findById(caseTxFail.sessId).lean();
    assert.equal(heldClaimB.terminationClaimedBy, 'worker-B-txrace');

    // Force Worker A's confirmation TX to fail & run releaseOwnClaim() while Worker B holds Claim B
    txConfirmAbortNow.resolve();
    await assert.rejects(() => workerATxPromise, /FORCED_CONFIRMING_TX_ABORT/);

    const claimBIntact = await CallSession.findById(caseTxFail.sessId).lean();
    assert.equal(claimBIntact.terminationClaimToken, heldClaimB.terminationClaimToken);
    assert.equal(claimBIntact.terminationClaimedBy, 'worker-B-txrace');
    assert.equal(claimBIntact.pendingProviderTermination, true);

    claimBTxRelease.resolve();
    const resBTx = await workerBTxPromise;
    assert.equal(resBTx[0].status, 'completed');
    assert.equal((await CallQueue.findById(caseTxFail.qId).lean()).logicalAttemptCycle, 2);
  });

  await t.test('3. Negative security & strict validation tests (cookie CSRF 403 & Zod .strict() 400)', async () => {
    await clearAll();
    const fx = await seedStage2DFixture({ suffix: 'neg_sec' });

    const cookieAgent = request.agent(app);
    const csrfRes = await cookieAgent.get('/api/auth/csrf-token');
    assert.equal(csrfRes.status, 200);
    const loginRes = await cookieAgent
      .post('/api/auth/login')
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ email: fx.admin.email, password: 'WeGrowStage2DTestPass123!' });
    assert.equal(loginRes.status, 200);
    const freshCsrf = loginRes.body.csrfToken;
    assert.ok(freshCsrf);

    // Cookie-mode missing X-CSRF-Token -> 403 across Stage 2B-D / 2C POST routes
    const csrfRun = await cookieAgent.post('/api/calls/recovery/run').send({});
    assert.equal(csrfRun.status, 403);

    const csrfRecoverStale = await cookieAgent.post('/api/calls/recover-stale').send({});
    assert.equal(csrfRecoverStale.status, 403);

    const csrfCancel = await cookieAgent
      .post(`/api/calls/${new mongoose.Types.ObjectId()}/cancel`)
      .send({});
    assert.equal(csrfCancel.status, 403);

    // Valid CSRF token + strict Zod invalid inputs -> 400
    const badRunLimit = await cookieAgent
      .post('/api/calls/recovery/run')
      .set('X-CSRF-Token', freshCsrf)
      .send({ limit: 101 });
    assert.equal(badRunLimit.status, 400);

    const badRunExtra = await cookieAgent
      .post('/api/calls/recovery/run')
      .set('X-CSRF-Token', freshCsrf)
      .send({ unknownParam: true });
    assert.equal(badRunExtra.status, 400);

    const badStaleLimit = await cookieAgent
      .post('/api/calls/recover-stale')
      .set('X-CSRF-Token', freshCsrf)
      .send({ limit: 201 });
    assert.equal(badStaleLimit.status, 400);

    const badStaleCampaignId = await cookieAgent
      .post('/api/calls/recover-stale')
      .set('X-CSRF-Token', freshCsrf)
      .send({ campaignId: 'not_valid_id' });
    assert.equal(badStaleCampaignId.status, 400);
  });

  await t.test('4. Black-box spawned server.js process lifecycle: test-mode sweeper lock, standalone fail-safe, auto-sweeper & SIGTERM shutdown', async (t4) => {
    await clearAll();
    const backendDir = path.resolve(__dirname, '..');
    const fx = await seedStage2DFixture({ suffix: 'srv_proc' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // Helper: seed an overdue pendingProviderTermination session that auto-sweeper would recover if active
    const seedDueRecoverySession = async (tag) => {
      await request(app)
        .post('/api/calls/queue/enqueue')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaignAssigned._id),
          leadId: String(fx.lead1._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `srv_enq_${tag}_${fx.unique}`,
          cooldownMinutes: 5,
        });
      const disp = await request(app)
        .post('/api/calls/queue/dispatch-next')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          campaignId: String(fx.campaignAssigned._id),
          workerId: `w-srv-${tag}`,
          dispatchIdempotencyKey: `srv_disp_${tag}_${fx.unique}`,
          mode: 'simulated_fastapi',
        });
      assert.equal(disp.status, 200);
      await assert.rejects(
        () =>
          transitionCampaignLifecycle({
            campaignId: String(fx.campaignAssigned._id),
            allowedFromStatuses: ['active'],
            targetStatus: 'paused',
            auditAction: 'CAMPAIGN_PAUSED',
            actor: fx.admin,
            now: fx.now,
            bridgeService: liveBridge,
            _testHooks: {
              async afterCampaignTxBeforeTerminationFlush() {
                throw new Error('SKIP_FLUSH');
              },
            },
          }),
        /SKIP_FLUSH/
      );
      return disp.body.callSession._id;
    };

    // Case 4.1: NODE_ENV=test with RECOVERY_SWEEPER_ENABLED=true -> sweeper MUST NOT run
    const s1Id = await seedDueRecoverySession('test_guard');
    const port1 = await getFreePort();
    const procTest = spawn(process.execPath, ['src/server.js'], {
      cwd: backendDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port1),
        MONGODB_TEST_URI: rsMongo.directUri,
        JWT_SECRET: process.env.JWT_SECRET,
        CSRF_SECRET: process.env.CSRF_SECRET,
        FASTAPI_BASE_URL: `http://127.0.0.1:${fastapiPort}`,
        INTERNAL_SERVICE_SECRET: TEST_BRIDGE_SECRET,
        RECOVERY_SWEEPER_ENABLED: 'true',
        RECOVERY_SWEEPER_INTERVAL_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t4.after(() => stopChildProcessHard(procTest));

    const h1 = await waitForServerHealth(port1);
    assert.equal(h1.status, 200);
    assert.equal(h1.body.capabilities.transactionsSupported, true);
    await new Promise((r) => setTimeout(r, 1200));
    const s1After = await CallSession.findById(s1Id).lean();
    assert.equal(s1After.pendingProviderTermination, true);
    assert.equal(s1After.providerTerminationAttempts, 0);
    await stopChildProcessHard(procTest);

    // Case 4.2 (first run 4.3 while mongoose is connected to rsMongo): NODE_ENV=development + replica set + RECOVERY_SWEEPER_ENABLED=true -> starts sweeper, reconciles due session, and handles SIGTERM cleanly (exit 0)
    const port3 = await getFreePort();
    let logs3 = '';
    const procDev = spawn(
      process.execPath,
      [
        '-e',
        "process.on('message', (m) => { if (m === 'sigterm') process.emit('SIGTERM'); }); require('./src/server.js');",
      ],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'development',
          PORT: String(port3),
          MONGODB_URI: rsMongo.directUri,
          JWT_SECRET: process.env.JWT_SECRET,
          CSRF_SECRET: process.env.CSRF_SECRET,
          FASTAPI_BASE_URL: `http://127.0.0.1:${fastapiPort}`,
          INTERNAL_SERVICE_SECRET: TEST_BRIDGE_SECRET,
          RECOVERY_SWEEPER_ENABLED: 'true',
          RECOVERY_SWEEPER_INTERVAL_MS: '800',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }
    );
    procDev.stdout.on('data', (d) => {
      logs3 += d.toString();
    });
    procDev.stderr.on('data', (d) => {
      logs3 += d.toString();
    });
    t4.after(() => stopChildProcessHard(procDev));

    const h3 = await waitForServerHealth(port3);
    assert.equal(h3.status, 200);

    // Wait up to 8s for automated sweeper in child server process to recover s1Id cleanly
    const pollDeadline = Date.now() + 8000;
    let recoveredByChild = false;
    while (Date.now() < pollDeadline) {
      const checkSess = await CallSession.findById(s1Id).lean();
      if (checkSess && checkSess.pendingProviderTermination === false && checkSess.providerTerminationStatus === 'completed') {
        recoveredByChild = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(recoveredByChild, true);

    // Trigger real SIGTERM handler on child server.js -> verifies recoverySweeper.stop() + exit 0
    const exitPromise = new Promise((resolve) => procDev.once('exit', (code) => resolve(code)));
    procDev.send('sigterm');
    const exitCode = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(-1), 10000)),
    ]);
    assert.equal(exitCode, 0);
    assert.equal(logs3.includes('Received SIGTERM. Shutting down gracefully...'), true);
    await stopChildProcessHard(procDev);

    // Case 4.3: Standalone MongoDB with NODE_ENV=development & RECOVERY_SWEEPER_ENABLED=true -> fails safely & does NOT start sweeper
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    const port2 = await getFreePort();
    let logs2 = '';
    const procStandalone = spawn(process.execPath, ['src/server.js'], {
      cwd: backendDir,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        PORT: String(port2),
        MONGODB_URI: standalone.directUri,
        JWT_SECRET: process.env.JWT_SECRET,
        CSRF_SECRET: process.env.CSRF_SECRET,
        FASTAPI_BASE_URL: `http://127.0.0.1:${fastapiPort}`,
        INTERNAL_SERVICE_SECRET: TEST_BRIDGE_SECRET,
        RECOVERY_SWEEPER_ENABLED: 'true',
        RECOVERY_SWEEPER_INTERVAL_MS: '500',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procStandalone.stdout.on('data', (d) => {
      logs2 += d.toString();
    });
    procStandalone.stderr.on('data', (d) => {
      logs2 += d.toString();
    });
    t4.after(async () => {
      await stopChildProcessHard(procStandalone);
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const h2 = await waitForServerHealth(port2);
    assert.equal(h2.status, 200);
    const h2Step5c = await fetch(`http://127.0.0.1:${port2}/api/health?scope=step5c`, {
      headers: { Connection: 'close' },
    });
    assert.equal(h2Step5c.status, 503);
    const h2Body = await h2Step5c.json();
    assert.equal(h2Body.readiness.step5cReasonCode, 'TRANSACTIONS_UNSUPPORTED');
    assert.equal(logs2.includes('STANDALONE_MONGODB_UNSUPPORTED'), true);
    await stopChildProcessHard(procStandalone);
  });
});
