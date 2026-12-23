const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { getFreePort, startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');

const { env: envConfig } = require('../src/config/env');
const { createApp } = require('../src/app');
const { ROLES, getDefaultPermissionsForRole } = require('../src/config/permissions');
const { hashPassword } = require('../src/utils/password');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { signInternalRequest } = require('../src/utils/internalServiceAuth');
const {
  createAiEngineBridge,
  buildInternalExecutionPayload,
  internalExecutionResultSchema,
} = require('../src/services/aiEngineBridgeService');
const { processSimulatedTurn } = require('../src/services/conversationTurnService');
const { processSimulatedSpeechTurn } = require('../src/services/speechTurnService');
const { processInternalCallEvent } = require('../src/services/telephonyEventService');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
} = require('../src/utils/callingCompliance');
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
const ProviderWebhookEvent = require('../src/models/ProviderWebhookEvent');

const TEST_BRIDGE_SECRET = 'stage2a_internal_hmac_secret_min_32_characters_001';

function buildMinimalWavBuffer({ sampleRate = 16000, channels = 1, sampleCount = 160 } = {}) {
  const pcmData = Buffer.alloc(sampleCount * channels * 2);
  for (let i = 0; i < sampleCount * channels; i += 1) {
    pcmData.writeInt16LE((i % 7) * 50, i * 2);
  }
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]);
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
        PORT: String(port),
        SIMULATION_ENDPOINTS_ENABLED: 'false',
        INTERNAL_SERVICE_SECRET: secret,
        INTERNAL_AUTH_MAX_SKEW_SECONDS: '60',
        TELEPHONY_PROVIDER: 'simulated',
        LIVE_CALLING_ENABLED: 'false',
        RECORDING_ENABLED: 'false',
        STT_ENABLED: 'false',
        TTS_ENABLED: 'false',
        LLM_ENABLED: 'false',
        OPENAI_ENABLED: 'false',
        SARVAM_ENABLED: 'false',
        DIRECT_DB_ACCESS_ENABLED: 'false',
        RUN_OPENAI_MANUAL_TEST: 'false',
      },
      stdio: 'ignore',
    }
  );

  const deadline = Date.now() + 15000;
  let lastError = null;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Temp FastAPI exited unexpectedly with code ${proc.exitCode}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return proc;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  proc.kill('SIGTERM');
  throw new Error(`Timed out waiting for FastAPI health endpoint: ${lastError?.message || ''}`);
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

async function seedCallingFixture({ suffix = '01', telephonyState = 'not_applicable' } = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const now = new Date('2026-12-21T08:00:00.000Z');
  const pwHash = await hashPassword('WeGrowStage2ATestPass123!');

  const admin = await User.create({
    name: `Admin ${unique}`,
    email: `admin-2a-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const mobile = `+9198765${String(Math.floor(10000 + Math.random() * 89999))}`;
  const lead = await Lead.create({
    studentName: `Student ${unique}`,
    rawMobile: mobile.replace('+91', ''),
    normalizedMobile: mobile,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2A-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const series = await KnowledgeSeries.create({
    slug: `fswd-2a-${unique}`,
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
    name: `Agent 2A ${unique}`,
    slug: `agent-2a-${unique}`,
    identity: 'WeGrow Admissions Assistant',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Helpful',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Answer strictly from approved WeGrow knowledge.',
      objectives: ['Answer course duration and fee questions'],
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
    operationId: `op_2a_ver_${unique}`,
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
    name: `Campaign 2A ${unique}`,
    description: 'Stage 2A test campaign',
    objective: 'Counsel spring intake admissions leads',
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
  });

  const campaignLead = await CampaignLead.create({
    campaignId: campaign._id,
    leadId: lead._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: admin._id,
  });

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
      campaignStartDateKey: campaign.startDateKey,
      campaignEndDateKey: campaign.endDateKey,
      reasonCodes: [],
      decisionHash: 'd'.repeat(64),
    },
  };

  const queueItem = await CallQueue.create({
    campaignId: campaign._id,
    leadId: lead._id,
    campaignLeadId: campaignLead._id,
    agentId: agent._id,
    agentVersionId: agentVersion._id,
    agentVersion: 1,
    agentSnapshotHash: snapshotHash,
    ...complianceFields,
    maskedMobile: '+91XXXXXX1234',
    mobileHash: 'e'.repeat(64),
    idempotencyKey: `queue_2a_${unique}`,
    requestPayloadHash: 'f'.repeat(64),
    status: 'prepared',
    attemptCount: 1,
    logicalAttemptCycle: 1,
    pendingExecutionIdempotencyKey: `exec_2a_${unique}`,
    maxAttempts: 3,
    cooldownMinutes: 60,
    createdBy: admin._id,
  });

  const providerCallId = telephonyState === 'not_applicable' ? '' : `sim_call_2a_${unique}`;
  const callSession = await CallSession.create({
    callQueueId: queueItem._id,
    campaignId: campaign._id,
    campaignLeadId: campaignLead._id,
    leadId: lead._id,
    agentId: agent._id,
    agentVersionId: agentVersion._id,
    agentVersion: 1,
    agentSnapshotHash: snapshotHash,
    ...complianceFields,
    dispatchIdempotencyKey: `disp_2a_${unique}`,
    operationId: `op_2a_${unique}`,
    fenceToken: 1,
    attemptNumber: 1,
    direction: 'outbound',
    executionMode: 'simulated_fastapi',
    isSimulated: true,
    telephonyProvider: telephonyState === 'not_applicable' ? '' : 'simulated_local_adapter',
    telephonyState,
    providerCallId,
    logicalIdempotencyKey: `exec_2a_${unique}`,
    maskedMobile: '+91XXXXXX1234',
    dialedMobileHash: 'e'.repeat(64),
    dispatchedBy: admin._id,
    createdBy: admin._id,
    status: 'prepared',
  });

  const callAttempt = await CallAttempt.create({
    callSessionId: callSession._id,
    callQueueId: queueItem._id,
    campaignId: campaign._id,
    campaignLeadId: campaignLead._id,
    leadId: lead._id,
    agentId: agent._id,
    agentVersionId: agentVersion._id,
    agentVersion: 1,
    ...complianceFields,
    attemptNumber: 1,
    attemptIdempotencyKey: `att_2a_${unique}`,
    operationId: `op_2a_${unique}`,
    fenceToken: 1,
    status: 'prepared',
    adapterMode: 'simulated_fastapi',
    providerCallId,
    providerName: 'simulated_local_adapter',
    maskedMobile: '+91XXXXXX1234',
    dialedMobileHash: 'e'.repeat(64),
    createdBy: admin._id,
  });

  queueItem.activeSessionId = callSession._id;
  await queueItem.save();

  return {
    admin,
    lead,
    series,
    kb,
    agent,
    agentVersion,
    campaign,
    campaignLead,
    queueItem,
    callSession,
    callAttempt,
  };
}

test('Module 7 Stage 2A: canonical timestamps, upgraded bridge, transactional webhook ingestion, and Module 6 eligibility', async (t) => {
  assert.equal(LIVE_CALLING_ENABLED, false);
  assert.equal(RECORDING_ENABLED, false);

  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2aTest' });
  const prevSecretEnv = process.env.INTERNAL_SERVICE_SECRET;
  const prevPrevSecretEnv = process.env.INTERNAL_SERVICE_PREVIOUS_SECRET;
  const prevEnvSecret = envConfig.INTERNAL_SERVICE_SECRET;
  const prevEnvPrevSecret = envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET;

  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;
  process.env.INTERNAL_SERVICE_PREVIOUS_SECRET = '';
  envConfig.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;
  envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET = '';

  t.after(async () => {
    process.env.INTERNAL_SERVICE_SECRET = prevSecretEnv ?? '';
    process.env.INTERNAL_SERVICE_PREVIOUS_SECRET = prevPrevSecretEnv ?? '';
    envConfig.INTERNAL_SERVICE_SECRET = prevEnvSecret;
    envConfig.INTERNAL_SERVICE_PREVIOUS_SECRET = prevEnvPrevSecret;
    await rsMongo.stop();
  });

  await Promise.all([
    ProviderWebhookEvent.syncIndexes(),
    CallSession.syncIndexes(),
    CallQueue.syncIndexes(),
    CallAttempt.syncIndexes(),
  ]);

  await t.test('1. Canonical UTC millisecond timestamp parity matches Python vectors byte-for-byte', () => {
    const zeroVectors = [
      '2026-12-21T10:00:04Z',
      '2026-12-21T10:00:04.000Z',
      '2026-12-21T15:30:04+05:30',
      '2026-12-21T05:00:04-05:00',
      '2026-12-21T10:00:04.000000Z',
      new Date('2026-12-21T10:00:04.000Z'),
    ];
    const zeroHashes = new Set();
    for (const ts of zeroVectors) {
      assert.equal(
        ProviderWebhookEvent.canonicalizeIsoTimestamp(ts),
        '2026-12-21T10:00:04.000Z'
      );
      zeroHashes.add(
        ProviderWebhookEvent.computeCanonicalWebhookPayloadHash({
          providerName: 'simulated_local_adapter',
          providerEventId: 'evt_ts_parity_001',
          providerCallId: 'sim_call_parity_001',
          callSessionId: '67b100000000000000000001',
          eventType: 'call.answered',
          telephonyState: 'answered',
          sequenceNumber: 3,
          eventTimestamp: ts,
        })
      );
    }
    assert.equal(zeroHashes.size, 1);

    const ms250Vectors = [
      '2026-12-21T10:00:04.250Z',
      '2026-12-21T15:30:04.250+05:30',
      '2026-12-21T05:00:04.250000-05:00',
    ];
    const ms250Hashes = new Set();
    for (const ts of ms250Vectors) {
      assert.equal(
        ProviderWebhookEvent.canonicalizeIsoTimestamp(ts),
        '2026-12-21T10:00:04.250Z'
      );
      ms250Hashes.add(
        ProviderWebhookEvent.computeCanonicalWebhookPayloadHash({
          providerName: 'simulated_local_adapter',
          providerEventId: 'evt_ts_parity_001',
          providerCallId: 'sim_call_parity_001',
          callSessionId: '67b100000000000000000001',
          eventType: 'call.answered',
          telephonyState: 'answered',
          sequenceNumber: 3,
          eventTimestamp: ts,
        })
      );
    }
    assert.equal(ms250Hashes.size, 1);

    // Exact cross-language parity with Python hashlib.sha256 on identical canonical JSON
    const expectedPythonZeroHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          callSessionId: '67b100000000000000000001',
          durationSeconds: null,
          eventTimestamp: '2026-12-21T10:00:04.000Z',
          eventType: 'call.answered',
          failureCode: null,
          failureReason: null,
          hangupCause: null,
          providerCallId: 'sim_call_parity_001',
          providerEventId: 'evt_ts_parity_001',
          providerName: 'simulated_local_adapter',
          sequenceNumber: 3,
          telephonyState: 'answered',
        }),
        'utf8'
      )
      .digest('hex');
    assert.equal([...zeroHashes][0], expectedPythonZeroHash);

    for (const badTs of ['', '2026-12-21T10:00:04', 'May 1 2026', '2026-02-30T10:00:00Z']) {
      assert.throws(() => ProviderWebhookEvent.canonicalizeIsoTimestamp(badTs));
    }
  });

  await t.test('2. Upgraded AI Engine bridge executes sync_legacy by default, async_webhook, status lookup, and terminate against live FastAPI', async (t2) => {
    const fastapiPort = await getFreePort();
    const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
    t2.after(async () => {
      await stopTempFastApiServer(fastapiProc);
    });

    const fixture = await seedCallingFixture({ suffix: 'bridge', telephonyState: 'initiating' });
    const bridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 5000,
    });

    // Default dispatchMode stays sync_legacy
    const defaultPayload = buildInternalExecutionPayload({
      idempotencyKey: `idem_sync_${Date.now()}`,
      correlationId: 'corr_sync_01',
      callSession: fixture.callSession,
      gate: {
        lead: fixture.lead,
        campaign: fixture.campaign,
        agent: fixture.agent,
        agentVersionDoc: fixture.agentVersion,
        knowledgeDocs: [fixture.kb],
        consentSnapshot: fixture.callSession.consentSnapshot,
        maskedMobile: '+91XXXXXX1234',
      },
      attemptNumber: 1,
    });
    assert.equal(defaultPayload.dispatchMode, 'sync_legacy');

    // Async dispatch mode -> initiated (seq=1), then status lookups + terminateSimulatedCall
    const asyncPayload = buildInternalExecutionPayload({
      idempotencyKey: `idem_async_${Date.now()}`,
      correlationId: 'corr_async_01',
      callSession: fixture.callSession,
      gate: {
        lead: fixture.lead,
        campaign: fixture.campaign,
        agent: fixture.agent,
        agentVersionDoc: fixture.agentVersion,
        knowledgeDocs: [fixture.kb],
        consentSnapshot: fixture.callSession.consentSnapshot,
        maskedMobile: '+91XXXXXX1234',
      },
      attemptNumber: 1,
      dispatchMode: 'async_webhook',
    });
    const execRes = await bridge.executeSimulatedCall(asyncPayload);
    assert.equal(execRes.data.dispatchMode, 'async_webhook');
    assert.equal(execRes.data.lifecycleState, 'initiated');
    assert.equal(execRes.data.sequenceNumber, 1);
    assert.ok(execRes.data.engineProcessInstanceId.startsWith('py_eng_'));

    const statusByCall = await bridge.fetchCallStatus(execRes.data.providerCallId);
    assert.equal(statusByCall.data.callSessionId, String(fixture.callSession._id));
    assert.equal(statusByCall.data.lifecycleState, 'initiated');

    const statusBySess = await bridge.fetchCallStatusBySession(String(fixture.callSession._id));
    assert.equal(statusBySess.data.providerCallId, execRes.data.providerCallId);

    const termRes = await bridge.terminateSimulatedCall(String(fixture.callSession._id), {
      correlationId: 'corr_term_01',
      reason: 'cancelled',
    });
    assert.equal(termRes.data.lifecycleState, 'cancelled');
    assert.equal(termRes.data.sequenceNumber, 2);

    // 404 lookup preserves engineProcessInstanceId in error details for restart diagnostics
    await assert.rejects(
      () => bridge.fetchCallStatusBySession('67b1ffffffffffffffffffff'),
      (err) =>
        err &&
        err.statusCode === 404 &&
        err.code === 'SIMULATED_CALL_NOT_FOUND' &&
        err.details &&
        err.details.engineProcessInstanceId === execRes.data.engineProcessInstanceId
    );

    // Schema accepts all 15 canonical states
    for (const state of CallSession.TELEPHONY_STATES) {
      const check = internalExecutionResultSchema.safeParse({
        ...execRes.data,
        lifecycleState: state,
      });
      assert.equal(check.success, true, `Expected schema acceptance for state '${state}'`);
    }
  });

  await t.test('3. POST /api/internal/call-events handles lifecycle, concurrent 11000 dedup, 409 conflict, out-of-order, failures, and opt-out', async () => {
    const app = createApp();
    const { lead, queueItem, callSession, callAttempt } = await seedCallingFixture({
      suffix: 'wh_happy',
      telephonyState: 'initiating',
    });

    async function sendSignedEvent(bodyObj, nonce) {
      const rawBody = JSON.stringify(bodyObj);
      const signed = signInternalRequest({
        method: 'POST',
        path: '/api/internal/call-events',
        rawBody,
        secret: TEST_BRIDGE_SECRET,
        timestamp: Math.floor(Date.now() / 1000),
        nonce,
      });
      return request(app)
        .post('/api/internal/call-events')
        .set('Content-Type', 'application/json')
        .set(signed.headers)
        .send(rawBody);
    }

    // Sequence 1..4 -> completed
    const baseEvt = {
      providerName: 'simulated_local_adapter',
      providerCallId: callSession.providerCallId,
      callSessionId: String(callSession._id),
      executionMode: 'simulated',
      isSimulated: true,
      liveCallingEnabled: false,
      recordingEnabled: false,
    };

    const r1 = await sendSignedEvent(
      {
        ...baseEvt,
        providerEventId: 'evt_happy_1',
        eventType: 'call.initiated',
        telephonyState: 'initiated',
        sequenceNumber: 1,
        eventTimestamp: '2026-12-21T10:00:01Z',
      },
      'nonce_2a_happy_0001'
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.body.processingStatus, 'processed');
    assert.equal(r1.body.telephonyState, 'initiated');

    // Concurrent duplicate of evt_happy_2 (5 parallel requests with distinct nonces)
    const ringPayload = {
      ...baseEvt,
      providerEventId: 'evt_happy_2',
      eventType: 'call.ringing',
      telephonyState: 'ringing',
      sequenceNumber: 2,
      eventTimestamp: '2026-12-21T15:30:02+05:30',
    };
    const concResults = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => sendSignedEvent(ringPayload, `nonce_2a_conc_ring_000${i}`))
    );
    assert.equal(concResults.every((r) => r.status === 200), true);
    assert.equal(
      concResults.filter((r) => r.body.processingStatus === 'processed' && r.body.idempotentReplay === false).length,
      1
    );
    assert.equal(
      concResults.filter((r) => r.body.processingStatus === 'ignored_duplicate' && r.body.idempotentReplay === true).length,
      4
    );

    // Payload conflict on existing evt_happy_2 -> 409 WEBHOOK_PAYLOAD_CONFLICT, zero state mutations
    const conflictRes = await sendSignedEvent(
      { ...ringPayload, telephonyState: 'answered' },
      'nonce_2a_conflict_0001'
    );
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.code, 'WEBHOOK_PAYLOAD_CONFLICT');
    const afterConflictSession = await CallSession.findById(callSession._id).lean();
    assert.equal(afterConflictSession.telephonyState, 'ringing');
    assert.equal(afterConflictSession.lastWebhookSequence, 2);
    const conflictAudit = await AuditLog.findOne({
      resourceId: String(callSession._id),
      action: 'CALL_WEBHOOK_PAYLOAD_CONFLICT',
    }).lean();
    assert.ok(conflictAudit);

    // Unknown provider call -> 404 UNKNOWN_PROVIDER_CALL
    const unknownRes = await sendSignedEvent(
      {
        ...baseEvt,
        callSessionId: '67b1ffffffffffffffffffff',
        providerEventId: 'evt_unknown_01',
        eventType: 'call.ringing',
        telephonyState: 'ringing',
        sequenceNumber: 1,
        eventTimestamp: '2026-12-21T10:00:02Z',
      },
      'nonce_2a_unknown_0001'
    );
    assert.equal(unknownRes.status, 404);
    assert.equal(unknownRes.body.code, 'UNKNOWN_PROVIDER_CALL');

    // Complete call at seq 4, then stale seq 3 arrives -> ignored_out_of_order
    const doneRes = await sendSignedEvent(
      {
        ...baseEvt,
        providerEventId: 'evt_happy_4',
        eventType: 'call.completed',
        telephonyState: 'completed',
        sequenceNumber: 4,
        eventTimestamp: '2026-12-21T10:00:35Z',
        durationSeconds: 30,
        hangupCause: 'normal_clearing',
      },
      'nonce_2a_happy_0004'
    );
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.body.telephonyState, 'completed');
    assert.equal(doneRes.body.callQueueStatus, 'completed');

    const oooRes = await sendSignedEvent(
      {
        ...baseEvt,
        providerEventId: 'evt_happy_late_3',
        eventType: 'call.answered',
        telephonyState: 'answered',
        sequenceNumber: 3,
        eventTimestamp: '2026-12-21T10:00:05Z',
      },
      'nonce_2a_happy_late_03'
    );
    assert.equal(oooRes.status, 200);
    assert.equal(oooRes.body.processingStatus, 'ignored_out_of_order');
    assert.equal(oooRes.body.telephonyState, 'completed');

    const persistedQ = await CallQueue.findById(queueItem._id).lean();
    const persistedA = await CallAttempt.findById(callAttempt._id).lean();
    assert.equal(persistedQ.status, 'completed');
    assert.equal(persistedQ.pendingExecutionIdempotencyKey, null);
    assert.equal(persistedA.status, 'completed');
    assert.equal(persistedA.durationSeconds, 30);

    // Failure mapping tests: network_error -> failed, provider_timeout -> interrupted, mid_call_disconnect -> interrupted
    for (const [evtType, stateInput, expectedState, expectedCode] of [
      ['call.failed.network_error.simulated', 'failed', 'failed', 'SIMULATED_NETWORK_ERROR'],
      ['call.failed.provider_timeout.simulated', 'interrupted', 'interrupted', 'SIMULATED_PROVIDER_TIMEOUT'],
      ['call.failed.mid_call_disconnect.simulated', 'interrupted', 'interrupted', 'SIMULATED_MID_CALL_DISCONNECT'],
    ]) {
      const fFix = await seedCallingFixture({ suffix: expectedState, telephonyState: 'initiated' });
      const fRes = await sendSignedEvent(
        {
          providerName: 'simulated_local_adapter',
          providerCallId: fFix.callSession.providerCallId,
          callSessionId: String(fFix.callSession._id),
          executionMode: 'simulated',
          isSimulated: true,
          liveCallingEnabled: false,
          recordingEnabled: false,
          providerEventId: `evt_fail_${expectedCode}_${Date.now()}`,
          eventType: evtType,
          telephonyState: stateInput,
          sequenceNumber: 2,
          eventTimestamp: '2026-12-21T10:05:00Z',
        },
        `nonce_fail_${expectedCode}_${Date.now()}`.slice(0, 40)
      );
      assert.equal(fRes.status, 200);
      assert.equal(fRes.body.telephonyState, expectedState);
      assert.equal(fRes.body.callQueueStatus, 'retry_scheduled');
      const sDoc = await CallSession.findById(fFix.callSession._id).lean();
      const qDoc = await CallQueue.findById(fFix.queueItem._id).lean();
      assert.equal(sDoc.failureCode, expectedCode);
      assert.equal(qDoc.logicalAttemptCycle, 2);
      assert.equal(qDoc.pendingExecutionIdempotencyKey, null);
    }

    // Opt-out webhook closes session, marks Lead DNC, and cancels queues
    const optFix = await seedCallingFixture({ suffix: 'optout', telephonyState: 'in_progress' });
    const optRes = await sendSignedEvent(
      {
        providerName: 'simulated_local_adapter',
        providerCallId: optFix.callSession.providerCallId,
        callSessionId: String(optFix.callSession._id),
        executionMode: 'simulated',
        isSimulated: true,
        liveCallingEnabled: false,
        recordingEnabled: false,
        providerEventId: `evt_optout_${Date.now()}`,
        eventType: 'call.opted_out',
        telephonyState: 'opted_out',
        sequenceNumber: 3,
        eventTimestamp: '2026-12-21T10:06:00Z',
      },
      'nonce_2a_optout_0001'
    );
    assert.equal(optRes.status, 200);
    assert.equal(optRes.body.telephonyState, 'opted_out');
    assert.equal(optRes.body.callQueueStatus, 'cancelled');
    const optLead = await Lead.findById(optFix.lead._id).lean();
    assert.equal(optLead.doNotCall, true);
    assert.equal(optLead.consentStatus, 'opted_out');
    assert.notEqual(String(lead._id), String(optLead._id));
  });

  await t.test('4. Module 6 turns & speech-turns enforce exact precedence, telephonyState gate, and answered -> in_progress / handover / opted_out sync', async (t4) => {
    const fastapiPort = await getFreePort();
    const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
    t4.after(async () => {
      await stopTempFastApiServer(fastapiProc);
    });
    const bridgeClient = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // a) Pre-answer state rejected with 409 SESSION_NOT_ELIGIBLE
    const preAnswer = await seedCallingFixture({ suffix: 'ring', telephonyState: 'ringing' });
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: preAnswer.admin,
          callSessionId: String(preAnswer.callSession._id),
          payload: { turnId: 'turn_ring_reject', studentMessage: 'Hello fees?' },
          bridgeClient,
        }),
      (err) => err && err.statusCode === 409 && err.code === 'SESSION_NOT_ELIGIBLE'
    );

    // b) Answered async session allowed -> transitions to in_progress on first turn
    const ansFix = await seedCallingFixture({ suffix: 'ans_text', telephonyState: 'answered' });
    const textTurn = await processSimulatedTurn({
      actor: ansFix.admin,
      callSessionId: String(ansFix.callSession._id),
      payload: { turnId: 'turn_ans_01', studentMessage: 'What is the course duration?' },
      bridgeClient,
    });
    assert.equal(textTurn.callSession.telephonyState, 'in_progress');

    // c) Handover precedence over terminal/ineligible state (even after hangup)
    await CallSession.updateOne(
      { _id: ansFix.callSession._id },
      { $set: { requiresHumanHandover: true, telephonyState: 'completed', status: 'completed' } }
    );
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: ansFix.admin,
          callSessionId: String(ansFix.callSession._id),
          payload: { turnId: 'turn_after_hangup', studentMessage: 'Still there?' },
          bridgeClient,
        }),
      (err) => err && err.statusCode === 409 && err.code === 'SESSION_HANDOVER_REQUIRED'
    );

    // d) Opt-out beats Handover when BOTH are true
    await CallSession.updateOne(
      { _id: ansFix.callSession._id },
      { $set: { optOutDetected: true, requiresHumanHandover: true } }
    );
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: ansFix.admin,
          callSessionId: String(ansFix.callSession._id),
          payload: { turnId: 'turn_opt_vs_handover', studentMessage: 'Check' },
          bridgeClient,
        }),
      (err) => err && err.statusCode === 409 && err.code === 'SESSION_OPTED_OUT'
    );

    // e) Speech turn: answered -> in_progress transition + same strict precedence
    const speechFix = await seedCallingFixture({ suffix: 'ans_speech', telephonyState: 'answered' });
    const wavBuf = buildMinimalWavBuffer();
    const speechTurn = await processSimulatedSpeechTurn({
      actor: speechFix.admin,
      callSessionId: String(speechFix.callSession._id),
      payload: {
        turnId: 'speech_ans_01',
        audioFormat: 'wav',
        sampleRate: '16000',
        channels: '1',
        mockScenario: 'english_fees',
      },
      audioFile: {
        originalname: 'student.wav',
        mimetype: 'audio/wav',
        size: wavBuf.length,
        buffer: wavBuf,
      },
      bridgeClient,
    });
    assert.equal(speechTurn.callSession.telephonyState, 'in_progress');

    await CallSession.updateOne(
      { _id: speechFix.callSession._id },
      { $set: { optOutDetected: true, requiresHumanHandover: true } }
    );
    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: speechFix.admin,
          callSessionId: String(speechFix.callSession._id),
          payload: {
            turnId: 'speech_opt_vs_ho',
            audioFormat: 'wav',
            sampleRate: '16000',
            channels: '1',
          },
          audioFile: {
            originalname: 'student.wav',
            mimetype: 'audio/wav',
            size: wavBuf.length,
            buffer: wavBuf,
          },
          bridgeClient,
        }),
      (err) => err && err.statusCode === 409 && err.code === 'SESSION_OPTED_OUT'
    );
  });

  await t.test('5. POST /api/internal/call-events fails closed 503 TRANSACTIONS_UNSUPPORTED on standalone MongoDB', async (t5) => {
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    t5.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const app = createApp();
    const payload = {
      providerName: 'simulated_local_adapter',
      providerEventId: 'evt_standalone_01',
      providerCallId: 'sim_call_standalone_01',
      callSessionId: '67b100000000000000000099',
      executionMode: 'simulated',
      isSimulated: true,
      liveCallingEnabled: false,
      recordingEnabled: false,
      eventType: 'call.ringing',
      telephonyState: 'ringing',
      sequenceNumber: 2,
      eventTimestamp: '2026-12-21T10:00:02Z',
    };
    const rawBody = JSON.stringify(payload);
    const signed = signInternalRequest({
      method: 'POST',
      path: '/api/internal/call-events',
      rawBody,
      secret: TEST_BRIDGE_SECRET,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: 'nonce_2a_standalone_01',
    });

    const res = await request(app)
      .post('/api/internal/call-events')
      .set('Content-Type', 'application/json')
      .set(signed.headers)
      .send(rawBody);
    assert.equal(res.status, 503);
    assert.equal(res.body.error?.code || res.body.code, 'TRANSACTIONS_UNSUPPORTED');
  });

  await t.test('H2 regression: retryable failure webhooks must not reopen human handover queues', async () => {
    const cases = [
      { label: 'mid_call_disconnect', telephonyState: 'interrupted', eventType: 'call.interrupted.simulated' },
      { label: 'provider_timeout', telephonyState: 'interrupted', eventType: 'call.timeout.simulated' },
      { label: 'busy', telephonyState: 'busy', eventType: 'call.busy.simulated' },
      { label: 'no_answer', telephonyState: 'no_answer', eventType: 'call.no_answer.simulated' },
      { label: 'network_error', telephonyState: 'failed', eventType: 'call.failed.simulated' },
    ];

    for (const tc of cases) {
      const fx = await seedCallingFixture({ suffix: `h2_${tc.label}`, telephonyState: 'handover' });
      await CallSession.updateOne(
        { _id: fx.callSession._id },
        {
          $set: {
            requiresHumanHandover: true,
            conversationStage: 'handover',
            handoverReason: 'Escalated before disconnect',
            handoverFlaggedAt: new Date(),
          },
        }
      );

      const whRes = await processInternalCallEvent({
        payload: {
          providerName: 'simulated_local_adapter',
          providerEventId: `evt_h2_${tc.label}_${Date.now()}`,
          providerCallId: fx.callSession.providerCallId,
          callSessionId: String(fx.callSession._id),
          eventType: tc.eventType,
          telephonyState: tc.telephonyState,
          sequenceNumber: 2,
          eventTimestamp: new Date().toISOString(),
          failureCode: `SIMULATED_${tc.label.toUpperCase()}`,
        },
      });
      assert.equal(whRes.accepted, true);
      assert.equal(whRes.processingStatus, 'processed');

      const qAfter = await CallQueue.findById(fx.queueItem._id).lean();
      assert.equal(qAfter.status, 'cancelled', `${tc.label}: handover queue must be cancelled, not retry_scheduled`);
      assert.equal(qAfter.logicalAttemptCycle, 1, `${tc.label}: handover must not bump logicalAttemptCycle`);
      assert.equal(qAfter.pendingExecutionIdempotencyKey, null);
      assert.equal(qAfter.activeSessionId, null);
      assert.equal(qAfter.terminalReason, 'Closed with human handover preserved.');

      const sessAfter = await CallSession.findById(fx.callSession._id).lean();
      assert.equal(sessAfter.requiresHumanHandover, true);
      assert.equal(sessAfter.telephonyState, 'handover');
      assert.equal(sessAfter.conversationStage, 'handover');

      await assert.rejects(
        () =>
          processSimulatedTurn({
            callSessionId: String(fx.callSession._id),
            actor: fx.admin,
            payload: {
              turnId: `turn_h2_${tc.label}_1`,
              studentMessage: 'Can we continue?',
            },
          }),
        (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.SESSION_HANDOVER_REQUIRED
      );
    }
  });
});
