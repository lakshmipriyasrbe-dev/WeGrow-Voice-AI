const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { createApp } = require('../src/app');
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
const ConversationTurn = require('../src/models/ConversationTurn');
const SpeechTurnStaging = require('../src/models/SpeechTurnStaging');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { validateAudioBuffer, MAX_AUDIO_BYTES } = require('../src/utils/audioPreflight');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED, CallingError } = require('../src/utils/callingCompliance');
const { createAiEngineBridge } = require('../src/services/aiEngineBridgeService');
const {
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
} = require('../src/services/callingComplianceService');
const {
  processSimulatedSpeechTurn,
  reconcileOrphanedSpeechStaging,
} = require('../src/services/speechTurnService');
const { hashPassword } = require('../src/utils/password');
const { signAuthToken } = require('../src/utils/jwt');

const TEST_BRIDGE_SECRET = 'node_python_bridge_step6d_secret_at_least_32_bytes_2026';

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
        SPEECH_TURN_TIMEOUT_SECONDS: '15.0',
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
      stdio: ['ignore', 'pipe', 'pipe'],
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

async function startIsolatedReplicaSetMongod() {
  const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
  const port = await getFreePort();
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wegrow-step6d-rs-'));
  const proc = spawn(
    mongodPath,
    [
      '--replSet',
      'rsStep6dTest',
      '--port',
      String(port),
      '--bind_ip',
      '127.0.0.1',
      '--dbpath',
      dbPath,
      '--oplogSize',
      '50',
    ],
    { stdio: 'ignore' }
  );

  const directUri = `mongodb://127.0.0.1:${port}/wegrow_voice_ai_test?directConnection=true`;

  try {
    const start = Date.now();
    while (Date.now() - start < 20000) {
      try {
        await mongoose.connect(directUri, { serverSelectionTimeoutMS: 500 });
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    const admin = mongoose.connection.db.admin();
    await admin.command({
      replSetInitiate: {
        _id: 'rsStep6dTest',
        members: [{ _id: 0, host: `127.0.0.1:${port}` }],
      },
    });

    let ready = false;
    while (Date.now() - start < 25000) {
      try {
        const hello = await admin.command({ hello: 1 });
        if (hello && hello.isWritablePrimary === true) {
          ready = true;
          break;
        }
      } catch {
        // Retry while replica set elects primary
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    await mongoose.disconnect();
    if (!ready) {
      throw new Error('Isolated replica-set mongod did not become PRIMARY in time.');
    }

    return {
      uri: directUri,
      async stop() {
        await disconnectDB();
        proc.kill();
        await new Promise((resolve) => setTimeout(resolve, 600));
        try {
          fs.rmSync(dbPath, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      },
    };
  } catch (err) {
    try {
      await mongoose.disconnect();
    } catch {
      // Ignore cleanup error
    }
    proc.kill();
    throw err;
  }
}

let sharedRsHandle = null;

async function resetDb() {
  assertTestDatabase(process.env.MONGODB_TEST_URI);
  await Promise.all([
    SpeechTurnStaging.deleteMany({}),
    ConversationTurn.deleteMany({}),
    CallAttempt.deleteMany({}),
    CallSession.deleteMany({}),
    CallQueue.deleteMany({}),
    AiAgentVersion.deleteMany({}),
    AiAgent.deleteMany({}),
    KnowledgeBase.deleteMany({}),
    KnowledgeSeries.deleteMany({}),
    CampaignLead.deleteMany({}),
    Campaign.deleteMany({}),
    Lead.deleteMany({}),
    AuditLog.deleteMany({}),
    User.deleteMany({}),
  ]);
}

async function connectSharedReplicaSetDb() {
  if (!sharedRsHandle) {
    sharedRsHandle = await startIsolatedReplicaSetMongod();
  }
  await disconnectDB();
  await connectDB(sharedRsHandle.uri);
  await resetDb();
  await Promise.all([
    Lead.init(),
    Campaign.init(),
    CampaignLead.init(),
    CallQueue.init(),
    CallSession.init(),
    ConversationTurn.init(),
    SpeechTurnStaging.init(),
    AuditLog.init(),
  ]);
}

test.after(async () => {
  if (sharedRsHandle) {
    const handle = sharedRsHandle;
    sharedRsHandle = null;
    await handle.stop();
  }
});

async function seedFixture({ leadMobile = '+919876506677', consentStatus = 'granted', doNotCall = false } = {}) {
  const unique = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const now = new Date('2026-06-15T06:00:00.000Z');
  const pwHash = await hashPassword('WeGrowStep6DTestPass123!');

  const admin = await User.create({
    name: 'Admin 6D',
    email: `admin6d-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staff = await User.create({
    name: 'Staff 6D',
    email: `staff6d-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const ks = await KnowledgeSeries.create({
    slug: `course-fees-6d-${unique}`,
    type: 'policy',
    title: 'Sample Tuition Fee Guide',
    category: 'Fees',
    language: 'en',
    nextVersionNumber: 2,
    latestApprovedVersion: 1,
    allocationState: 'ready',
    syncStatus: 'synced',
    createdBy: admin._id,
  });

  const kbFee = await KnowledgeBase.create({
    seriesId: ks._id,
    version: 1,
    type: 'policy',
    title: 'Full Stack Course Fee Policy',
    category: 'Fees',
    language: 'en',
    summary: 'Approved tuition fee is Rs 45,000 in 2 installments.',
    content: 'Approved course fee is Rs 45,000 payable across 2 installments.',
    status: 'approved',
    syncStatus: 'synced',
    approvedAt: now,
    approvedBy: admin._id,
    createdBy: admin._id,
  });

  const linkedKnowledgeVersions = [
    {
      knowledgeBaseId: kbFee._id,
      seriesId: ks._id,
      version: kbFee.version,
      type: kbFee.type,
      language: kbFee.language,
      title: kbFee.title,
    },
  ];

  const agent = await AiAgent.create({
    name: `WeGrow Priya 6D ${unique}`,
    slug: `wegrow-priya-6d-${unique}`,
    identity: 'WeGrow Skill Campus Admissions Counsellor',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Warm and clear',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Assist admission enquiries accurately.',
      objectives: ['Answer tuition fee questions cleanly'],
      introductionInstructions: 'Identify as AI counsellor.',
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
      escalationMessage: 'A human counsellor will contact you shortly.',
    },
    linkedKnowledgeVersions,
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
    operationId: `op_6d_seed_${unique}`,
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
      linkedKnowledgeVersions,
    },
    committedAt: now,
    createdBy: admin._id,
  });

  const lead = await Lead.create({
    studentName: 'Divya Student',
    rawMobile: leadMobile.replace('+91', ''),
    normalizedMobile: leadMobile,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: doNotCall ? 'opted_out' : 'new',
    doNotCall,
    consentStatus: doNotCall ? 'opted_out' : consentStatus,
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2026-6D-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const campaign = await Campaign.create({
    name: `WeGrow Step 6D Speech Campaign ${unique}`,
    objective: 'Test Stage 2 speech-turn integration with Python mock engine',
    language: 'ta-en',
    startDate: new Date('2026-06-01T00:00:00.000Z'),
    startDateKey: '2026-06-01',
    endDate: new Date('2026-12-31T00:00:00.000Z'),
    endDateKey: '2026-12-31',
    callingWindow: {
      startTime: '00:00',
      endTime: '23:59',
      timezone: 'Asia/Kolkata',
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    },
    assignedStaff: [staff._id],
    status: 'active',
    activatedAt: now,
    createdBy: admin._id,
  });

  await CampaignLead.create({
    campaignId: campaign._id,
    leadId: lead._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: admin._id,
  });

  return { admin, staff, kbFee, agent, agentVersion, lead, campaign };
}

async function prepareOpenSimulatedSession({ admin, campaign, lead, agent }) {
  const istNow = new Date('2026-06-15T06:00:00.000Z');
  await enqueueCompliantCall({
    actor: admin,
    payload: {
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      idempotencyKey: `idem_enq_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    },
    now: istNow,
  });
  const leased = await acquireCallQueueLease({
    actor: admin,
    payload: { workerId: 'worker-6d-01', campaignId: String(campaign._id) },
    now: istNow,
  });
  const dispatchRes = await prepareCallDispatch({
    actor: admin,
    payload: {
      callQueueId: String(leased.queueItem._id),
      leaseToken: leased.leaseToken,
      operationId: leased.operationId,
      fenceToken: leased.fenceToken,
      dispatchIdempotencyKey: `idem_disp_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      mode: 'compliance_dry_run',
    },
    now: istNow,
  });
  return dispatchRes.callSession;
}

test('Step 6D Stage 2 Model Indexes & SpeechTurnStaging TTL Invariants', async () => {
  await connectSharedReplicaSetDb();
  const indexes = await SpeechTurnStaging.collection.indexes();

  const uniqueTurnIdx = indexes.find(
    (idx) => idx.key && idx.key.callSessionId === 1 && idx.key.turnId === 1 && idx.unique === true
  );
  assert.ok(uniqueTurnIdx, 'Expected unique {callSessionId, turnId} index on SpeechTurnStaging');

  const partialTtlIdx = indexes.find(
    (idx) =>
      idx.key &&
      idx.key.expiresAt === 1 &&
      idx.expireAfterSeconds === 0 &&
      idx.partialFilterExpression
  );
  assert.ok(partialTtlIdx, 'Expected partial TTL index on expiresAt');
  assert.deepEqual(partialTtlIdx.partialFilterExpression.status, {
    $in: ['failed_terminal', 'abandoned'],
  });

  const fixture = await seedFixture();
  const callSession = await prepareOpenSimulatedSession(fixture);
  const wavBuf = buildMinimalWavBuffer();

  // Verify pre('validate') enforces expiresAt=null on pending_python/failed_retryable/promoted
  for (const nonExpiringStatus of ['pending_python', 'failed_retryable', 'promoted']) {
    const doc = new SpeechTurnStaging({
      callSessionId: callSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: `turn_ttl_${nonExpiringStatus}`,
      requestId: `req_ttl_${nonExpiringStatus}`,
      correlationId: 'corr_ttl_001',
      inputAudioHash: 'a'.repeat(64),
      audioMeta: {
        audioFormat: 'wav',
        sampleRate: 16000,
        channels: 1,
        payloadBytes: wavBuf.length,
        inputAudioSha256: 'b'.repeat(64),
        language: 'en',
      },
      status: nonExpiringStatus,
      expiresAt: new Date(Date.now() + 60000),
    });
    await doc.validate();
    assert.equal(doc.expiresAt, null, `${nonExpiringStatus} MUST force expiresAt=null`);
  }

  for (const expiringStatus of ['failed_terminal', 'abandoned']) {
    const doc = new SpeechTurnStaging({
      callSessionId: callSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: `turn_ttl_${expiringStatus}`,
      requestId: `req_ttl_${expiringStatus}`,
      correlationId: 'corr_ttl_002',
      inputAudioHash: 'a'.repeat(64),
      audioMeta: {
        audioFormat: 'wav',
        sampleRate: 16000,
        channels: 1,
        payloadBytes: wavBuf.length,
        inputAudioSha256: 'b'.repeat(64),
        language: 'en',
      },
      status: expiringStatus,
      expiresAt: null,
    });
    await doc.validate();
    assert.ok(doc.expiresAt instanceof Date, `${expiringStatus} MUST set expiresAt Date`);
  }
});

test('Step 6D Stage 2 HTTP Route Auth, Validation, Preflight, Live Loopback FastAPI E2E & Replay', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedFixture();
  const callSession = await prepareOpenSimulatedSession(fixture);
  const sessionId = String(callSession._id);

  const fastapiPort = await getFreePort();
  const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
  const prevFastApiUrl = process.env.FASTAPI_BASE_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
  process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;

  const app = createApp({ enableLoginRateLimit: false });
  const adminToken = signAuthToken({
    userId: fixture.admin._id,
    role: fixture.admin.role,
    tokenVersion: fixture.admin.tokenVersion,
  }).token;
  const staffToken = signAuthToken({
    userId: fixture.staff._id,
    role: fixture.staff.role,
    tokenVersion: fixture.staff.tokenVersion,
  }).token;

  const validWav = buildMinimalWavBuffer({ sampleRate: 16000, channels: 1 });

  try {
    // 1. Unauthenticated (401) & Staff forbidden (403)
    const unauth = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_http_unauth')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .attach('audio', validWav, { filename: 'sample.wav', contentType: 'audio/wav' });
    assert.equal(unauth.status, 401);

    const staffRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${staffToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_http_staff')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .attach('audio', validWav, { filename: 'sample.wav', contentType: 'audio/wav' });
    assert.equal(staffRes.status, 403);

    // 2. Spoofed WAV / non-audio bytes & oversized (> 1 MiB) rejected before Python
    const pdfSpoof = Buffer.from('%PDF-1.7-FAKE_AUDIO_HEADER_PAD_DATA_TO_44_BYTES_LONG');
    const spoofRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_http_spoof')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .attach('audio', pdfSpoof, { filename: 'fake.wav', contentType: 'audio/wav' });
    assert.equal(spoofRes.status, 400);
    assert.equal(spoofRes.body.code, 'INVALID_AUDIO');

    const oversized = Buffer.alloc(MAX_AUDIO_BYTES + 64, 1);
    const bigRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_http_big')
      .field('audioFormat', 'pcm16')
      .field('sampleRate', '16000')
      .attach('audio', oversized, { filename: 'big.pcm', contentType: 'audio/l16' });
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.body.code, 'AUDIO_TOO_LARGE');

    // 3. Reject smuggled trusted context fields in strict Zod schema
    const smuggleRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_http_smuggle')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('agentConfig', '{"hacked":true}')
      .attach('audio', validWav, { filename: 'sample.wav', contentType: 'audio/wav' });
    assert.equal(smuggleRes.status, 400);

    // 4. Full End-to-End Node -> HMAC Bridge -> Live Local Python FastAPI -> MongoDB promotion
    const okRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6d_http_ok_01')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('languageHint', 'en')
      .field('language', 'en')
      .attach('audio', validWav, { filename: 'sample.wav', contentType: 'audio/wav' });

    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.idempotentReplay, false);
    assert.equal(okRes.body.audioCached, false);
    assert.ok(okRes.body.outputAudioBase64, 'Fresh turn returns transient synthesized audio');
    assert.equal(okRes.body.studentTurn.role, 'student');
    assert.equal(okRes.body.assistantTurn.role, 'assistant');
    assert.equal(okRes.body.assistantTurn.processingStatus, 'completed');
    assert.equal(okRes.body.callSession.isSimulated, true);
    assert.equal(okRes.body.callSession.liveCallingEnabled, false);
    assert.equal(okRes.body.callSession.recordingEnabled, false);
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    // Validate returned Base64 TTS audio & SHA-256 parity
    const ttsBuf = Buffer.from(okRes.body.outputAudioBase64, 'base64');
    const validatedOut = validateAudioBuffer({
      buffer: ttsBuf,
      audioFormat: 'wav',
      sampleRate: 16000,
      channels: 1,
    });
    assert.equal(validatedOut.sha256, okRes.body.speechMetadata.outputAudioSha256);

    // Staging record promoted cleanly with expiresAt === null
    const staging = await SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_6d_http_ok_01',
    });
    assert.equal(staging.status, 'promoted');
    assert.equal(staging.expiresAt, null);

    // AuditLog contains zero raw audio or unmasked mobile
    const audits = await AuditLog.find({ resourceId: String(callSession._id) }).lean();
    assert.ok(audits.some((a) => a.action === 'SPEECH_TURN_PROCESSED'));
    const auditSerialized = JSON.stringify(audits);
    assert.ok(!auditSerialized.includes('9876506677'));
    assert.ok(!auditSerialized.includes(okRes.body.outputAudioBase64));

    // 5. Duplicate identical audio replay returns cached turns with outputAudioBase64: null
    const replayRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6d_http_ok_01')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('languageHint', 'en')
      .field('language', 'en')
      .attach('audio', validWav, { filename: 'sample.wav', contentType: 'audio/wav' });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.idempotentReplay, true);
    assert.equal(replayRes.body.audioCached, false);
    assert.equal(replayRes.body.outputAudioBase64, null);

    // 6. Conflicting audio on same turnId rejected (409 TURN_IDEMPOTENCY_CONFLICT)
    const differentWav = buildMinimalWavBuffer({ sampleRate: 16000, channels: 1, sampleCount: 320 });
    const conflictRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6d_http_ok_01')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .attach('audio', differentWav, { filename: 'diff.wav', contentType: 'audio/wav' });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.code, 'TURN_IDEMPOTENCY_CONFLICT');

    // 7. Invalid HMAC against real FastAPI server returns 401 INVALID_INTERNAL_SIGNATURE
    const badBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: 'wrong_hmac_secret_at_least_32_characters_long_0001',
    });
    await assert.rejects(
      () => badBridge.checkInternalHealth(),
      (err) => err.statusCode === 401 && err.code === 'INVALID_INTERNAL_SIGNATURE'
    );
  } finally {
    process.env.FASTAPI_BASE_URL = prevFastApiUrl;
    process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    await stopTempFastApiServer(fastapiProc);
  }
});

test('Step 6D Stage 2 Bridge Timeouts (Full Body Read), Retryable vs Terminal Failures, Fencing & Consent', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedFixture();
  const callSession = await prepareOpenSimulatedSession(fixture);
  const validWav = buildMinimalWavBuffer();
  const audioFile = { buffer: validWav, originalname: 'test.wav', mimetype: 'audio/wav' };

  // 1. Timeout active through full body read (headers arrive immediately, stream stalls -> 504)
  let stallServer = null;
  try {
    const port = await getFreePort();
    stallServer = require('http').createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"partial":');
      // Intentionally stall stream indefinitely so AbortController must fire during body read
    });
    await new Promise((resolve) => stallServer.listen(port, '127.0.0.1', resolve));

    const tightBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: TEST_BRIDGE_SECRET,
      speechTimeoutMs: 120,
    });

    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: fixture.admin,
          callSessionId: String(callSession._id),
          payload: { turnId: 'turn_body_stall_1', audioFormat: 'wav', sampleRate: 16000 },
          audioFile,
          bridgeClient: tightBridge,
        }),
      (err) => err.statusCode === 504 && err.code === 'AI_ENGINE_TIMEOUT'
    );

    // Staging MUST be failed_retryable with expiresAt=null AND session lease MUST be released cleanly
    const staged = await SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_body_stall_1',
    });
    assert.equal(staged.status, 'failed_retryable');
    assert.equal(staged.expiresAt, null);

    const unlocked = await CallSession.findById(callSession._id);
    assert.equal(unlocked.pendingTurnLeaseToken, '');
  } finally {
    if (stallServer) {
      stallServer.closeAllConnections?.();
      await new Promise((resolve) => stallServer.close(resolve));
    }
  }

  // 1b. Oversized Python response rejected by readBoundedResponseText -> 502 AI_ENGINE_INVALID_RESPONSE
  let bigServer = null;
  try {
    const port = await getFreePort();
    bigServer = require('http').createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ huge: 'X'.repeat(8192) }));
    });
    await new Promise((resolve) => bigServer.listen(port, '127.0.0.1', resolve));

    const capBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: TEST_BRIDGE_SECRET,
      maxResponseBytes: 1024,
    });

    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: fixture.admin,
          callSessionId: String(callSession._id),
          payload: { turnId: 'turn_oversized_resp_1', audioFormat: 'wav', sampleRate: 16000 },
          audioFile,
          bridgeClient: capBridge,
        }),
      (err) => err.statusCode === 502 && err.code === 'AI_ENGINE_INVALID_RESPONSE'
    );
  } finally {
    if (bigServer) {
      bigServer.closeAllConnections?.();
      await new Promise((resolve) => bigServer.close(resolve));
    }
  }

  // 2. Oversized or invalid Python response fails closed (502) and permits recovery
  let callCounter = 0;
  const mockSuccessAudio = buildMinimalWavBuffer({ sampleRate: 16000, channels: 1 });
  const mockSuccessSha = crypto.createHash('sha256').update(mockSuccessAudio).digest('hex');

  const invalidThenOkBridge = {
    async processSpeechTurn(_sid, reqPayload) {
      callCounter += 1;
      if (callCounter === 1) {
        throw new CallingError('Python AI Engine returned an invalid response schema.', {
          statusCode: 502,
          code: 'AI_ENGINE_INVALID_RESPONSE',
        });
      }
      return {
        data: {
          correlationId: reqPayload.correlationId,
          callSessionId: reqPayload.callSessionId,
          executionMode: 'simulated',
          isSimulated: true,
          liveCallingEnabled: false,
          recordingEnabled: false,
          sttEnabled: false,
          ttsEnabled: false,
          llmEnabled: false,
          turnId: reqPayload.turnId,
          turnIndex: reqPayload.turnIndex,
          stt: {
            requestId: reqPayload.requestId,
            provider: 'mock_stt',
            status: 'success',
            detectedLanguage: 'en',
            confidence: 0.94,
            transcript: 'What is the Full Stack fee?',
            transcriptLength: 27,
            inputAudioBytes: validWav.length,
            inputAudioSha256: crypto.createHash('sha256').update(validWav).digest('hex'),
            inputDurationMs: 10,
            durationValidated: true,
            isFinal: true,
          },
          assistantMessage: 'Approved course fee is Rs 45,000 in 2 installments.',
          detectedLanguage: 'en',
          conversationStage: 'course_guidance',
          citedKnowledgeIds: [String(fixture.kbFee._id)],
          optOutDetected: false,
          optOutConfidence: 'none',
          optOutReason: null,
          ambiguousRefusal: false,
          requiresHumanHandover: false,
          handoverReason: null,
          safetyFlags: [],
          outcomeSummary: null,
          tokenUsage: { inputTokens: 10, cachedInputTokens: 5, outputTokens: 12, totalTokens: 22 },
          providerMeta: { provider: 'mock', model: 'mock-wegrow-step5a-v1', usedFallback: false },
          tts: {
            requestId: reqPayload.requestId,
            provider: 'mock_tts',
            language: 'en',
            voiceId: 'default',
            audioFormat: 'wav',
            sampleRate: 16000,
            channels: 1,
            durationMs: 10,
            outputAudioBytes: mockSuccessAudio.length,
            outputAudioBase64: mockSuccessAudio.toString('base64'),
            status: 'success',
            isFinal: true,
            metadata: {},
          },
          pipelineMeta: {
            execution_mode: 'offline_simulated',
            stt_provider: 'mock_stt',
            llm_provider: 'mock',
            tts_provider: 'mock_tts',
            stt_latency_ms: 1,
            conversation_latency_ms: 1,
            tts_latency_ms: 1,
            total_latency_ms: 3,
            output_audio_validated: true,
            output_audio_sha256: mockSuccessSha,
            tts_executed: true,
          },
        },
      };
    },
  };

  // Attempt 1 fails with invalid response -> failed_retryable; Attempt 2 recovers -> promoted!
  await assert.rejects(
    () =>
      processSimulatedSpeechTurn({
        actor: fixture.admin,
        callSessionId: String(callSession._id),
        payload: { turnId: 'turn_retry_recover_1', audioFormat: 'wav', sampleRate: 16000 },
        audioFile,
        bridgeClient: invalidThenOkBridge,
      }),
    (err) => err.code === 'AI_ENGINE_INVALID_RESPONSE'
  );

  const recovered = await processSimulatedSpeechTurn({
    actor: fixture.admin,
    callSessionId: String(callSession._id),
    payload: { turnId: 'turn_retry_recover_1', audioFormat: 'wav', sampleRate: 16000 },
    audioFile,
    bridgeClient: invalidThenOkBridge,
  });
  assert.equal(recovered.recoveredPartialFailure, true);
  assert.equal(recovered.assistantTurn.processingStatus, 'completed');

  // 3. Terminal Python failure -> failed_terminal with expiresAt Date, blocks same retry without Python
  const terminalBridge = {
    async processSpeechTurn() {
      callCounter += 1;
      throw new CallingError('Recognized speech transcript is empty.', {
        statusCode: 422,
        code: 'EMPTY_STT_TRANSCRIPT',
      });
    },
  };
  await assert.rejects(
    () =>
      processSimulatedSpeechTurn({
        actor: fixture.admin,
        callSessionId: String(callSession._id),
        payload: { turnId: 'turn_terminal_1', audioFormat: 'wav', sampleRate: 16000 },
        audioFile,
        bridgeClient: terminalBridge,
      }),
    (err) => err.code === 'EMPTY_STT_TRANSCRIPT'
  );
  const termStaging = await SpeechTurnStaging.findOne({
    callSessionId: callSession._id,
    turnId: 'turn_terminal_1',
  });
  assert.equal(termStaging.status, 'failed_terminal');
  assert.ok(termStaging.expiresAt instanceof Date);

  const prevCalls = callCounter;
  await assert.rejects(
    () =>
      processSimulatedSpeechTurn({
        actor: fixture.admin,
        callSessionId: String(callSession._id),
        payload: { turnId: 'turn_terminal_1', audioFormat: 'wav', sampleRate: 16000 },
        audioFile,
        bridgeClient: terminalBridge,
      }),
    (err) => err.code === 'EMPTY_STT_TRANSCRIPT'
  );
  assert.equal(callCounter, prevCalls, 'Terminal replay must NOT invoke Python again');

  // 4. Stale worker lease expiry + concurrency conflict & Tx2B side-effect failure recovery
  await assert.rejects(
    () =>
      processSimulatedSpeechTurn({
        actor: fixture.admin,
        callSessionId: String(callSession._id),
        payload: { turnId: 'turn_concurrent_a', audioFormat: 'wav', sampleRate: 16000 },
        audioFile,
        bridgeClient: invalidThenOkBridge,
        _testHooks: {
          async onAfterTx1Staging() {
            // Concurrent turn request while lease active MUST return 409 CONCURRENT_TURN_IN_PROGRESS
            await assert.rejects(
              () =>
                processSimulatedSpeechTurn({
                  actor: fixture.admin,
                  callSessionId: String(callSession._id),
                  payload: { turnId: 'turn_concurrent_b', audioFormat: 'wav', sampleRate: 16000 },
                  audioFile,
                  bridgeClient: invalidThenOkBridge,
                }),
              (err) => err.statusCode === 409 && err.code === 'CONCURRENT_TURN_IN_PROGRESS'
            );
          },
          async onAfterPythonCall() {
            // Simulate lease loss/superseded fence before Tx2A
            await CallSession.updateOne(
              { _id: callSession._id },
              { $inc: { pendingTurnFenceToken: 1 } }
            );
          },
        },
      }),
    (err) => err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
  );

  // Clean up test session & test DNC Lead block
  await CallSession.updateOne(
    { _id: callSession._id },
    { $set: { pendingTurnId: '', pendingTurnLeaseToken: '', pendingTurnLeaseExpiresAt: null } }
  );
  await Lead.updateOne({ _id: fixture.lead._id }, { $set: { doNotCall: true, consentStatus: 'opted_out' } });
  await assert.rejects(
    () =>
      processSimulatedSpeechTurn({
        actor: fixture.admin,
        callSessionId: String(callSession._id),
        payload: { turnId: 'turn_dnc_blocked', audioFormat: 'wav', sampleRate: 16000 },
        audioFile,
        bridgeClient: invalidThenOkBridge,
      }),
    (err) => err.code === 'LEAD_OPTED_OUT'
  );
});

test('Step 6D Stage 2 Cleanup Reconciliation: Closed Sessions, Active/Expired Leases, Uncertain Heal & Promoted Preservation', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedFixture();
  const closedSession = await prepareOpenSimulatedSession(fixture);
  const fixtureOpen = await seedFixture({ leadMobile: '+919876508899' });
  const openSession = await prepareOpenSimulatedSession(fixtureOpen);

  const wavBuf = buildMinimalWavBuffer();
  const sha = crypto.createHash('sha256').update(wavBuf).digest('hex');
  const now = new Date('2026-06-15T08:00:00.000Z');
  const baseAudioMeta = {
    audioFormat: 'wav',
    sampleRate: 16000,
    channels: 1,
    payloadBytes: wavBuf.length,
    inputAudioSha256: sha,
    language: 'en',
  };

  // Seed closedSession scenarios:
  // 1. Expired lease unresolved 'pending_python' -> should become abandoned
  // 2. Unresolved 'failed_retryable' -> should become abandoned
  // 3. Already 'promoted' -> MUST NEVER be abandoned or get expiresAt
  // 4. Stuck 'pending_python' where ConversationTurn ALREADY exists (uncertain) -> MUST heal to 'promoted'
  // 5. Unrelated still-eligible openSession 'pending_python' -> MUST stay untouched
  const [stExpired, stRetry, stPromoted, stHeal, stOpen] = await SpeechTurnStaging.create([
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: 'turn_clean_expired',
      requestId: 'req_clean_1',
      correlationId: 'corr_clean_1',
      inputAudioHash: '1'.repeat(64),
      audioMeta: baseAudioMeta,
      leaseToken: 'lease_expired_1',
      fenceToken: 2,
      status: 'pending_python',
      attemptCount: 1,
    },
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: 'turn_clean_retry',
      requestId: 'req_clean_2',
      correlationId: 'corr_clean_2',
      inputAudioHash: '2'.repeat(64),
      audioMeta: baseAudioMeta,
      status: 'failed_retryable',
      attemptCount: 1,
    },
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: 'turn_clean_promoted',
      requestId: 'req_clean_3',
      correlationId: 'corr_clean_3',
      inputAudioHash: '3'.repeat(64),
      audioMeta: baseAudioMeta,
      status: 'promoted',
      attemptCount: 1,
    },
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      turnId: 'turn_clean_heal',
      requestId: 'req_clean_4',
      correlationId: 'corr_clean_4',
      inputAudioHash: '4'.repeat(64),
      audioMeta: baseAudioMeta,
      status: 'pending_python',
      attemptCount: 1,
    },
    {
      callSessionId: openSession._id,
      campaignId: fixtureOpen.campaign._id,
      leadId: fixtureOpen.lead._id,
      turnId: 'turn_open_keep',
      requestId: 'req_open_1',
      correlationId: 'corr_open_1',
      inputAudioHash: '5'.repeat(64),
      audioMeta: baseAudioMeta,
      status: 'pending_python',
      attemptCount: 1,
    },
  ]);

  // Seed ConversationTurns for turn_clean_heal
  await ConversationTurn.create([
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      agentId: fixture.agent._id,
      agentVersion: 1,
      turnId: 'turn_clean_heal',
      turnSequence: 1,
      role: 'student',
      content: 'Fee details?',
      language: 'en',
      requestPayloadHash: '4'.repeat(64),
      isSimulated: true,
    },
    {
      callSessionId: closedSession._id,
      campaignId: fixture.campaign._id,
      leadId: fixture.lead._id,
      agentId: fixture.agent._id,
      agentVersion: 1,
      turnId: 'turn_clean_heal',
      turnSequence: 2,
      role: 'assistant',
      content: 'Fee is Rs 45,000.',
      language: 'en',
      requestPayloadHash: '4'.repeat(64),
      isSimulated: true,
    },
  ]);

  // First test CROSS-TURN ACTIVE LEASE protection:
  // Session holds active lease for Turn A ('turn_active_worker_a') while Turn B ('turn_clean_expired'),
  // Turn Retry ('turn_clean_retry'), and Turn Heal ('turn_clean_heal') are unresolved staging records.
  // Cleanup MUST defer ALL of them without modifying Turn A's lease or advancing pendingTurnFenceToken!
  await CallSession.updateOne(
    { _id: closedSession._id },
    {
      $set: {
        status: 'cancelled',
        pendingTurnId: 'turn_active_worker_a',
        pendingTurnLeaseToken: 'lease_active_a',
        pendingTurnFenceToken: 5,
        pendingTurnLeaseExpiresAt: new Date(now.getTime() + 60_000),
      },
    }
  );

  const crossTurnActiveRun = await reconcileOrphanedSpeechStaging({ now, actor: fixture.admin });
  assert.equal(crossTurnActiveRun.deferredActiveLeaseCount, 3);
  assert.equal(crossTurnActiveRun.abandonedCount, 0);
  assert.equal(crossTurnActiveRun.healedCount, 0);

  const sessionAfterCrossTurnDefer = await CallSession.findById(closedSession._id).lean();
  assert.equal(sessionAfterCrossTurnDefer.pendingTurnId, 'turn_active_worker_a');
  assert.equal(sessionAfterCrossTurnDefer.pendingTurnLeaseToken, 'lease_active_a');
  assert.equal(sessionAfterCrossTurnDefer.pendingTurnFenceToken, 5);

  const turnBAfterCrossTurnDefer = await SpeechTurnStaging.findById(stExpired._id).lean();
  assert.equal(turnBAfterCrossTurnDefer.status, 'pending_python');
  assert.equal(turnBAfterCrossTurnDefer.expiresAt, null);

  // Next test MATCHING-TURN ACTIVE LEASE protection + cleanup of non-matching turns once session has same-turn lease
  await CallSession.updateOne(
    { _id: closedSession._id },
    {
      $set: {
        pendingTurnId: 'turn_clean_expired',
        pendingTurnLeaseToken: 'lease_expired_1',
        pendingTurnFenceToken: 6,
        pendingTurnLeaseExpiresAt: new Date(now.getTime() + 60_000),
      },
    }
  );

  // Active lease for turn_clean_expired still defers session cleanup completely because fence is session-wide
  const matchingTurnActiveRun = await reconcileOrphanedSpeechStaging({ now, actor: fixture.admin });
  assert.equal(matchingTurnActiveRun.deferredActiveLeaseCount, 3);
  assert.equal(matchingTurnActiveRun.abandonedCount, 0);

  const stillPendingDueToActiveLease = await SpeechTurnStaging.findById(stExpired._id);
  assert.equal(stillPendingDueToActiveLease.status, 'pending_python');
  assert.equal(stillPendingDueToActiveLease.expiresAt, null);

  // Now advance past Turn A/matching lease expiry -> run cleanup again
  await CallSession.updateOne(
    { _id: closedSession._id },
    {
      $set: {
        pendingTurnId: 'turn_active_worker_a',
        pendingTurnLeaseToken: 'lease_active_a',
        pendingTurnFenceToken: 6,
      },
    }
  );
  const afterExpiryNow = new Date(now.getTime() + 120_000);
  const expiredLeaseRun = await reconcileOrphanedSpeechStaging({
    now: afterExpiryNow,
    actor: fixture.admin,
  });
  assert.equal(expiredLeaseRun.abandonedCount, 2); // turn_clean_expired (Turn B) + turn_clean_retry abandoned
  assert.equal(expiredLeaseRun.healedCount, 1); // turn_clean_heal healed to promoted

  const abandonedExpired = await SpeechTurnStaging.findById(stExpired._id);
  assert.equal(abandonedExpired.status, 'abandoned');
  assert.ok(abandonedExpired.expiresAt instanceof Date);

  const updatedSession = await CallSession.findById(closedSession._id);
  assert.equal(updatedSession.pendingTurnId, '');
  assert.equal(updatedSession.pendingTurnLeaseToken, '');
  assert.equal(updatedSession.pendingTurnLeaseExpiresAt, null);
  assert.ok(updatedSession.pendingTurnFenceToken > 6);

  // Repeated cleanup is idempotent (0 changes) & preserves promoted + unrelated open session
  const repeatRun = await reconcileOrphanedSpeechStaging({
    now: new Date(afterExpiryNow.getTime() + 5000),
    actor: fixture.admin,
  });
  assert.equal(repeatRun.abandonedCount, 0);
  assert.equal(repeatRun.healedCount, 0);

  const promotedCheck = await SpeechTurnStaging.findById(stPromoted._id);
  assert.equal(promotedCheck.status, 'promoted');
  assert.equal(promotedCheck.expiresAt, null);

  const healedCheck = await SpeechTurnStaging.findById(stHeal._id);
  assert.equal(healedCheck.status, 'promoted');
  assert.equal(healedCheck.expiresAt, null);

  const openCheck = await SpeechTurnStaging.findById(stOpen._id);
  assert.equal(openCheck.status, 'pending_python');
  assert.equal(openCheck.expiresAt, null);

  const retryDoc = await SpeechTurnStaging.findById(stRetry._id);
  assert.equal(retryDoc.status, 'abandoned');
});
