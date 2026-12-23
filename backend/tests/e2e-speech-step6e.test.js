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
const {
  validateAudioBuffer,
  computeSpeechInputHash,
  MAX_AUDIO_BYTES,
} = require('../src/utils/audioPreflight');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED } = require('../src/utils/callingCompliance');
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
const { TransactionsUnsupportedError } = require('../src/utils/mongoTransaction');
const { hashPassword } = require('../src/utils/password');
const { signAuthToken } = require('../src/utils/jwt');

const TEST_BRIDGE_SECRET = 'node_python_bridge_step6e_e2e_secret_min_32_chars_2026';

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

function buildMinimalPcm16Buffer({ channels = 1, sampleCount = 320 } = {}) {
  const pcm = Buffer.alloc(sampleCount * channels * 2);
  for (let i = 0; i < sampleCount * channels; i += 1) {
    pcm.writeInt16LE(((i % 9) - 4) * 40, i * 2);
  }
  return pcm;
}

async function startTempFastApiServer(port, secret, { speechTurnTimeoutSeconds = '15.0' } = {}) {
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
        SPEECH_TURN_TIMEOUT_SECONDS: String(speechTurnTimeoutSeconds),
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

async function startIsolatedMongod({ replicaSet = true } = {}) {
  const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
  const port = await getFreePort();
  const dbPath = fs.mkdtempSync(
    path.join(os.tmpdir(), replicaSet ? 'wegrow-step6e-rs-' : 'wegrow-step6e-standalone-')
  );
  const args = replicaSet
    ? ['--replSet', 'rsStep6eTest', '--port', String(port), '--bind_ip', '127.0.0.1', '--dbpath', dbPath, '--oplogSize', '50']
    : ['--port', String(port), '--bind_ip', '127.0.0.1', '--dbpath', dbPath];

  const proc = spawn(mongodPath, args, { stdio: 'ignore' });
  const directUri = `mongodb://127.0.0.1:${port}/wegrow_voice_ai_test?directConnection=true`;

  try {
    if (replicaSet) {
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
          _id: 'rsStep6eTest',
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
          // Wait for PRIMARY election
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      await mongoose.disconnect();
      if (!ready) {
        throw new Error('Isolated replica-set mongod did not become PRIMARY in time.');
      }
    } else {
      const start = Date.now();
      while (Date.now() - start < 15000) {
        const isUp = await new Promise((resolve) => {
          const sock = net.createConnection({ port, host: '127.0.0.1' }, () => {
            sock.destroy();
            resolve(true);
          });
          sock.on('error', () => resolve(false));
        });
        if (isUp) break;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }

    return {
      uri: directUri,
      async stop() {
        await disconnectDB();
        if (proc.exitCode === null) {
          const exitPromise = new Promise((resolve) => proc.once('exit', resolve));
          proc.kill();
          await Promise.race([
            exitPromise,
            new Promise((resolve) => setTimeout(resolve, 3000)),
          ]);
          if (proc.exitCode === null) {
            proc.kill('SIGKILL');
          }
        }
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
      // Ignore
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
    sharedRsHandle = await startIsolatedMongod({ replicaSet: true });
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
  await disconnectDB();
});

async function seedE2EFixture({ leadMobile = '+919876506688' } = {}) {
  const unique = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const now = new Date('2026-06-15T06:00:00.000Z');
  const pwHash = await hashPassword('WeGrowStep6ETestPass123!');

  const admin = await User.create({
    name: 'Admin 6E',
    email: `admin6e-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const assignedStaff = await User.create({
    name: 'Assigned Staff 6E',
    email: `staff-assigned-6e-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const unassignedStaff = await User.create({
    name: 'Unassigned Staff 6E',
    email: `staff-unassigned-6e-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const ks = await KnowledgeSeries.create({
    slug: `course-fees-6e-${unique}`,
    type: 'policy',
    title: 'Sample Course Fee and Batch Guide',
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
    title: 'Full Stack Course Fee and Weekend Batch Policy',
    category: 'Fees',
    language: 'en',
    summary: 'Course fee is Rs 45,000 in 2 installments with weekend batch timings.',
    content: 'Approved course fee is Rs 45,000 with 2 installments and weekend batches.',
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
    name: `WeGrow Counsellor 6E ${unique}`,
    slug: `wegrow-counsellor-6e-${unique}`,
    identity: 'WeGrow Skill Campus Admissions Counsellor',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Warm and clear',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Assist admission enquiries accurately.',
      objectives: ['Answer course fees and batch schedule questions'],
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
    operationId: `op_6e_seed_${unique}`,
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
    studentName: 'Synthetic Student 6E',
    rawMobile: leadMobile.replace('+91', ''),
    normalizedMobile: leadMobile,
    course: 'Full Stack Web Development',
    qualification: 'B.Sc Computer Science',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `FORM-2026-6E-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const campaign = await Campaign.create({
    name: `WeGrow Step 6E E2E Campaign ${unique}`,
    objective: 'End-to-end speech-to-conversation verification',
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
    assignedStaff: [assignedStaff._id],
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

  return { admin, assignedStaff, unassignedStaff, kbFee, agent, agentVersion, lead, campaign };
}

async function prepareOpenSimulatedSession({ admin, campaign, lead, agent }) {
  const istNow = new Date('2026-06-15T06:00:00.000Z');
  await enqueueCompliantCall({
    actor: admin,
    payload: {
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      idempotencyKey: `idem_enq_6e_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    },
    now: istNow,
  });
  const leased = await acquireCallQueueLease({
    actor: admin,
    payload: { workerId: 'worker-6e-01', campaignId: String(campaign._id) },
    now: istNow,
  });
  const dispatchRes = await prepareCallDispatch({
    actor: admin,
    payload: {
      callQueueId: String(leased.queueItem._id),
      leaseToken: leased.leaseToken,
      operationId: leased.operationId,
      fenceToken: leased.fenceToken,
      dispatchIdempotencyKey: `idem_disp_6e_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      mode: 'compliance_dry_run',
    },
    now: istNow,
  });
  return dispatchRes.callSession;
}

async function prepareStandalonePreparedSession({ admin, campaign, lead, agent }) {
  const istNow = new Date('2026-06-15T06:00:00.000Z');
  const enq = await enqueueCompliantCall({
    actor: admin,
    payload: {
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      idempotencyKey: `idem_enq_6e_sa_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    },
    now: istNow,
  });
  const q = enq.queueItem;
  const sess = await CallSession.create({
    callQueueId: q._id,
    campaignId: q.campaignId,
    campaignLeadId: q.campaignLeadId,
    leadId: q.leadId,
    agentId: q.agentId,
    agentVersionId: q.agentVersionId,
    agentVersion: q.agentVersion,
    agentSnapshotHash: q.agentSnapshotHash,
    linkedKnowledgeVersions: q.linkedKnowledgeVersions,
    consentSnapshot: q.consentSnapshot,
    eligibilityDecision: q.eligibilityDecision,
    dispatchIdempotencyKey: `idem_disp_6e_sa_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    operationId: `op_6e_sa_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
    fenceToken: 1,
    attemptNumber: 1,
    direction: 'outbound',
    executionMode: 'compliance_dry_run',
    isSimulated: true,
    telephonyState: 'not_applicable',
    maskedMobile: q.maskedMobile,
    dialedMobileHash: q.mobileHash,
    dispatchedBy: admin._id,
    status: 'prepared',
    outcome: 'prepared_dry_run',
  });
  await CallQueue.updateOne({ _id: q._id }, { $set: { status: 'prepared', activeSessionId: sess._id } });
  return sess;
}

test('Step 6E E2E-1: Multi-Turn Tamil/English/Tanglish Grounded Speech Turns, History Ordering & RBAC', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedE2EFixture();
  const callSession = await prepareOpenSimulatedSession(fixture);
  const sessionId = String(callSession._id);

  const fastapiPort = await getFreePort();
  const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
  const prevFastApiUrl = process.env.FASTAPI_BASE_URL;
  const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.FASTAPI_BASE_URL = `http://127.0.0.1:${fastapiPort}`;
  process.env.INTERNAL_SERVICE_SECRET = TEST_BRIDGE_SECRET;

  const app = createApp({ enableLoginRateLimit: false });
  const adminToken = signAuthToken({
    userId: fixture.admin._id,
    role: fixture.admin.role,
    tokenVersion: fixture.admin.tokenVersion,
  }).token;
  const assignedStaffToken = signAuthToken({
    userId: fixture.assignedStaff._id,
    role: fixture.assignedStaff.role,
    tokenVersion: fixture.assignedStaff.tokenVersion,
  }).token;
  const unassignedStaffToken = signAuthToken({
    userId: fixture.unassignedStaff._id,
    role: fixture.unassignedStaff.role,
    tokenVersion: fixture.unassignedStaff.tokenVersion,
  }).token;

  const wavBuf = buildMinimalWavBuffer({ sampleRate: 16000, channels: 1 });
  const pcmBuf = buildMinimalPcm16Buffer({ channels: 1 });

  try {
    // Turn 1: English WAV -> grounded answer
    const rEn = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_en_1')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('languageHint', 'en')
      .field('language', 'en')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'en.wav', contentType: 'audio/wav' });
    assert.equal(rEn.status, 200);
    assert.equal(rEn.body.studentTurn.turnSequence, 1);
    assert.equal(rEn.body.assistantTurn.turnSequence, 2);
    assert.equal(rEn.body.assistantTurn.language, 'en');
    assert.ok(rEn.body.assistantTurn.citedKnowledgeIds.includes(String(fixture.kbFee._id)));
    validateAudioBuffer({
      buffer: Buffer.from(rEn.body.outputAudioBase64, 'base64'),
      audioFormat: 'wav',
      sampleRate: 16000,
      channels: 1,
    });

    // Turn 2: Tamil WAV with Tamil mock voice -> grounded answer
    const rTa = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_ta_2')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('languageHint', 'ta')
      .field('language', 'ta')
      .field('voiceId', 'wegrow_ta_female_mock')
      .field('mockScenario', 'tamil_fees')
      .attach('audio', wavBuf, { filename: 'ta.wav', contentType: 'audio/wav' });
    assert.equal(rTa.status, 200);
    assert.equal(rTa.body.studentTurn.turnSequence, 3);
    assert.equal(rTa.body.assistantTurn.turnSequence, 4);
    assert.equal(rTa.body.assistantTurn.language, 'ta');
    assert.ok(rTa.body.assistantTurn.citedKnowledgeIds.includes(String(fixture.kbFee._id)));
    assert.equal(rTa.body.assistantTurn.speechMetadata.ttsVoiceId, 'wegrow_ta_female_mock');

    // Turn 3: Tanglish PCM16 -> WAV grounded answer
    const rTaEn = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_taen_3')
      .field('audioFormat', 'pcm16')
      .field('sampleRate', '16000')
      .field('channels', '1')
      .field('languageHint', 'ta-en')
      .field('language', 'ta-en')
      .field('outputAudioFormat', 'wav')
      .field('mockScenario', 'tanglish_fees')
      .attach('audio', pcmBuf, { filename: 'taen.pcm', contentType: 'audio/l16' });
    assert.equal(rTaEn.status, 200);
    assert.equal(rTaEn.body.studentTurn.turnSequence, 5);
    assert.equal(rTaEn.body.assistantTurn.turnSequence, 6);
    assert.equal(rTaEn.body.assistantTurn.language, 'ta-en');
    assert.ok(rTaEn.body.assistantTurn.citedKnowledgeIds.includes(String(fixture.kbFee._id)));

    // Verify GET /api/calls/:callSessionId/turns returns ordered history (1..6), speechMetadata & RBAC
    const staffHist = await request(app)
      .get(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${assignedStaffToken}`)
      .set('X-Auth-Client', 'bearer');
    assert.equal(staffHist.status, 200);
    assert.equal(staffHist.body.turns.length, 6);
    assert.deepEqual(
      staffHist.body.turns.map((t) => [t.turnSequence, t.role]),
      [
        [1, 'student'],
        [2, 'assistant'],
        [3, 'student'],
        [4, 'assistant'],
        [5, 'student'],
        [6, 'assistant'],
      ]
    );
    assert.equal(staffHist.body.turns[0].speechMetadata.inputAudioFormat, 'wav');
    assert.equal(staffHist.body.turns[5].speechMetadata.ttsAudioValidated, undefined);
    assert.equal(staffHist.body.turns[5].speechMetadata.outputAudioValidated, true);
    assert.equal(staffHist.body.turns[0].requestPayloadHash, undefined);

    // afterSequence + limit pagination check
    const page2 = await request(app)
      .get(`/api/calls/${sessionId}/turns?afterSequence=2&limit=2`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer');
    assert.equal(page2.status, 200);
    assert.deepEqual(
      page2.body.turns.map((t) => t.turnSequence),
      [3, 4]
    );

    // Unassigned Staff rejected (403)
    const deniedHist = await request(app)
      .get(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${unassignedStaffToken}`)
      .set('X-Auth-Client', 'bearer');
    assert.equal(deniedHist.status, 403);

    // No raw audio Base64 or unmasked mobile anywhere in persisted turns or AuditLog
    const rawTurns = await ConversationTurn.find({ callSessionId: callSession._id }).lean();
    assert.equal(rawTurns.length, 6);
    const audits = await AuditLog.find({ resourceId: String(callSession._id) }).lean();
    assert.ok(!JSON.stringify(audits).includes('9876506688'));
    assert.ok(!JSON.stringify(rawTurns).includes(rEn.body.outputAudioBase64));

    // Confirm mockScenario stays locked to NODE_ENV=test
    process.env.NODE_ENV = 'development';
    const nonTestScenarioRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_nontest_block')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'en.wav', contentType: 'audio/wav' });
    assert.equal(nonTestScenarioRes.status, 403);
    assert.equal(nonTestScenarioRes.body.code, 'CALL_DISPATCH_FORBIDDEN');
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    process.env.FASTAPI_BASE_URL = prevFastApiUrl;
    process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    await stopTempFastApiServer(fastapiProc);
  }
});

test('Step 6E E2E-2: Ambiguous Refusal vs Explicit Opt-Out & Human Handover Lifecycle Over Live FastAPI', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedE2EFixture({ leadMobile: '+919876506611' });
  const sessionOptOut = await prepareOpenSimulatedSession(fixture);

  // Create a second active CallQueue entry for the same Lead on another campaign so opt-out cancels it
  const secondCampaign = await Campaign.create({
    name: 'Secondary Campaign For Opt-Out Cancel Verification',
    objective: 'Verify queued calls cancel on speech opt-out',
    language: 'en',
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
    status: 'active',
    activatedAt: new Date('2026-06-15T06:00:00.000Z'),
    createdBy: fixture.admin._id,
  });
  await CampaignLead.create({
    campaignId: secondCampaign._id,
    leadId: fixture.lead._id,
    selectionMode: 'individual',
    eligibilityAtSelection: 'eligible',
    addedBy: fixture.admin._id,
  });
  await enqueueCompliantCall({
    actor: fixture.admin,
    payload: {
      campaignId: String(secondCampaign._id),
      leadId: String(fixture.lead._id),
      agentId: String(fixture.agent._id),
      idempotencyKey: 'idem_enq_6e_secondary_cancel_01',
    },
    now: new Date('2026-06-15T07:30:00.000Z'),
  });

  // Second separate Lead + CallSession for Human Handover verification
  const handoverFixture = await seedE2EFixture({ leadMobile: '+919876506622' });
  const sessionHandover = await prepareOpenSimulatedSession(handoverFixture);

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
  const handoverAdminToken = signAuthToken({
    userId: handoverFixture.admin._id,
    role: handoverFixture.admin.role,
    tokenVersion: handoverFixture.admin.tokenVersion,
  }).token;

  const wavBuf = buildMinimalWavBuffer();

  try {
    // A. Ambiguous refusal does NOT trigger Lead DNC or close CallSession
    const rAmb = await request(app)
      .post(`/api/calls/${String(sessionOptOut._id)}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_ambig_1')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'ta-en')
      .field('language', 'ta-en')
      .field('mockScenario', 'ambiguous_refusal_tanglish')
      .attach('audio', wavBuf, { filename: 'amb.wav', contentType: 'audio/wav' });
    assert.equal(rAmb.status, 200);
    assert.equal(rAmb.body.assistantTurn.ambiguousRefusal, true);
    assert.equal(rAmb.body.assistantTurn.optOutDetected, false);
    assert.equal(rAmb.body.callSession.status, 'prepared');
    assert.equal(rAmb.body.callSession.ambiguousRefusalDetected, true);

    const leadAfterAmbig = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadAfterAmbig.doNotCall, false);
    assert.equal(leadAfterAmbig.consentStatus, 'granted');

    // B. Explicit Tamil opt-out updates Lead DNC, cancels other CallQueue, closes CallSession, blocks next turn
    const rOpt = await request(app)
      .post(`/api/calls/${String(sessionOptOut._id)}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_optout_2')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'ta')
      .field('language', 'ta')
      .field('mockScenario', 'opt_out_ta')
      .attach('audio', wavBuf, { filename: 'opt.wav', contentType: 'audio/wav' });
    assert.equal(rOpt.status, 200);
    assert.equal(rOpt.body.assistantTurn.optOutDetected, true);
    assert.equal(rOpt.body.assistantTurn.optOutConfidence, 'explicit');
    assert.equal(rOpt.body.callSession.status, 'completed');
    assert.equal(rOpt.body.callSession.optOutDetected, true);

    const leadAfterOpt = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadAfterOpt.doNotCall, true);
    assert.equal(leadAfterOpt.status, 'opted_out');
    assert.equal(leadAfterOpt.consentStatus, 'opted_out');

    const secondaryQueue = await CallQueue.findOne({ campaignId: secondCampaign._id }).lean();
    assert.equal(secondaryQueue.status, 'cancelled');

    const optAudits = await AuditLog.find({
      resourceId: String(fixture.lead._id),
      action: 'CONVERSATION_OPT_OUT_RECORDED',
    }).lean();
    assert.equal(optAudits.length, 1);

    const blockedAfterOpt = await request(app)
      .post(`/api/calls/${String(sessionOptOut._id)}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_after_opt_3')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'after.wav', contentType: 'audio/wav' });
    assert.equal(blockedAfterOpt.status, 409);
    assert.equal(blockedAfterOpt.body.code, 'SESSION_OPTED_OUT');

    // C. Human handover flags session, writes AuditLog, and blocks further AI turns with 409 SESSION_HANDOVER_REQUIRED
    const rHandover = await request(app)
      .post(`/api/calls/${String(sessionHandover._id)}/speech-turns`)
      .set('Authorization', `Bearer ${handoverAdminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_handover_1')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'ta')
      .field('language', 'ta')
      .field('mockScenario', 'handover_ta')
      .attach('audio', wavBuf, { filename: 'ho.wav', contentType: 'audio/wav' });
    assert.equal(rHandover.status, 200);
    assert.equal(rHandover.body.assistantTurn.requiresHumanHandover, true);
    assert.equal(rHandover.body.callSession.requiresHumanHandover, true);

    const handoverAudits = await AuditLog.find({
      resourceId: String(sessionHandover._id),
      action: 'CONVERSATION_HANDOVER_FLAGGED',
    }).lean();
    assert.equal(handoverAudits.length, 1);

    const blockedAfterHandover = await request(app)
      .post(`/api/calls/${String(sessionHandover._id)}/speech-turns`)
      .set('Authorization', `Bearer ${handoverAdminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_handover_2')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'ho2.wav', contentType: 'audio/wav' });
    assert.equal(blockedAfterHandover.status, 409);
    assert.equal(blockedAfterHandover.body.code, 'SESSION_HANDOVER_REQUIRED');
  } finally {
    process.env.FASTAPI_BASE_URL = prevFastApiUrl;
    process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    await stopTempFastApiServer(fastapiProc);
  }
});

test('Step 6E E2E-3: Validation, Normalized Idempotency Hash, Terminal Voice Errors & Live FastAPI Timeout Retry', async () => {
  await connectSharedReplicaSetDb();
  const fixture = await seedE2EFixture({ leadMobile: '+919876506633' });
  const callSession = await prepareOpenSimulatedSession(fixture);
  const sessionId = String(callSession._id);

  // Unit assertion on normalized computeSpeechInputHash
  const sha = 'a'.repeat(64);
  const h1 = computeSpeechInputHash({
    callSessionId: sessionId,
    turnId: 'turn_norm_1',
    inputAudioSha256: sha,
    audioFormat: 'wav',
    sampleRate: 16000,
    channels: 1,
    languageHint: 'EN',
    outputAudioFormat: 'wav',
    outputSampleRate: 16000,
    outputChannels: 1,
    voiceId: 'default',
    speakingRate: 1.0,
    language: 'en',
    mockScenario: '  English_Fees  ',
    ttsMockScenario: '  DEFAULT ',
  });
  const h2 = computeSpeechInputHash({
    callSessionId: sessionId,
    turnId: 'turn_norm_1',
    inputAudioSha256: sha,
    audioFormat: 'wav',
    sampleRate: 16000,
    channels: 1,
    languageHint: 'en',
    outputAudioFormat: 'wav',
    outputSampleRate: 16000,
    outputChannels: 1,
    voiceId: 'default',
    speakingRate: 1.0,
    language: 'en',
    mockScenario: 'english_fees',
    ttsMockScenario: 'default',
  });
  const hDiffHint = computeSpeechInputHash({
    callSessionId: sessionId,
    turnId: 'turn_norm_1',
    inputAudioSha256: sha,
    audioFormat: 'wav',
    sampleRate: 16000,
    channels: 1,
    languageHint: 'ta',
    outputAudioFormat: 'wav',
    outputSampleRate: 16000,
    outputChannels: 1,
    voiceId: 'default',
    speakingRate: 1.0,
    language: 'en',
    mockScenario: 'english_fees',
    ttsMockScenario: 'default',
  });
  assert.equal(h1, h2);
  assert.notEqual(h1, hDiffHint);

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
  const wavBuf = buildMinimalWavBuffer();

  try {
    // 1. Empty audio (0 bytes) & oversized audio (> 1 MiB)
    const emptyRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_empty_bytes')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .attach('audio', Buffer.alloc(0), { filename: 'empty.wav', contentType: 'audio/wav' });
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.body.code, 'EMPTY_AUDIO');

    const overRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_over_bytes')
      .field('audioFormat', 'pcm16')
      .field('sampleRate', '16000')
      .attach('audio', Buffer.alloc(MAX_AUDIO_BYTES + 16, 1), {
        filename: 'over.pcm',
        contentType: 'audio/l16',
      });
    assert.equal(overRes.status, 413);
    assert.equal(overRes.body.code, 'AUDIO_TOO_LARGE');

    // 2. Empty STT speech ('silence') -> live Python 422 EMPTY_STT_TRANSCRIPT & terminal staging
    const silRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_silence_1')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('mockScenario', 'silence')
      .attach('audio', wavBuf, { filename: 'sil.wav', contentType: 'audio/wav' });
    assert.equal(silRes.status, 422);
    assert.equal(silRes.body.code, 'EMPTY_STT_TRANSCRIPT');

    const silStage = await SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_6e_silence_1',
    });
    assert.equal(silStage.status, 'failed_terminal');
    assert.ok(silStage.expiresAt instanceof Date);

    // 3. Unsupported voice -> UNSUPPORTED_VOICE classified as failed_terminal
    const badVoiceRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_bad_voice_1')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('voiceId', 'unsupported_voice_name')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'v.wav', contentType: 'audio/wav' });
    assert.equal(badVoiceRes.status, 400);
    assert.equal(badVoiceRes.body.code, 'UNSUPPORTED_VOICE');

    const voiceStage = await SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_6e_bad_voice_1',
    });
    assert.equal(voiceStage.status, 'failed_terminal');

    // 4. First valid speech turn -> duplicate replay (trimmed case-insensitive scenario) -> conflicts on hint/scenario change
    const okRes = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_idem_check')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'en')
      .field('language', 'en')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'ok.wav', contentType: 'audio/wav' });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body.idempotentReplay, false);

    const replaySameNormalized = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_idem_check')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'en')
      .field('language', 'en')
      .field('mockScenario', '  English_Fees  ')
      .attach('audio', wavBuf, { filename: 'ok.wav', contentType: 'audio/wav' });
    assert.equal(replaySameNormalized.status, 200);
    assert.equal(replaySameNormalized.body.idempotentReplay, true);
    assert.equal(replaySameNormalized.body.outputAudioBase64, null);

    // Changed languageHint on same turnId + same audio -> 409 TURN_IDEMPOTENCY_CONFLICT
    const conflictHint = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_idem_check')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'ta')
      .field('language', 'en')
      .field('mockScenario', 'english_fees')
      .attach('audio', wavBuf, { filename: 'ok.wav', contentType: 'audio/wav' });
    assert.equal(conflictHint.status, 409);
    assert.equal(conflictHint.body.code, 'TURN_IDEMPOTENCY_CONFLICT');

    // Changed mockScenario / ttsMockScenario on same turnId + same audio -> 409 TURN_IDEMPOTENCY_CONFLICT
    const conflictScenario = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_idem_check')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'en')
      .field('language', 'en')
      .field('mockScenario', 'tamil_fees')
      .attach('audio', wavBuf, { filename: 'ok.wav', contentType: 'audio/wav' });
    assert.equal(conflictScenario.status, 409);
    assert.equal(conflictScenario.body.code, 'TURN_IDEMPOTENCY_CONFLICT');

    const conflictTtsScenario = await request(app)
      .post(`/api/calls/${sessionId}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_idem_check')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .field('languageHint', 'en')
      .field('language', 'en')
      .field('mockScenario', 'english_fees')
      .field('ttsMockScenario', 'timeout')
      .attach('audio', wavBuf, { filename: 'ok.wav', contentType: 'audio/wav' });
    assert.equal(conflictTtsScenario.status, 409);
    assert.equal(conflictTtsScenario.body.code, 'TURN_IDEMPOTENCY_CONFLICT');

    // 5. Live FastAPI STT timeout -> failed_retryable -> same-turnId retry against live FastAPI succeeds without duplicates
    const audioFile = { buffer: wavBuf, originalname: 'retry.wav', mimetype: 'audio/wav' };
    const realBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      speechTimeoutMs: 10000,
    });

    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_6e_live_retry',
            audioFormat: 'wav',
            sampleRate: 16000,
            languageHint: 'ta-en',
            language: 'ta-en',
            mockScenario: 'timeout',
          },
          audioFile,
          bridgeClient: realBridge,
        }),
      (err) => err.statusCode === 504 && err.code === 'STT_TIMEOUT'
    );

    const retryStaged = await SpeechTurnStaging.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_6e_live_retry',
    });
    assert.equal(retryStaged.status, 'failed_retryable');
    assert.equal(retryStaged.expiresAt, null);

    // Note: once failure was 'timeout' scenario, retry with SAME valid parameters & live bridge timeout recovery
    // Simulate client timeout (1ms bridge timeout against real FastAPI) then normal timeout retry:
    const tightLiveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      speechTimeoutMs: 1,
    });
    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_6e_bridge_timeout_live',
            audioFormat: 'wav',
            sampleRate: 16000,
            languageHint: 'ta-en',
            language: 'ta-en',
            mockScenario: 'tanglish_fees',
          },
          audioFile,
          bridgeClient: tightLiveBridge,
        }),
      (err) => err.statusCode === 504 && err.code === 'AI_ENGINE_TIMEOUT'
    );

    const recoveredLive = await processSimulatedSpeechTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_6e_bridge_timeout_live',
        audioFormat: 'wav',
        sampleRate: 16000,
        languageHint: 'ta-en',
        language: 'ta-en',
        mockScenario: 'tanglish_fees',
      },
      audioFile,
      bridgeClient: realBridge,
    });
    assert.equal(recoveredLive.recoveredPartialFailure, true);
    assert.equal(recoveredLive.studentTurn.turnSequence, 3);
    assert.equal(recoveredLive.assistantTurn.turnSequence, 4);
  } finally {
    process.env.FASTAPI_BASE_URL = prevFastApiUrl;
    process.env.INTERNAL_SERVICE_SECRET = prevSecret;
    await stopTempFastApiServer(fastapiProc);
  }
});

test('Step 6E E2E-4: Tx2B Partial-Failure Recovery Without Re-Calling Python & Standalone 503 Fail-Closed', async () => {
  // Part A: Replica-set Tx2B partial failure & resumption without extra Python call
  await connectSharedReplicaSetDb();
  const fixture = await seedE2EFixture({ leadMobile: '+919876506644' });
  const callSession = await prepareOpenSimulatedSession(fixture);
  const sessionId = String(callSession._id);
  const wavBuf = buildMinimalWavBuffer();
  const audioFile = { buffer: wavBuf, originalname: 'tx2b.wav', mimetype: 'audio/wav' };

  const fastapiPort = await getFreePort();
  const fastapiProc = await startTempFastApiServer(fastapiPort, TEST_BRIDGE_SECRET);
  try {
    const realBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      speechTimeoutMs: 10000,
    });
    let pythonBridgeCalls = 0;
    const countingBridge = {
      async processSpeechTurn(sid, payload, opts) {
        pythonBridgeCalls += 1;
        return realBridge.processSpeechTurn(sid, payload, opts);
      },
    };

    // Inject failure inside Tx2B after Tx2A committed student + assistant ('pending_side_effects') turns
    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_6e_tx2b_optout',
            audioFormat: 'wav',
            sampleRate: 16000,
            languageHint: 'en',
            language: 'en',
            mockScenario: 'opt_out_en',
          },
          audioFile,
          bridgeClient: countingBridge,
          _testHooks: { failAtStep: 'lead_opt_out' },
        }),
      /Injected partial failure before Lead opt-out update/
    );
    assert.equal(pythonBridgeCalls, 1);

    const midAssistant = await ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_6e_tx2b_optout',
      role: 'assistant',
    }).lean();
    assert.equal(midAssistant.processingStatus, 'pending_side_effects');
    const leadMid = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadMid.doNotCall, false);

    // Retry resumes Tx2B WITHOUT invoking Python again
    const resumed = await processSimulatedSpeechTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_6e_tx2b_optout',
        audioFormat: 'wav',
        sampleRate: 16000,
        languageHint: 'en',
        language: 'en',
        mockScenario: 'opt_out_en',
      },
      audioFile,
      bridgeClient: countingBridge,
    });
    assert.equal(pythonBridgeCalls, 1, 'Tx2B recovery must NEVER call Python again');
    assert.equal(resumed.recoveredPartialFailure, true);
    assert.equal(resumed.assistantTurn.processingStatus, 'completed');
    assert.equal(resumed.callSession.status, 'completed');
    assert.equal(resumed.callSession.optOutDetected, true);

    const leadDone = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadDone.doNotCall, true);

    const persistedTurns = await ConversationTurn.find({ callSessionId: callSession._id })
      .sort({ turnSequence: 1 })
      .lean();
    assert.equal(persistedTurns.length, 2);
    assert.deepEqual(
      persistedTurns.map((t) => t.turnSequence),
      [1, 2]
    );
  } finally {
    await stopTempFastApiServer(fastapiProc);
  }

  // Part B: Standalone MongoDB fails closed with 503 TRANSACTIONS_UNSUPPORTED across route, service, and cleanup
  await disconnectDB();
  const standalone = await startIsolatedMongod({ replicaSet: false });
  try {
    await connectDB(standalone.uri);
    await resetDb();
    const standaloneFixture = await seedE2EFixture({ leadMobile: '+919876506655' });
    const standaloneSession = await prepareStandalonePreparedSession(standaloneFixture);
    const app = createApp({ enableLoginRateLimit: false });
    const adminToken = signAuthToken({
      userId: standaloneFixture.admin._id,
      role: standaloneFixture.admin.role,
      tokenVersion: standaloneFixture.admin.tokenVersion,
    }).token;

    await assert.rejects(
      () =>
        processSimulatedSpeechTurn({
          actor: standaloneFixture.admin,
          callSessionId: String(standaloneSession._id),
          payload: { turnId: 'turn_6e_standalone_1', audioFormat: 'wav', sampleRate: 16000 },
          audioFile,
        }),
      (err) => err instanceof TransactionsUnsupportedError && err.statusCode === 503
    );

    const httpStandalone = await request(app)
      .post(`/api/calls/${String(standaloneSession._id)}/speech-turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .field('turnId', 'turn_6e_standalone_http')
      .field('audioFormat', 'wav')
      .field('sampleRate', '16000')
      .attach('audio', wavBuf, { filename: 'standalone.wav', contentType: 'audio/wav' });
    assert.equal(httpStandalone.status, 503);
    assert.equal(httpStandalone.body.code, 'TRANSACTIONS_UNSUPPORTED');

    await assert.rejects(
      () => reconcileOrphanedSpeechStaging({ actor: standaloneFixture.admin }),
      (err) => err instanceof TransactionsUnsupportedError && err.statusCode === 503
    );

    assert.equal(await SpeechTurnStaging.countDocuments({}), 0);
    assert.equal(await ConversationTurn.countDocuments({}), 0);
  } finally {
    await standalone.stop();
  }
});
