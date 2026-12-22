const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const { ROLES, getDefaultPermissionsForRole } = require('../src/config/permissions');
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
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
} = require('../src/utils/callingCompliance');
const {
  signInternalRequest,
  verifyInternalSignature,
  validateInternalSecret,
} = require('../src/utils/internalServiceAuth');
const { createAiEngineBridge } = require('../src/services/aiEngineBridgeService');
const { CallingError } = require('../src/utils/callingCompliance');
const {
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  recoverStaleQueueOperations,
} = require('../src/services/callingComplianceService');

const TEST_BRIDGE_SECRET = 'node_python_bridge_shared_secret_at_least_32_bytes_2026';
const LOCK_FILE = path.join(os.tmpdir(), 'wegrow_voice_ai_test_db.lock');

async function acquireTestDbLock(timeoutMs = 30000) {
  const start = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() - start > timeoutMs) {
        try {
          fs.unlinkSync(LOCK_FILE);
        } catch {
          // Ignore stale lock unlink race
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}

function releaseTestDbLock() {
  try {
    fs.unlinkSync(LOCK_FILE);
  } catch {
    // Ignore missing lock file
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function startTempFastApiServer(port, secret) {
  const aiEngineDir = path.resolve(__dirname, '../../ai-engine');
  const pythonExe = path.join(aiEngineDir, '.venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(pythonExe)) {
    throw new Error(`Python venv executable not found at ${pythonExe}`);
  }

  const child = spawn(
    pythonExe,
    ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: aiEngineDir,
      env: {
        ...process.env,
        APP_ENV: 'production',
        SIMULATION_ENDPOINTS_ENABLED: 'false',
        INTERNAL_SERVICE_SECRET: secret,
        INTERNAL_AUTH_MAX_SKEW_SECONDS: '60',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d.toString();
  });
  child.stderr.on('data', (d) => {
    logs += d.toString();
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`FastAPI exited early (${child.exitCode}): ${logs}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        return child;
      }
    } catch {
      // Wait for uvicorn startup
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  child.kill();
  throw new Error(`Timed out waiting for FastAPI test server: ${logs}`);
}

async function cleanStep4Collections() {
  await Promise.all([
    CallAttempt.deleteMany({}),
    CallSession.deleteMany({}),
    CallQueue.deleteMany({}),
    CampaignLead.deleteMany({}),
    Campaign.deleteMany({}),
    AiAgentVersion.deleteMany({}),
    AiAgent.deleteMany({}),
    KnowledgeBase.deleteMany({}),
    KnowledgeSeries.deleteMany({}),
    Lead.deleteMany({}),
    AuditLog.deleteMany({}),
    User.deleteMany({ email: { $regex: /^bridge-step4-/i } }),
  ]);
}

async function createBridgeFixtures({ now = new Date('2026-12-15T11:30:00+05:30') } = {}) {
  const unique = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const adminUser = await User.create({
    name: 'Bridge Admin',
    email: `bridge-step4-admin-${unique}@wegrow.local`,
    passwordHash: 'hashed-secret-placeholder-123',
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const lead = await Lead.create({
    studentName: 'Meera Krishnan',
    rawMobile: '9876543210',
    normalizedMobile: `+9198765${String(Math.floor(10000 + Math.random() * 89999))}`,
    course: 'AI Engineering',
    qualification: 'B.Tech',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `WEGROW-CONSENT-S4-${unique}`,
    consentRecordedAt: now,
    notes: 'Confidential student scholarship discussion notes',
    createdBy: adminUser._id,
  });

  const campaign = await Campaign.create({
    name: `Bridge Campaign ${unique}`,
    objective: 'Admission counselling verification',
    language: 'ta-en',
    startDateKey: '2026-12-01',
    endDateKey: '2026-12-31',
    startDate: new Date('2026-12-01T00:00:00.000Z'),
    endDate: new Date('2026-12-31T00:00:00.000Z'),
    callingWindow: {
      startTime: '09:30',
      endTime: '19:30',
      timezone: 'Asia/Kolkata',
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    },
    status: 'active',
    activatedAt: now,
    createdBy: adminUser._id,
  });

  await CampaignLead.create({
    campaignId: campaign._id,
    leadId: lead._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: adminUser._id,
  });

  const series = await KnowledgeSeries.create({
    slug: `bridge-series-${unique}`,
    title: 'AI Course Details',
    type: 'course',
    language: 'ta-en',
    nextVersionNumber: 2,
    latestApprovedVersion: 1,
    allocationState: 'ready',
    syncStatus: 'synced',
    createdBy: adminUser._id,
  });

  const kb = await KnowledgeBase.create({
    seriesId: series._id,
    version: 1,
    type: 'course',
    title: 'AI Course Details',
    summary: 'Approved syllabus summary',
    content: 'Duration is 6 months with guided capstone at WeGrow Skill Campus.',
    language: 'ta-en',
    status: 'approved',
    syncStatus: 'synced',
    approvedAt: now,
    approvedBy: adminUser._id,
    createdBy: adminUser._id,
  });

  const linkedKnowledgeVersions = [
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
    name: `Bridge Agent ${unique}`,
    slug: `bridge-agent-${unique}`,
    identity: 'WeGrow Admissions Assistant',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Warm and clear',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Assist admission enquiries accurately.',
      objectives: ['Answer syllabus questions politely'],
      introductionInstructions: 'Greet clearly and identify as AI.',
      enquiryHandlingInstructions: 'Use approved knowledge only.',
      followUpQuestions: ['Preferred batch?'],
      closingInstructions: 'Thank the student politely.',
      unclearOrUnrelatedInstructions: 'Escalate to human counselor.',
    },
    escalationRules: {
      escalateToHumanOnComplaints: true,
      escalateOnComplexFeeDispute: true,
      escalateOnOptOutRequest: true,
      maxConsecutiveClarifications: 2,
      escalationMessage: 'A counselor will reach out shortly.',
    },
    complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
    linkedKnowledgeVersions,
    status: 'active',
    isOperational: true,
    activeVersion: 1,
    syncStatus: 'synced',
    activatedAt: now,
    createdBy: adminUser._id,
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
    operationId: `op_bridge_${unique}`,
    fenceToken: 1,
    commitState: 'committed',
    snapshotHash,
    configSnapshot: {
      name: agent.name,
      status: agent.status,
      primaryLanguage: agent.primaryLanguage,
      linkedKnowledgeVersions,
    },
    committedAt: now,
    createdBy: adminUser._id,
  });

  return { now, adminUser, lead, campaign, agent };
}

test('Node HMAC signer validates secrets, computes constant-time signatures, and enforces skew', () => {
  assert.equal(LIVE_CALLING_ENABLED, false);
  assert.equal(RECORDING_ENABLED, false);

  for (const invalid of ['', 'short', 'change_this_to_a_shared_internal_secret']) {
    assert.throws(
      () => validateInternalSecret(invalid),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED
    );
  }

  const nowSec = 1797336000;
  const rawBody = JSON.stringify({ hello: 'wegrow' });
  const signed = signInternalRequest({
    method: 'POST',
    path: '/internal/v1/calls/execute',
    rawBody,
    secret: TEST_BRIDGE_SECRET,
    timestamp: nowSec,
    nonce: 'nonce_test_unit_0001',
  });

  const ok = verifyInternalSignature({
    method: 'POST',
    path: '/internal/v1/calls/execute',
    rawBody,
    headers: signed.headers,
    secret: TEST_BRIDGE_SECRET,
    maxSkewSeconds: 60,
    nowEpochSec: nowSec + 15,
  });
  assert.equal(ok.valid, true);

  const expired = verifyInternalSignature({
    method: 'POST',
    path: '/internal/v1/calls/execute',
    rawBody,
    headers: signed.headers,
    secret: TEST_BRIDGE_SECRET,
    maxSkewSeconds: 60,
    nowEpochSec: nowSec + 90,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.code, 'EXPIRED_INTERNAL_TIMESTAMP');

  const wrongSig = verifyInternalSignature({
    method: 'POST',
    path: '/internal/v1/calls/execute',
    rawBody,
    headers: { ...signed.headers, 'X-Internal-Signature': '0'.repeat(64) },
    secret: TEST_BRIDGE_SECRET,
    maxSkewSeconds: 60,
    nowEpochSec: nowSec,
  });
  assert.equal(wrongSig.valid, false);
  assert.equal(wrongSig.code, 'INVALID_INTERNAL_SIGNATURE');
});

test('Node bridge handles timeouts, unavailable service, invalid schemas, and zero auto-retry', async () => {
  let callCount = 0;
  const timeoutBridge = createAiEngineBridge({
    baseUrl: 'http://127.0.0.1:18999',
    secret: TEST_BRIDGE_SECRET,
    timeoutMs: 40,
    fetchImpl: (_url, init) => {
      callCount += 1;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    },
  });

  await assert.rejects(
    () =>
      timeoutBridge.checkInternalHealth({ correlationId: 'corr_timeout_test' }),
    (err) => err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT && err.statusCode === 504
  );
  // Strictly no automatic retries on timeout
  assert.equal(callCount, 1);

  const unavailableBridge = createAiEngineBridge({
    baseUrl: 'http://127.0.0.1:18999',
    secret: TEST_BRIDGE_SECRET,
    fetchImpl: async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    },
  });
  await assert.rejects(
    () => unavailableBridge.checkInternalHealth(),
    (err) => err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_UNAVAILABLE && err.statusCode === 503
  );

  // Invalid response schema (e.g. non-simulated liveCallingEnabled=true claim) must fail closed 502
  const invalidSchemaBridge = createAiEngineBridge({
    baseUrl: 'http://127.0.0.1:18999',
    secret: TEST_BRIDGE_SECRET,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'corr_invalid_schema' },
      json: async () => ({
        idempotencyKey: 'idem_12345678',
        idempotentReplay: false,
        correlationId: 'corr_invalid_schema',
        liveCallingEnabled: true, // forbidden!
      }),
    }),
  });
  await assert.rejects(
    () =>
      invalidSchemaBridge.executeSimulatedCall({ idempotencyKey: 'idem_12345678' }),
    (err) => err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE && err.statusCode === 502
  );
});

test('End-to-end signed Node.js <-> live Python FastAPI bridge, compliance, recovery, and PII safety', async (t) => {
  await acquireTestDbLock();
  const rsHandle = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStep4Test' });
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);

  await Promise.all([
    CallQueue.syncIndexes(),
    CallSession.syncIndexes(),
    CallAttempt.syncIndexes(),
  ]);

  const port = await getFreePort();
  const fastApiProc = await startTempFastApiServer(port, TEST_BRIDGE_SECRET);
  const liveBridge = createAiEngineBridge({
    baseUrl: `http://127.0.0.1:${port}`,
    secret: TEST_BRIDGE_SECRET,
    timeoutMs: 5000,
  });

  t.after(async () => {
    try {
      fastApiProc.kill();
    } catch {
      // Ignore child cleanup errors
    }
    try {
      await cleanStep4Collections();
    } finally {
      await rsHandle.stop();
      releaseTestDbLock();
    }
  });

  await t.test('Authenticated Node <-> Python health check + correlation ID + /simulation/v1 blocked in production', async () => {
    const corr = `corr_health_${crypto.randomUUID().slice(0, 8)}`;
    const res = await liveBridge.checkInternalHealth({ correlationId: corr });
    assert.equal(res.data.status, 'ok');
    assert.equal(res.data.authenticated, true);
    assert.equal(res.data.mode, 'simulated');
    assert.equal(res.correlationId, corr);
    assert.equal(res.data.featureFlags.liveCallingEnabled, false);
    assert.equal(res.data.featureFlags.recordingEnabled, false);
    assert.equal(res.data.featureFlags.sttEnabled, false);
    assert.equal(res.data.featureFlags.ttsEnabled, false);
    assert.equal(res.data.featureFlags.llmEnabled, false);
    assert.equal(res.data.featureFlags.openaiEnabled, false);
    assert.equal(res.data.featureFlags.sarvamEnabled, false);
    assert.equal(res.data.featureFlags.directDbAccessEnabled, false);

    // Confirm wrong secret rejected by live Python server
    const badBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: 'wrong_shared_secret_minimum_32_characters_long_999',
    });
    await assert.rejects(
      () => badBridge.checkInternalHealth(),
      (err) => err.statusCode === 401 && err.code === 'INVALID_INTERNAL_SIGNATURE'
    );
  });

  await t.test('prepareCallDispatch(mode=simulated_fastapi) executes signed simulation, propagates correlationId, and keeps PII protected', async () => {
    await cleanStep4Collections();
    const { now, adminUser, lead, campaign, agent } = await createBridgeFixtures();

    const enqueued = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_s4_${Date.now()}`,
      },
    });
    const lease = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'bridge-worker-1',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease.acquired, true);

    const corrId = `corr_e2e_${Date.now()}`;
    const dispatchKey = `disp_s4_${Date.now()}`;
    const result = await prepareCallDispatch({
      actor: adminUser,
      now,
      bridgeService: liveBridge,
      payload: {
        callQueueId: String(enqueued.queueItem._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: dispatchKey,
        mode: 'simulated_fastapi',
        correlationId: corrId,
      },
    });

    assert.equal(result.correlationId, corrId);
    assert.equal(result.callSession.executionMode, 'simulated_fastapi');
    assert.equal(result.callSession.status, 'completed');
    assert.equal(result.callSession.outcome, 'simulated_completed');
    assert.equal(result.callSession.isSimulated, true);
    assert.equal(result.callSession.placeholderConversation, true);
    assert.equal(result.callSession.liveCallingEnabled, false);
    assert.equal(result.callSession.recordingEnabled, false);
    assert.equal(result.callSession.correlationId, corrId);
    assert.ok(result.callSession.providerCallId.startsWith('sim_call_'));
    assert.equal(result.callAttempt.status, 'simulated_completed');
    assert.equal(result.callAttempt.adapterMode, 'simulated_fastapi');
    assert.equal(result.queueItem.status, 'prepared');
    assert.equal(result.simulationResult.mode, 'simulated');
    assert.equal(result.simulationResult.isSimulated, true);
    assert.equal(result.simulationResult.liveCallingEnabled, false);

    // Idempotent dispatch replay returns existing records cleanly without duplicating session/attempt
    const replay = await prepareCallDispatch({
      actor: adminUser,
      now,
      bridgeService: liveBridge,
      payload: {
        callQueueId: String(enqueued.queueItem._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: dispatchKey,
        mode: 'simulated_fastapi',
        correlationId: corrId,
      },
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(await CallSession.countDocuments({ callQueueId: enqueued.queueItem._id }), 1);
    assert.equal(await CallAttempt.countDocuments({ callQueueId: enqueued.queueItem._id }), 1);

    // Ensure raw mobile number, student name, secret, and signatures never appear in DB / AuditLog
    const rawDigits = lead.normalizedMobile.replace('+91', '');
    const audits = await AuditLog.find({}).lean();
    for (const doc of [result.callSession.toObject(), result.callAttempt.toObject(), ...audits]) {
      const s = JSON.stringify(doc);
      assert.equal(s.includes(rawDigits), false);
      assert.equal(s.includes('Meera Krishnan'), false);
      assert.equal(s.includes(TEST_BRIDGE_SECRET), false);
      assert.equal(s.includes('Confidential student scholarship'), false);
    }
  });

  await t.test('Bridge timeout interrupts attempt cleanly and transitions CallQueue to retry_scheduled while preserving consent/DNC gate', async () => {
    await cleanStep4Collections();
    const { now, adminUser, lead, campaign, agent } = await createBridgeFixtures();

    const enqueued = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_s4_fail_${Date.now()}`,
        maxAttempts: 3,
        cooldownMinutes: 60,
      },
    });

    const lease1 = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'bridge-worker-timeout',
        leaseDurationMs: 30000,
      },
    });

    const failingBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: TEST_BRIDGE_SECRET,
      fetchImpl: async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      },
    });

    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now,
          bridgeService: failingBridge,
          payload: {
            callQueueId: String(enqueued.queueItem._id),
            leaseToken: lease1.leaseToken,
            operationId: lease1.operationId,
            fenceToken: lease1.fenceToken,
            dispatchIdempotencyKey: `disp_s4_unavail_${Date.now()}`,
            mode: 'simulated_fastapi',
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_UNAVAILABLE && err.statusCode === 503
    );

    const queueAfterFail = await CallQueue.findById(enqueued.queueItem._id).lean();
    assert.equal(queueAfterFail.status, 'retry_scheduled');
    assert.equal(queueAfterFail.attemptCount, 1);
    assert.equal(queueAfterFail.lastFailureCode, CALLING_COMPLIANCE_ERRORS.AI_ENGINE_UNAVAILABLE);

    const interruptedSession = await CallSession.findOne({ callQueueId: enqueued.queueItem._id }).lean();
    assert.equal(interruptedSession.status, 'interrupted');
    assert.equal(interruptedSession.outcome, 'interrupted');

    // If Lead opts out before retry #2 (65 mins later in IST), Gate #2 still blocks before FastAPI is ever called!
    const retryTime = new Date(now.getTime() + 65 * 60 * 1000);
    const lease2 = await acquireCallQueueLease({
      actor: adminUser,
      now: retryTime,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'bridge-worker-retry',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease2.acquired, true);

    lead.doNotCall = true;
    await lead.save();

    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now: retryTime,
          bridgeService: liveBridge,
          payload: {
            callQueueId: String(enqueued.queueItem._id),
            leaseToken: lease2.leaseToken,
            operationId: lease2.operationId,
            fenceToken: lease2.fenceToken,
            dispatchIdempotencyKey: `disp_s4_dnc_retry_${Date.now()}`,
            mode: 'simulated_fastapi',
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL
    );

    const finalQueue = await CallQueue.findById(enqueued.queueItem._id).lean();
    assert.equal(finalQueue.status, 'cancelled');
    assert.equal(await CallSession.countDocuments({ callQueueId: enqueued.queueItem._id }), 1);
  });

  await t.test('Timeout after Python succeeds: retry reuses logical idempotency key with fresh HMAC/nonce and returns cached result with zero duplicate execution', async () => {
    await cleanStep4Collections();
    const { now, adminUser, lead, campaign, agent } = await createBridgeFixtures();

    const enqueued = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_s4_lost_resp_${Date.now()}`,
        maxAttempts: 3,
        cooldownMinutes: 60,
      },
    });
    const queueId = enqueued.queueItem._id;
    const expectedLogicalKey = `exec:${queueId}:cycle:1`;

    // Spy bridge captures every outbound signed request sent over live HTTP to FastAPI
    const observedHttpCalls = [];
    const spyBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 5000,
      fetchImpl: async (url, init) => {
        observedHttpCalls.push({
          url,
          headers: { ...init.headers },
          body: JSON.parse(init.body),
        });
        return globalThis.fetch(url, init);
      },
    });

    let capturedPythonProviderCallId = null;
    // Simulates: Node sends signed request -> Python executes & caches idempotency -> HTTP response lost / Node times out!
    const dropResponseAfterPythonSuccessBridge = {
      async executeSimulatedCall(payload, options) {
        const realResult = await spyBridge.executeSimulatedCall(payload, options);
        assert.equal(realResult.data.idempotentReplay, false);
        assert.equal(realResult.data.lifecycleState, 'completed');
        capturedPythonProviderCallId = realResult.data.providerCallId;
        throw new CallingError('Simulated response loss / client timeout after Python succeeded.', {
          statusCode: 504,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT,
        });
      },
    };

    const lease1 = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'worker-timeout-after-success',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease1.acquired, true);

    // Steps 1-5: Request succeeds on Python side, response drops -> Node times out and schedules retry
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now,
          bridgeService: dropResponseAfterPythonSuccessBridge,
          payload: {
            callQueueId: String(queueId),
            leaseToken: lease1.leaseToken,
            operationId: lease1.operationId,
            fenceToken: lease1.fenceToken,
            dispatchIdempotencyKey: `disp_lost_1_${Date.now()}`,
            mode: 'simulated_fastapi',
            correlationId: 'corr_attempt_1_lost',
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT && err.statusCode === 504
    );

    assert.equal(observedHttpCalls.length, 1);
    assert.equal(observedHttpCalls[0].body.idempotencyKey, expectedLogicalKey);
    assert.ok(capturedPythonProviderCallId.startsWith('sim_call_'));

    const qAfterTimeout = await CallQueue.findById(queueId).lean();
    assert.equal(qAfterTimeout.status, 'retry_scheduled');
    assert.equal(qAfterTimeout.attemptCount, 1);
    assert.equal(qAfterTimeout.logicalAttemptCycle, 1);
    assert.equal(qAfterTimeout.pendingExecutionIdempotencyKey, expectedLogicalKey);

    const s1 = await CallSession.findOne({ callQueueId: queueId, attemptNumber: 1 }).lean();
    const a1 = await CallAttempt.findOne({ callQueueId: queueId, attemptNumber: 1 }).lean();
    assert.equal(s1.status, 'interrupted');
    assert.equal(s1.outcome, 'interrupted');
    assert.equal(s1.logicalIdempotencyKey, expectedLogicalKey);
    assert.equal(a1.status, 'interrupted');
    assert.equal(a1.logicalIdempotencyKey, expectedLogicalKey);

    // Step 6: Retry the same logical operation after cooldown with live Python server
    const retryTime = new Date(now.getTime() + 65 * 60 * 1000);
    const lease2 = await acquireCallQueueLease({
      actor: adminUser,
      now: retryTime,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'worker-retry-after-loss',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease2.acquired, true);

    const retryResult = await prepareCallDispatch({
      actor: adminUser,
      now: retryTime,
      bridgeService: spyBridge,
      payload: {
        callQueueId: String(queueId),
        leaseToken: lease2.leaseToken,
        operationId: lease2.operationId,
        fenceToken: lease2.fenceToken,
        dispatchIdempotencyKey: `disp_retry_2_${Date.now()}`,
        mode: 'simulated_fastapi',
        correlationId: 'corr_attempt_2_retry',
      },
    });

    // Verify retry retained identical logical idempotencyKey while issuing fresh timestamp, nonce, & signature
    assert.equal(observedHttpCalls.length, 2);
    const req1 = observedHttpCalls[0];
    const req2 = observedHttpCalls[1];
    assert.equal(req2.body.idempotencyKey, expectedLogicalKey);
    assert.notEqual(req2.headers['X-Internal-Nonce'], req1.headers['X-Internal-Nonce']);
    assert.notEqual(req2.headers['X-Internal-Signature'], req1.headers['X-Internal-Signature']);
    assert.ok(Number(req2.headers['X-Internal-Timestamp']) >= Number(req1.headers['X-Internal-Timestamp']));

    // Verify Python recognized idempotent replay and returned exact original cached execution (zero duplicate call!)
    assert.equal(retryResult.simulationResult.idempotentReplay, true);
    assert.equal(retryResult.simulationResult.providerCallId, capturedPythonProviderCallId);
    assert.equal(retryResult.callSession.attemptNumber, 2);
    assert.equal(retryResult.callSession.status, 'completed');
    assert.equal(retryResult.callSession.outcome, 'simulated_completed');
    assert.equal(retryResult.callSession.idempotentReplayFromEngine, true);
    assert.equal(retryResult.callSession.providerCallId, capturedPythonProviderCallId);
    assert.equal(retryResult.callAttempt.status, 'simulated_completed');
    assert.equal(retryResult.callAttempt.idempotentReplayFromEngine, true);

    // Queue clears pendingExecutionIdempotencyKey and advances logicalAttemptCycle only after definitive response
    assert.equal(retryResult.queueItem.status, 'prepared');
    assert.equal(retryResult.queueItem.attemptCount, 2);
    assert.equal(retryResult.queueItem.pendingExecutionIdempotencyKey, null);
    assert.equal(retryResult.queueItem.logicalAttemptCycle, 2);

    // Reusing the same idempotencyKey with a modified logical payload triggers 409 IDEMPOTENCY_CONFLICT
    const conflictPayload = {
      ...req1.body,
      language: 'ta',
      correlationId: 'corr_conflict_check',
    };
    await assert.rejects(
      () =>
        liveBridge.executeSimulatedCall(conflictPayload, {
          correlationId: 'corr_conflict_check',
        }),
      (err) => err.statusCode === 409 && err.code === 'IDEMPOTENCY_CONFLICT'
    );

    // Verify stale lease recovery preserves pendingExecutionIdempotencyKey if crash occurred during dispatching
    await CallQueue.updateOne(
      { _id: queueId },
      {
        $set: {
          status: 'dispatching',
          pendingExecutionIdempotencyKey: 'exec_recovery_preserved_key',
          leaseExpiresAt: new Date(retryTime.getTime() - 5000),
          maxAttempts: 3,
        },
      }
    );
    const recovered = await recoverStaleQueueOperations({
      actor: adminUser,
      now: retryTime,
      payload: { campaignId: String(campaign._id) },
    });
    assert.equal(recovered.recoveredCount, 1);
    const afterRecovery = await CallQueue.findById(queueId).lean();
    assert.equal(afterRecovery.status, 'retry_scheduled');
    assert.equal(afterRecovery.pendingExecutionIdempotencyKey, 'exec_recovery_preserved_key');

    const replayAudit = await AuditLog.findOne({
      action: 'CALL_SIMULATED_EXECUTION_COMPLETED',
      resourceId: String(retryResult.callSession._id),
    }).lean();
    assert.ok(replayAudit);
    assert.equal(replayAudit.details.idempotentReplay, true);
    assert.equal(replayAudit.details.logicalIdempotencyKey, expectedLogicalKey);
  });
});
