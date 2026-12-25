const test = require('node:test');
const assert = require('node:assert/strict');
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
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED, CallingError } = require('../src/utils/callingCompliance');
const { createAiEngineBridge } = require('../src/services/aiEngineBridgeService');
const {
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
} = require('../src/services/callingComplianceService');
const {
  TransactionsUnsupportedError,
  probeMongoTransactionSupport,
  supportsMongoTransactions,
  runInMongoTransaction,
} = require('../src/utils/mongoTransaction');
const { processSimulatedTurn } = require('../src/services/conversationTurnService');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const { hashPassword } = require('../src/utils/password');
const { signAuthToken } = require('../src/utils/jwt');

const TEST_BRIDGE_SECRET = 'node_python_bridge_step5c_secret_at_least_32_bytes_2026';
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

async function resetDb(expectedUri = process.env.MONGODB_TEST_URI) {
  assertTestDatabase(expectedUri);
  await Promise.all([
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

let sharedRsHandle = null;

async function startIsolatedReplicaSetMongod() {
  const mongodPath = 'C:\\Program Files\\MongoDB\\Server\\9.0\\bin\\mongod.exe';
  const port = await getFreePort();
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'wegrow-step5c-rs-'));
  const proc = spawn(
    mongodPath,
    [
      '--replSet',
      'rsStep5cTest',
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
        _id: 'rsStep5cTest',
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
        // Retry during replica-set election & oplog init
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    await mongoose.disconnect();
    if (!ready) {
      throw new Error('Isolated single-node replica-set mongod did not become PRIMARY in time.');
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
          // Best-effort temp dir cleanup on Windows
        }
      },
    };
  } catch (err) {
    try {
      await mongoose.disconnect();
    } catch {
      // Ignore cleanup disconnect failure
    }
    proc.kill();
    try {
      fs.rmSync(dbPath, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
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

async function seedFixture({ leadMobile = '+919876501122', assignedStaff = [] } = {}) {
  const unique = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const now = new Date('2026-06-15T06:00:00.000Z');
  const pwHash = await hashPassword('WeGrowStep5CTestPass123!');
  const admin = await User.create({
    name: 'Admin 5C',
    email: `admin5c-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const assignedStaffUser = await User.create({
    name: 'Assigned Staff 5C',
    email: `staff5c_assigned-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const unassignedStaffUser = await User.create({
    name: 'Unassigned Staff 5C',
    email: `staff5c_other-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    isActive: true,
  });

  const ks = await KnowledgeSeries.create({
    slug: `sample-fee-guide-${unique}`,
    type: 'policy',
    title: 'Sample Fee & Placement Guide',
    category: 'Admissions',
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
    title: 'Course Fee Policy',
    category: 'Fees',
    language: 'en',
    summary: 'Synthetic Rs 45,000 fee split in 2 installments',
    content: 'Synthetic course fee rule is Rs 45,000 payable in 2 installments with no unauthorized waivers.',
    status: 'approved',
    syncStatus: 'synced',
    approvedAt: now,
    approvedBy: admin._id,
    createdBy: admin._id,
  });

  const ksPlace = await KnowledgeSeries.create({
    slug: `placement-support-faq-${unique}`,
    type: 'faq',
    title: 'Placement Support FAQ',
    category: 'Placement',
    language: 'en',
    nextVersionNumber: 2,
    latestApprovedVersion: 1,
    allocationState: 'ready',
    syncStatus: 'synced',
    createdBy: admin._id,
  });

  const kbPlace = await KnowledgeBase.create({
    seriesId: ksPlace._id,
    version: 1,
    type: 'faq',
    title: 'Placement Assistance Support',
    category: 'Placement',
    language: 'en',
    summary: 'Resume prep and mock interviews without job guarantee',
    content: 'We provide resume prep, mock interviews, and recruiter drives; job guarantee is not promised.',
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
    {
      knowledgeBaseId: kbPlace._id,
      seriesId: ksPlace._id,
      version: kbPlace.version,
      type: kbPlace.type,
      language: kbPlace.language,
      title: kbPlace.title,
    },
  ];

  const agent = await AiAgent.create({
    name: `WeGrow Priya 5C ${unique}`,
    slug: `wegrow-priya-5c-${unique}`,
    identity: 'WeGrow Skill Campus Admissions Counsellor',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Warm, accurate, and clear',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Assist admission enquiries accurately.',
      objectives: ['Answer syllabus and fee questions politely'],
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
    operationId: `op_5c_seed_${unique}`,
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
    studentName: 'Anitha Student',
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
    consentEvidenceRef: `FORM-2026-5C-${unique}`,
    consentRecordedAt: now,
    createdBy: admin._id,
  });

  const campaign = await Campaign.create({
    name: `WeGrow Step 5C Simulation Campaign ${unique}`,
    objective: 'Test durable conversation turns across Node and Python',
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
    assignedStaff: assignedStaff.length > 0 ? assignedStaff : [assignedStaffUser._id],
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

  return {
    admin,
    assignedStaffUser,
    unassignedStaffUser,
    kbFee,
    kbPlace,
    agent,
    agentVersion,
    lead,
    campaign,
  };
}

async function prepareOpenSimulatedSession({ admin, campaign, lead, agent }) {
  const istNow = new Date('2026-06-15T06:00:00.000Z'); // 11:30 IST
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
    payload: { workerId: 'worker-5c-01', campaignId: String(campaign._id) },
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

async function prepareStandalonePreparedSession({ admin, campaign, lead, agent }) {
  const istNow = new Date('2026-06-15T06:00:00.000Z');
  const enq = await enqueueCompliantCall({
    actor: admin,
    payload: {
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      idempotencyKey: `idem_enq_sa_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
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
    dispatchIdempotencyKey: `idem_disp_sa_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
    operationId: `op_sa_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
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

test('Module 6 Step 5C: End-to-end Node durable turn persistence <-> live Python FastAPI bridge', async () => {
  await acquireTestDbLock();
  const port = await getFreePort();
  let fastApiProc = null;

  try {
    await connectSharedReplicaSetDb();
    fastApiProc = await startTempFastApiServer(port, TEST_BRIDGE_SECRET);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${port}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 5000,
    });

    const fixture = await seedFixture();
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);

    // 1. Multi-turn sequence over real signed Node -> Python FastAPI bridge
    const turn1Res = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_5c_001',
        studentMessage: 'What is the Full Stack course tuition fee?',
        language: 'en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(turn1Res.idempotentReplay, false);
    assert.equal(turn1Res.studentTurn.turnSequence, 1);
    assert.equal(turn1Res.assistantTurn.turnSequence, 2);
    assert.ok(turn1Res.assistantTurn.citedKnowledgeIds.includes(String(fixture.kbFee._id)));
    assert.equal(turn1Res.callSession.simulatedTurnCount, 1);
    assert.equal(turn1Res.callSession.conversationStage, turn1Res.assistantTurn.conversationStage);
    assert.equal(turn1Res.callSession.isSimulated, true);
    assert.equal(turn1Res.callSession.liveCallingEnabled, false);
    assert.equal(turn1Res.callSession.recordingEnabled, false);

    // 2. Turn 2 verifies Node loads prior turn history cleanly + PII is scrubbed before persistence & audit
    const turn2Res = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_5c_002',
        studentMessage: 'Call me on +919876543210 or anitha@example.com about placement support.',
        language: 'en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(turn2Res.studentTurn.turnSequence, 3);
    assert.equal(turn2Res.assistantTurn.turnSequence, 4);
    assert.ok(!turn2Res.studentTurn.content.includes('9876543210'));
    assert.ok(!turn2Res.studentTurn.content.includes('anitha@example.com'));
    assert.equal(turn2Res.callSession.simulatedTurnCount, 2);

    // 3. Ambiguous refusal preserves CallSession & Lead eligibility (no false permanent DNC)
    const turn3Res = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_5c_003',
        studentMessage: 'Ippothaikku venam.',
        language: 'ta-en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(turn3Res.assistantTurn.ambiguousRefusal, true);
    assert.equal(turn3Res.assistantTurn.optOutDetected, false);
    assert.equal(turn3Res.callSession.optOutDetected, false);
    assert.equal(turn3Res.callSession.ambiguousRefusalDetected, true);
    assert.equal(turn3Res.callSession.status, 'prepared');

    const leadAfterAmbiguous = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadAfterAmbiguous.doNotCall, false);
    assert.equal(leadAfterAmbiguous.consentStatus, 'granted');

    // 4. Handover turn updates CallSession handover flag & AuditLog
    const turn4Res = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_5c_004',
        studentMessage: 'Please ask a human counsellor to call me back.',
        language: 'en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(turn4Res.assistantTurn.requiresHumanHandover, true);
    assert.equal(turn4Res.callSession.requiresHumanHandover, true);

    // 5. Idempotency replay & conflict check
    const replayRes = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_5c_004',
        studentMessage: 'Please ask a human counsellor to call me back.',
        language: 'en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(replayRes.idempotentReplay, true);
    assert.equal(replayRes.assistantTurn._id.toString(), turn4Res.assistantTurn._id.toString());

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_5c_004',
            studentMessage: 'Completely different message with same turnId.',
            language: 'en',
          },
          bridgeClient: liveBridge,
        }),
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'TURN_IDEMPOTENCY_CONFLICT'
    );

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_5c_004_blocked_after_handover',
            studentMessage: 'Are there evening batches?',
            language: 'en',
          },
          bridgeClient: liveBridge,
        }),
      (err) =>
        err instanceof CallingError &&
        err.statusCode === 409 &&
        err.code === 'SESSION_HANDOVER_REQUIRED' &&
        Boolean(err.details?.handoverReason) &&
        Boolean(err.details?.handoverFlaggedAt)
    );

    // 6. Prepare a second session on another IST day for Lead + enqueue an extra queued call before explicit opt-out
    const extraCampaign = await Campaign.create({
      name: 'Second Campaign Cancel On OptOut',
      objective: 'Verify opt-out cancels active queued calls',
      language: 'en',
      startDate: fixture.campaign.startDate,
      startDateKey: fixture.campaign.startDateKey,
      endDate: fixture.campaign.endDate,
      endDateKey: fixture.campaign.endDateKey,
      callingWindow: fixture.campaign.callingWindow,
      status: 'active',
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: extraCampaign._id,
      leadId: fixture.lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const extraEnq = await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(extraCampaign._id),
        leadId: String(fixture.lead._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_cancel_check_001',
      },
      now: new Date('2026-06-16T07:30:00.000Z'),
    });
    assert.equal(extraEnq.queueItem.status, 'pending');

    const optOutCampaign = await Campaign.create({
      name: 'OptOut Verification Campaign',
      objective: 'Verify explicit opt-out closes CallSession and sets DNC',
      language: 'ta-en',
      startDate: fixture.campaign.startDate,
      startDateKey: fixture.campaign.startDateKey,
      endDate: fixture.campaign.endDate,
      endDateKey: fixture.campaign.endDateKey,
      callingWindow: fixture.campaign.callingWindow,
      assignedStaff: [fixture.assignedStaffUser._id],
      status: 'active',
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: optOutCampaign._id,
      leadId: fixture.lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(optOutCampaign._id),
        leadId: String(fixture.lead._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_optout_sess_enq',
      },
      now: new Date('2026-06-17T06:00:00.000Z'),
    });
    const optOutLeased = await acquireCallQueueLease({
      actor: fixture.admin,
      payload: { workerId: 'worker-5c-optout', campaignId: String(optOutCampaign._id) },
      now: new Date('2026-06-17T06:00:00.000Z'),
    });
    const optOutDispatch = await prepareCallDispatch({
      actor: fixture.admin,
      payload: {
        callQueueId: String(optOutLeased.queueItem._id),
        leaseToken: optOutLeased.leaseToken,
        operationId: optOutLeased.operationId,
        fenceToken: optOutLeased.fenceToken,
        dispatchIdempotencyKey: 'idem_optout_sess_disp',
        mode: 'compliance_dry_run',
      },
      now: new Date('2026-06-17T06:00:00.000Z'),
    });
    const optOutSessionId = String(optOutDispatch.callSession._id);

    // 7. Explicit opt-out closes CallSession, sets Lead DNC, cancels queued calls, and blocks further turns
    const optOutTurn = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: optOutSessionId,
      payload: {
        turnId: 'turn_5c_005_optout',
        studentMessage: 'Enakku call panna vendam. Stop calling me.',
        language: 'ta-en',
      },
      bridgeClient: liveBridge,
    });
    assert.equal(optOutTurn.assistantTurn.optOutDetected, true);
    assert.equal(optOutTurn.callSession.optOutDetected, true);
    assert.equal(optOutTurn.callSession.conversationStage, 'opted_out');
    assert.equal(optOutTurn.callSession.status, 'completed');

    const optedOutLead = await Lead.findById(fixture.lead._id).lean();
    assert.equal(optedOutLead.doNotCall, true);
    assert.equal(optedOutLead.status, 'opted_out');
    assert.equal(optedOutLead.consentStatus, 'opted_out');

    const cancelledQueueDoc = await CallQueue.findById(extraEnq.queueItem._id).lean();
    assert.equal(cancelledQueueDoc.status, 'cancelled');

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: optOutSessionId,
          payload: {
            turnId: 'turn_5c_006_after_optout',
            studentMessage: 'Hello?',
            language: 'en',
          },
          bridgeClient: liveBridge,
        }),
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'SESSION_OPTED_OUT'
    );

    // 8. AuditLog verification: events recorded with zero raw student PII
    const logs = await AuditLog.find({ resourceId: String(callSession._id) }).lean();
    assert.ok(logs.some((l) => l.action === 'CONVERSATION_TURN_PROCESSED'));
    assert.ok(logs.some((l) => l.action === 'CONVERSATION_HANDOVER_FLAGGED'));
    const allLogsJson = JSON.stringify(logs);
    assert.ok(!allLogsJson.includes('9876543210'));
    assert.ok(!allLogsJson.includes('anitha@example.com'));
  } finally {
    await stopTempFastApiServer(fastApiProc);
    await disconnectDB();
    releaseTestDbLock();
  }
});

test('Module 6 Step 5C: Express API routes, RBAC, Staff scoping, interrupted recovery & validation', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876502233' });
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);
    const app = createApp({ enableLoginRateLimit: false });

    const adminToken = signAuthToken({
      userId: fixture.admin._id,
      role: fixture.admin.role,
      tokenVersion: fixture.admin.tokenVersion,
    }).token;
    const assignedStaffToken = signAuthToken({
      userId: fixture.assignedStaffUser._id,
      role: fixture.assignedStaffUser.role,
      tokenVersion: fixture.assignedStaffUser.tokenVersion,
    }).token;
    const unassignedStaffToken = signAuthToken({
      userId: fixture.unassignedStaffUser._id,
      role: fixture.unassignedStaffUser.role,
      tokenVersion: fixture.unassignedStaffUser.tokenVersion,
    }).token;

    // 1. Unauthenticated POST /turns rejected
    const unauthRes = await request(app)
      .post(`/api/calls/${sessionId}/turns`)
      .set('X-Auth-Client', 'bearer')
      .send({ turnId: 'turn_http_1', studentMessage: 'Hello' });
    assert.equal(unauthRes.status, 401);

    // 2. Staff cannot execute POST /turns (403)
    const staffPostRes = await request(app)
      .post(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${assignedStaffToken}`)
      .set('X-Auth-Client', 'bearer')
      .send({ turnId: 'turn_http_staff', studentMessage: 'Hello' });
    assert.equal(staffPostRes.status, 403);

    // 3. Zod validation rejects unknown/empty fields cleanly (400)
    const badBodyRes = await request(app)
      .post(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .send({ turnId: 'bad', studentMessage: '' });
    assert.equal(badBodyRes.status, 400);

    // 4. Interrupted recovery test: timeout on attempt 1 leaves staged student turn without assistant,
    // retry with identical turnId resumes same sequence without duplicate student turn.
    let timeoutOnce = true;
    const flakyBridge = {
      async processConversationTurn(_sid, payload) {
        if (timeoutOnce) {
          timeoutOnce = false;
          throw new CallingError('Simulated timeout', {
            statusCode: 504,
            code: 'AI_ENGINE_TIMEOUT',
          });
        }
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: 'Recovered grounded response.',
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
            tokenUsage: {
              inputTokens: 100,
              cachedInputTokens: 50,
              outputTokens: 30,
              totalTokens: 130,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.5,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: { turnId: 'turn_retry_recovery', studentMessage: 'What is the fee?' },
          bridgeClient: flakyBridge,
        }),
      (err) => err instanceof CallingError && err.code === 'AI_ENGINE_TIMEOUT'
    );

    const stagedOnly = await ConversationTurn.find({ callSessionId: callSession._id }).lean();
    assert.equal(stagedOnly.length, 1);
    assert.equal(stagedOnly[0].role, 'student');

    const recovered = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: { turnId: 'turn_retry_recovery', studentMessage: 'What is the fee?' },
      bridgeClient: flakyBridge,
    });
    assert.equal(recovered.idempotentReplay, false);
    assert.equal(recovered.studentTurn.turnSequence, 1);
    assert.equal(recovered.assistantTurn.turnSequence, 2);

    // 5. GET /api/calls/:callSessionId/turns: assigned Staff gets ordered history, unassigned Staff rejected (403)
    const assignedGet = await request(app)
      .get(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${assignedStaffToken}`);
    assert.equal(assignedGet.status, 200);
    assert.equal(assignedGet.body.turns.length, 2);
    assert.equal(assignedGet.body.turns[0].role, 'student');
    assert.equal(assignedGet.body.turns[1].role, 'assistant');
    assert.equal(assignedGet.body.callSession.isSimulated, true);
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    const unassignedGet = await request(app)
      .get(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${unassignedStaffToken}`);
    assert.equal(unassignedGet.status, 403);
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});


test('Module 6 Step 5C Part 1: Durable partial-failure recovery resumes incomplete side effects without re-calling Python', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876503344' });
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);

    // Enqueue a secondary active queue item on another IST day so opt-out queue cancellation has real work
    const secondaryCampaign = await Campaign.create({
      name: 'Secondary Campaign Recovery Check',
      objective: 'Verify idempotent queue cancellation during partial failure recovery',
      language: 'en',
      startDate: fixture.campaign.startDate,
      startDateKey: fixture.campaign.startDateKey,
      endDate: fixture.campaign.endDate,
      endDateKey: fixture.campaign.endDateKey,
      callingWindow: fixture.campaign.callingWindow,
      status: 'active',
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: secondaryCampaign._id,
      leadId: fixture.lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const pendingQueueRes = await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(secondaryCampaign._id),
        leadId: String(fixture.lead._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_partial_recovery_q',
      },
      now: new Date('2026-06-18T07:00:00.000Z'),
    });
    assert.equal(pendingQueueRes.queueItem.status, 'pending');

    let pythonCalls = 0;
    const countingOptOutBridge = {
      async processConversationTurn(_sid, payload) {
        pythonCalls += 1;
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: 'Understood. We have marked Do-Not-Call.',
            detectedLanguage: 'en',
            conversationStage: 'opted_out',
            citedKnowledgeIds: [],
            optOutDetected: true,
            optOutConfidence: 'explicit',
            optOutReason: 'Stop calling me immediately',
            ambiguousRefusal: false,
            requiresHumanHandover: false,
            handoverReason: null,
            safetyFlags: [],
            outcomeSummary: null,
            tokenUsage: {
              inputTokens: 90,
              cachedInputTokens: 0,
              outputTokens: 20,
              totalTokens: 110,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.0,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    const failAfterAssistantPayload = {
      turnId: 'turn_partial_optout_001',
      studentMessage: 'Stop calling me immediately.',
      language: 'en',
    };

    // Attempt 1: Assistant turn saves, Lead opt-out succeeds, fails before queue_cancel
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: failAfterAssistantPayload,
          bridgeClient: countingOptOutBridge,
          _testHooks: { failAtStep: 'queue_cancel' },
        }),
      /Injected partial failure before CallQueue cancellation/
    );
    assert.equal(pythonCalls, 1);

    const afterFail1Assistant = await ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_partial_optout_001',
      role: 'assistant',
    }).lean();
    assert.ok(afterFail1Assistant);
    assert.equal(afterFail1Assistant.processingStatus, 'pending_side_effects');
    assert.equal(afterFail1Assistant.queueCancelled, false);
    assert.equal(afterFail1Assistant.sessionStateUpdated, false);
    assert.equal(afterFail1Assistant.auditRecorded, false);

    // Attempt 2: Retry resumes Lead/Queue/CallSession updates & primary AuditLog, fails before secondary AuditLog
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: callSessionIdFallback(sessionId),
          payload: failAfterAssistantPayload,
          bridgeClient: {
            async processConversationTurn() {
              throw new Error('Python bridge MUST NOT be called again during partial recovery.');
            },
          },
          _testHooks: { failAtStep: 'audit_log_secondary' },
        }),
      /Injected partial failure before secondary AuditLog persistence/
    );
    assert.equal(pythonCalls, 1);

    const afterFail2Assistant = await ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_partial_optout_001',
      role: 'assistant',
    }).lean();
    assert.equal(afterFail2Assistant.processingStatus, 'pending_side_effects');
    assert.equal(afterFail2Assistant.auditRecorded, false);

    // Attempt 3: Final recovery completes remaining audit + marks completed without re-invoking Python or duplicating audits
    const recovered = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: failAfterAssistantPayload,
      bridgeClient: {
        async processConversationTurn() {
          throw new Error('Python bridge MUST NOT be called again during partial recovery.');
        },
      },
    });
    assert.equal(recovered.idempotentReplay, false);
    assert.equal(recovered.recoveredPartialFailure, true);
    assert.equal(recovered.assistantTurn.processingStatus, 'completed');
    assert.equal(recovered.assistantTurn.leadOptOutApplied, true);
    assert.equal(recovered.assistantTurn.queueCancelled, true);
    assert.equal(recovered.assistantTurn.sessionStateUpdated, true);
    assert.equal(recovered.assistantTurn.auditRecorded, true);
    assert.ok(recovered.assistantTurn.completedAt);
    assert.equal(recovered.callSession.status, 'completed');
    assert.equal(recovered.callSession.optOutDetected, true);
    assert.equal(pythonCalls, 1);

    // Verify zero duplicate turns or AuditLogs
    const turns = await ConversationTurn.find({ callSessionId: callSession._id })
      .sort({ turnSequence: 1 })
      .lean();
    assert.equal(turns.length, 2);
    assert.deepEqual(
      turns.map((t) => [t.role, t.turnSequence]),
      [
        ['student', 1],
        ['assistant', 2],
      ]
    );

    const turnAudits = await AuditLog.find({
      action: 'CONVERSATION_TURN_PROCESSED',
      'details.turnId': 'turn_partial_optout_001',
    }).lean();
    assert.equal(turnAudits.length, 1);

    const optOutAudits = await AuditLog.find({
      action: 'CONVERSATION_OPT_OUT_RECORDED',
      'details.turnId': 'turn_partial_optout_001',
    }).lean();
    assert.equal(optOutAudits.length, 1);

    const cancelledQ = await CallQueue.findById(pendingQueueRes.queueItem._id).lean();
    assert.equal(cancelledQ.status, 'cancelled');

    // Attempt 4: Replay after completion returns idempotentReplay: true with no Python calls
    const replay = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: failAfterAssistantPayload,
      bridgeClient: {
        async processConversationTurn() {
          throw new Error('Python bridge MUST NOT be called on replay.');
        },
      },
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.recoveredPartialFailure, false);
    assert.equal(pythonCalls, 1);
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});

function callSessionIdFallback(id) {
  return id;
}

test('Module 6 Step 5C Part 2: Human handover enforcement blocks further AI turns with HTTP 409 SESSION_HANDOVER_REQUIRED', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876504455' });
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);
    const app = createApp({ enableLoginRateLimit: false });
    const adminToken = signAuthToken({
      userId: fixture.admin._id,
      role: fixture.admin.role,
      tokenVersion: fixture.admin.tokenVersion,
    }).token;

    let pythonCalls = 0;
    const handoverBridge = {
      async processConversationTurn(_sid, payload) {
        pythonCalls += 1;
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: 'I will arrange a human counsellor callback.',
            detectedLanguage: 'en',
            conversationStage: 'handover',
            citedKnowledgeIds: [],
            optOutDetected: false,
            optOutConfidence: 'none',
            optOutReason: null,
            ambiguousRefusal: false,
            requiresHumanHandover: true,
            handoverReason: 'Student requested human counsellor escalation',
            safetyFlags: [],
            outcomeSummary: null,
            tokenUsage: {
              inputTokens: 80,
              cachedInputTokens: 0,
              outputTokens: 18,
              totalTokens: 98,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.0,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    const handoverTurn = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_handover_001',
        studentMessage: 'Please connect me with a human counsellor.',
        language: 'en',
      },
      bridgeClient: handoverBridge,
    });
    assert.equal(handoverTurn.callSession.requiresHumanHandover, true);
    assert.equal(handoverTurn.callSession.handoverReason, 'Student requested human counsellor escalation');
    assert.ok(handoverTurn.callSession.handoverFlaggedAt);
    assert.equal(pythonCalls, 1);

    // Same turnId replay remains idempotent even after handover flag is set
    const replaySameTurn = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_handover_001',
        studentMessage: 'Please connect me with a human counsellor.',
        language: 'en',
      },
      bridgeClient: handoverBridge,
    });
    assert.equal(replaySameTurn.idempotentReplay, true);
    assert.equal(pythonCalls, 1);

    // New turn via Express POST /turns MUST fail with 409 SESSION_HANDOVER_REQUIRED and handover metadata
    const blockedHttp = await request(app)
      .post(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .send({
        turnId: 'turn_handover_followup_002',
        studentMessage: 'Tell me about hostel fees.',
        language: 'en',
      });
    assert.equal(blockedHttp.status, 409);
    assert.equal(blockedHttp.body.code, 'SESSION_HANDOVER_REQUIRED');
    assert.equal(blockedHttp.body.requiresHumanHandover, true);
    assert.equal(blockedHttp.body.handoverReason, 'Student requested human counsellor escalation');
    assert.ok(blockedHttp.body.handoverFlaggedAt);
    assert.equal(pythonCalls, 1);

    const turnsInDb = await ConversationTurn.find({ callSessionId: callSession._id }).lean();
    assert.equal(turnsInDb.length, 2);
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});

test('Module 6 Step 5C Part 3: Lease heartbeat keeps slow execution owned; expired/replaced worker gets 409 STALE_TURN_LEASE', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876505566' });
    const sessionRenew = await prepareOpenSimulatedSession(fixture);
    const sessionRenewId = String(sessionRenew._id);

    // Part A: Slow Python exceeds initial 350ms lease, but 75ms heartbeat keeps ownership alive
    const slowBridge = {
      async processConversationTurn(_sid, payload) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: 'Slow Python turn completed cleanly.',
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
            tokenUsage: {
              inputTokens: 95,
              cachedInputTokens: 0,
              outputTokens: 25,
              totalTokens: 120,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 600,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    const slowPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionRenewId,
      payload: { turnId: 'turn_slow_heartbeat', studentMessage: 'Explain course duration.' },
      bridgeClient: slowBridge,
      leaseDurationMs: 350,
      leaseRenewIntervalMs: 75,
      enableLeaseHeartbeat: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 420));
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionRenewId,
          payload: { turnId: 'turn_competing_during_slow', studentMessage: 'Another question' },
          bridgeClient: slowBridge,
        }),
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'CONCURRENT_TURN_IN_PROGRESS'
    );

    const slowCompleted = await slowPromise;
    assert.equal(slowCompleted.studentTurn.turnSequence, 1);
    assert.equal(slowCompleted.assistantTurn.turnSequence, 2);
    assert.equal(slowCompleted.callSession.pendingTurnLeaseToken, undefined);
    assert.equal((await CallSession.findById(slowCompleted.callSession._id).lean()).pendingTurnLeaseToken, '');
    assert.equal(slowCompleted.callSession.pendingTurnFenceToken, 1);

    // Part B: Stalled Worker A without heartbeat loses expired lease to Worker B -> Worker A gets STALE_TURN_LEASE
    const raceLead = await Lead.create({
      studentName: 'Race Check Student',
      rawMobile: '9876505599',
      normalizedMobile: '+919876505599',
      course: 'Full Stack Web Development',
      qualification: 'B.E.',
      preferredLanguage: 'en',
      status: 'new',
      consentStatus: 'granted',
      consentSource: 'admission_enquiry_form',
      consentRecordedAt: new Date('2026-06-15T05:00:00.000Z'),
      consentEvidenceRef: 'REG-5C-RACE-001',
      doNotCall: false,
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: fixture.campaign._id,
      leadId: raceLead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const sessionRace = await prepareOpenSimulatedSession({
      admin: fixture.admin,
      campaign: fixture.campaign,
      lead: raceLead,
      agent: fixture.agent,
    });
    const sessionRaceId = String(sessionRace._id);

    let workerATakeoverDone;
    const workerATakeoverReady = new Promise((resolve) => {
      workerATakeoverDone = resolve;
    });
    let releaseWorkerA;
    const workerACanResume = new Promise((resolve) => {
      releaseWorkerA = resolve;
    });

    const quickMockBridge = {
      async processConversationTurn(_sid, payload) {
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: `Response for ${payload.turnId}`,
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
            tokenUsage: {
              inputTokens: 70,
              cachedInputTokens: 0,
              outputTokens: 20,
              totalTokens: 90,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.0,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    let partBClock = new Date('2026-06-15T06:00:00.000Z');
    const getPartBClock = () => partBClock;

    const workerAPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionRaceId,
      payload: { turnId: 'turn_stale_worker_a', studentMessage: 'Message from A' },
      bridgeClient: quickMockBridge,
      now: getPartBClock,
      leaseDurationMs: 30000,
      enableLeaseHeartbeat: false,
      _testHooks: {
        async onAfterPythonCall() {
          // Deterministically expire Worker A's 30s lease after Python returns, before Worker B steals it
          partBClock = new Date('2026-06-15T06:01:00.000Z');
          workerATakeoverDone();
          await workerACanResume;
        },
      },
    });

    await workerATakeoverReady;

    // Worker B steals the expired lease cleanly and finishes turn_worker_b
    const workerBResult = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionRaceId,
      payload: { turnId: 'turn_worker_b_winner', studentMessage: 'Message from B' },
      bridgeClient: quickMockBridge,
      now: getPartBClock,
      leaseDurationMs: 30000,
    });
    assert.equal(workerBResult.assistantTurn.content, 'Response for turn_worker_b_winner');
    assert.equal(workerBResult.callSession.lastTurnId, 'turn_worker_b_winner');
    assert.equal(workerBResult.callSession.pendingTurnFenceToken, 2);

    // Unpause Worker A; Worker A must reject with 409 STALE_TURN_LEASE without overwriting B
    releaseWorkerA();
    await assert.rejects(
      () => workerAPromise,
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
    );

    const raceSessionAfter = await CallSession.findById(sessionRace._id).lean();
    assert.equal(raceSessionAfter.lastTurnId, 'turn_worker_b_winner');
    assert.equal(raceSessionAfter.pendingTurnFenceToken, 2);
    assert.equal(raceSessionAfter.simulatedTurnCount, 1);

    const staleAssistant = await ConversationTurn.findOne({
      callSessionId: sessionRace._id,
      turnId: 'turn_stale_worker_a',
      role: 'assistant',
    }).lean();
    assert.equal(staleAssistant, null);
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});

test('Module 6 Step 5C Part 4: Concurrent identical turnId requests serialize cleanly without duplicate turns or sequence gaps', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876506677' });
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);

    const delayedBridge = {
      async processConversationTurn(_sid, payload) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: `Clean response for ${payload.turnId}`,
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
            tokenUsage: {
              inputTokens: 60,
              cachedInputTokens: 0,
              outputTokens: 15,
              totalTokens: 75,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 60,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    const samePayload = {
      turnId: 'turn_concurrent_dup_001',
      studentMessage: 'Tell me about placement.',
      language: 'en',
    };

    const [res1, res2] = await Promise.allSettled([
      processSimulatedTurn({
        actor: fixture.admin,
        callSessionId: sessionId,
        payload: samePayload,
        bridgeClient: delayedBridge,
      }),
      processSimulatedTurn({
        actor: fixture.admin,
        callSessionId: sessionId,
        payload: samePayload,
        bridgeClient: delayedBridge,
      }),
    ]);

    const fulfilled = [res1, res2].filter((r) => r.status === 'fulfilled');
    const rejected = [res1, res2].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.statusCode, 409);
    assert.equal(rejected[0].reason.code, 'CONCURRENT_TURN_IN_PROGRESS');

    const nextTurn = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_concurrent_next_002',
        studentMessage: 'And batch timings?',
        language: 'en',
      },
      bridgeClient: delayedBridge,
    });
    assert.equal(nextTurn.studentTurn.turnSequence, 3);
    assert.equal(nextTurn.assistantTurn.turnSequence, 4);

    const allTurns = await ConversationTurn.find({ callSessionId: callSession._id })
      .sort({ turnSequence: 1 })
      .lean();
    assert.deepEqual(
      allTurns.map((t) => [t.turnId, t.role, t.turnSequence]),
      [
        ['turn_concurrent_dup_001', 'student', 1],
        ['turn_concurrent_dup_001', 'assistant', 2],
        ['turn_concurrent_next_002', 'student', 3],
        ['turn_concurrent_next_002', 'assistant', 4],
      ]
    );
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});


test('Module 6 Step 5C Part 2 & 3 (Final Correction): Deterministic expired lease renewal cannot resurrect lease; stale worker cannot overwrite or release Worker B lease', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876507788' });
    const callSession = await prepareOpenSimulatedSession(fixture);
    const sessionId = String(callSession._id);

    let testClock = new Date('2026-06-15T06:00:00.000Z');
    const getClock = () => testClock;

    const deterministicBridge = {
      async processConversationTurn(_sid, payload) {
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: `Deterministic reply for ${payload.turnId}`,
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
            tokenUsage: {
              inputTokens: 75,
              cachedInputTokens: 0,
              outputTokens: 20,
              totalTokens: 95,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.0,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    let workerAToken = '';
    let workerAFence = 0;
    let resolveWorkerAReadyToPause;
    const workerAReadyPromise = new Promise((resolve) => {
      resolveWorkerAReadyToPause = resolve;
    });
    let releaseWorkerA;
    const workerACanResume = new Promise((resolve) => {
      releaseWorkerA = resolve;
    });

    const workerAPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_expired_heartbeat_worker_a',
        studentMessage: 'Worker A message',
        language: 'en',
      },
      bridgeClient: deterministicBridge,
      now: getClock,
      leaseDurationMs: 30000,
      enableLeaseHeartbeat: false,
      _testHooks: {
        async onAfterPythonCall({ leaseToken, leaseFence, renewLease }) {
          workerAToken = leaseToken;
          workerAFence = leaseFence;

          // Step 2: Advance controlled test clock past Worker A's 30s expiry BEFORE Worker B arrives
          testClock = new Date('2026-06-15T06:01:00.000Z');

          // Step 3-5: Delayed heartbeat MUST reject with STALE_TURN_LEASE and NOT resurrect expired lease
          await assert.rejects(
            () => renewLease(),
            (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
          );

          const sessionAfterDelayedHeartbeat = await CallSession.findById(callSession._id).lean();
          assert.equal(sessionAfterDelayedHeartbeat.pendingTurnLeaseToken, workerAToken);
          assert.equal(sessionAfterDelayedHeartbeat.pendingTurnFenceToken, 1);
          assert.equal(
            sessionAfterDelayedHeartbeat.pendingTurnLeaseExpiresAt.toISOString(),
            '2026-06-15T06:00:30.000Z'
          );

          // Signal test harness that Worker A has expired, heartbeat failed, and Worker B has not acquired yet
          resolveWorkerAReadyToPause();
          await workerACanResume;
        },
      },
    });

    await workerAReadyPromise;
    assert.equal(workerAFence, 1);

    // Step 6: Worker B acquires the expired lease cleanly and holds it briefly mid-turn
    let workerBToken = '';
    let resolveWorkerBHoldingLease;
    const workerBHoldingLease = new Promise((resolve) => {
      resolveWorkerBHoldingLease = resolve;
    });
    let releaseWorkerB;
    const workerBCanFinish = new Promise((resolve) => {
      releaseWorkerB = resolve;
    });

    const workerBPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionId,
      payload: {
        turnId: 'turn_replacement_worker_b',
        studentMessage: 'Worker B message',
        language: 'en',
      },
      bridgeClient: deterministicBridge,
      now: getClock,
      leaseDurationMs: 30000,
      enableLeaseHeartbeat: false,
      _testHooks: {
        async onAfterPythonCall({ leaseToken, leaseFence }) {
          workerBToken = leaseToken;
          assert.equal(leaseFence, 2);
          resolveWorkerBHoldingLease();
          await workerBCanFinish;
        },
      },
    });

    await workerBHoldingLease;

    // Resume stale Worker A WHILE Worker B holds active lease (fence 2):
    // Worker A must reject STALE_TURN_LEASE and its finally block must NOT release Worker B's active lease!
    releaseWorkerA();
    await assert.rejects(
      () => workerAPromise,
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
    );

    const sessionWhileWorkerBActive = await CallSession.findById(callSession._id).lean();
    assert.equal(sessionWhileWorkerBActive.pendingTurnId, 'turn_replacement_worker_b');
    assert.equal(sessionWhileWorkerBActive.pendingTurnLeaseToken, workerBToken);
    assert.equal(sessionWhileWorkerBActive.pendingTurnFenceToken, 2);

    // Step 7-8: Worker B completes cleanly and commits its session state & turn
    releaseWorkerB();
    const workerBResult = await workerBPromise;
    assert.equal(workerBResult.assistantTurn.content, 'Deterministic reply for turn_replacement_worker_b');
    assert.equal(workerBResult.callSession.lastTurnId, 'turn_replacement_worker_b');
    assert.equal(workerBResult.callSession.pendingTurnLeaseToken, undefined);
    assert.equal((await CallSession.findById(workerBResult.callSession._id).lean()).pendingTurnLeaseToken, '');
    assert.equal(workerBResult.callSession.pendingTurnFenceToken, 2);
    assert.equal(workerBResult.callSession.simulatedTurnCount, 1);

    const staleWorkerAAssistant = await ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_expired_heartbeat_worker_a',
      role: 'assistant',
    }).lean();
    assert.equal(staleWorkerAAssistant, null);

    const workerBAssistant = await ConversationTurn.findOne({
      callSessionId: callSession._id,
      turnId: 'turn_replacement_worker_b',
      role: 'assistant',
    }).lean();
    assert.ok(workerBAssistant);
    assert.equal(workerBAssistant.processingStatus, 'completed');
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});


test('Module 6 Step 5C (Real MongoDB Replica-Set Transactions): Atomic fencing prevents TOCTOU commits, proves rollback, WriteConflict abort, & idempotent audit retry', async () => {
  await acquireTestDbLock();

  try {
    await connectSharedReplicaSetDb();
    assert.equal(await supportsMongoTransactions(mongoose.connection), true);

    const fixture = await seedFixture({ leadMobile: '+919876508899' });
    const secondaryCampaign = await Campaign.create({
      name: 'RS Secondary Queue Campaign',
      objective: 'Verify transactional CallQueue cancellation fencing',
      language: 'en',
      startDate: fixture.campaign.startDate,
      startDateKey: fixture.campaign.startDateKey,
      endDate: fixture.campaign.endDate,
      endDateKey: fixture.campaign.endDateKey,
      callingWindow: fixture.campaign.callingWindow,
      status: 'active',
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: secondaryCampaign._id,
      leadId: fixture.lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });

    // --- Scenario A: Stale Worker A pauses before protected TX 2B -> clock expires -> Worker B takes over (fence 2) -> Worker A TX aborts 409 STALE_TURN_LEASE with ZERO committed writes ---
    const pendingQueueResA = await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(secondaryCampaign._id),
        leadId: String(fixture.lead._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_rs_queue_a',
      },
      now: new Date('2026-06-16T07:00:00.000Z'),
    });
    const sessionA = await prepareOpenSimulatedSession(fixture);
    const sessionAId = String(sessionA._id);

    let clockA = new Date('2026-06-15T06:00:00.000Z');
    const getClockA = () => clockA;

    const rsBridge = {
      async processConversationTurn(_sid, payload) {
        const isOptOut = payload.turnId.includes('optout');
        return {
          data: {
            correlationId: payload.correlationId,
            callSessionId: payload.callSessionId,
            executionMode: 'simulated',
            isSimulated: true,
            liveCallingEnabled: false,
            recordingEnabled: false,
            llmEnabled: false,
            turnId: payload.turnId,
            turnIndex: payload.turnIndex,
            assistantMessage: isOptOut ? 'Opt-out confirmed.' : `Reply for ${payload.turnId}`,
            detectedLanguage: 'en',
            conversationStage: isOptOut ? 'opted_out' : 'course_guidance',
            citedKnowledgeIds: isOptOut ? [] : [String(fixture.kbFee._id)],
            optOutDetected: isOptOut,
            optOutConfidence: isOptOut ? 'explicit' : 'none',
            optOutReason: isOptOut ? 'Stop calling me' : null,
            ambiguousRefusal: false,
            requiresHumanHandover: false,
            handoverReason: null,
            safetyFlags: [],
            outcomeSummary: null,
            tokenUsage: {
              inputTokens: 70,
              cachedInputTokens: 0,
              outputTokens: 20,
              totalTokens: 90,
              usageAvailable: true,
            },
            providerMeta: {
              provider: 'mock',
              model: 'mock-wegrow-step5a-v1',
              usedFallback: false,
              latencyMs: 1.0,
              estimatedCostUsd: null,
              estimatedCostInr: null,
            },
          },
        };
      },
    };

    let workerAPausedResolve;
    const workerAPausedPromise = new Promise((r) => {
      workerAPausedResolve = r;
    });
    let releaseWorkerA;
    const workerAResumePromise = new Promise((r) => {
      releaseWorkerA = r;
    });

    const workerAPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionAId,
      payload: {
        turnId: 'turn_rs_a_optout',
        studentMessage: 'Stop calling me immediately',
        language: 'en',
      },
      bridgeClient: rsBridge,
      now: getClockA,
      leaseDurationMs: 30000,
      enableLeaseHeartbeat: false,
      requireTransactions: true,
      _testHooks: {
        async onBeforeProtectedTransaction({ leaseFence }) {
          assert.equal(leaseFence, 1);
          workerAPausedResolve();
          await workerAResumePromise;
        },
      },
    });

    await workerAPausedPromise;

    // Advance controlled clock past Worker A's 30s expiry & start Worker B with fence 2 holding lease briefly
    clockA = new Date('2026-06-15T06:01:00.000Z');
    let workerBToken = '';
    let workerBHoldingResolve;
    const workerBHoldingPromise = new Promise((r) => {
      workerBHoldingResolve = r;
    });
    let releaseWorkerB;
    const workerBResumePromise = new Promise((r) => {
      releaseWorkerB = r;
    });

    const workerBPromise = processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: sessionAId,
      payload: {
        turnId: 'turn_rs_b_valid',
        studentMessage: 'What is the course fee?',
        language: 'en',
      },
      bridgeClient: rsBridge,
      now: getClockA,
      leaseDurationMs: 30000,
      enableLeaseHeartbeat: false,
      requireTransactions: true,
      _testHooks: {
        async onBeforeProtectedTransaction({ leaseToken, leaseFence }) {
          workerBToken = leaseToken;
          assert.equal(leaseFence, 2);
          workerBHoldingResolve();
          await workerBResumePromise;
        },
      },
    });

    await workerBHoldingPromise;

    // Resume stale Worker A -> conditional fencing write inside TX 2B matches 0 docs -> aborts 409 STALE_TURN_LEASE
    releaseWorkerA();
    await assert.rejects(
      () => workerAPromise,
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
    );

    const leadAfterStaleA = await Lead.findById(fixture.lead._id).lean();
    assert.equal(leadAfterStaleA.doNotCall, false);
    assert.equal(leadAfterStaleA.consentStatus, 'granted');

    const queueAfterStaleA = await CallQueue.findById(pendingQueueResA.queueItem._id).lean();
    assert.equal(queueAfterStaleA.status, 'pending');

    const staleTurnAAssistant = await ConversationTurn.findOne({
      callSessionId: sessionA._id,
      turnId: 'turn_rs_a_optout',
      role: 'assistant',
    }).lean();
    assert.equal(staleTurnAAssistant.processingStatus, 'pending_side_effects');
    assert.equal(staleTurnAAssistant.leadOptOutApplied, false);
    assert.equal(staleTurnAAssistant.queueCancelled, false);
    assert.equal(staleTurnAAssistant.sessionStateUpdated, false);
    assert.equal(staleTurnAAssistant.auditRecorded, false);
    assert.equal(staleTurnAAssistant.completedAt, null);

    const auditCountA = await AuditLog.countDocuments({
      'details.turnId': 'turn_rs_a_optout',
    });
    assert.equal(auditCountA, 0);

    // Worker B's lease token, fence 2, and expiry remain completely untouched
    const sessionWhileBActive = await CallSession.findById(sessionA._id).lean();
    assert.equal(sessionWhileBActive.pendingTurnId, 'turn_rs_b_valid');
    assert.equal(sessionWhileBActive.pendingTurnLeaseToken, workerBToken);
    assert.equal(sessionWhileBActive.pendingTurnFenceToken, 2);
    assert.equal(
      sessionWhileBActive.pendingTurnLeaseExpiresAt.toISOString(),
      '2026-06-15T06:01:30.000Z'
    );

    // Worker B completes successfully inside TX 2B
    releaseWorkerB();
    const resB = await workerBPromise;
    assert.equal(resB.callSession.lastTurnId, 'turn_rs_b_valid');
    assert.equal(resB.callSession.pendingTurnLeaseToken, undefined);
    assert.equal((await CallSession.findById(resB.callSession._id).lean()).pendingTurnLeaseToken, '');
    assert.equal(resB.callSession.pendingTurnFenceToken, 2);
    assert.equal(resB.callSession.status, 'prepared');
    assert.equal(resB.assistantTurn.processingStatus, 'completed');

    // --- Scenario B: Lease expiration without takeover yet -> zero-match TX abort ---
    const leadB = await Lead.create({
      studentName: 'RS Expire No Takeover Student',
      rawMobile: '9876508801',
      normalizedMobile: '+919876508801',
      course: 'Full Stack Web Development',
      qualification: 'B.Sc.',
      preferredLanguage: 'en',
      status: 'new',
      consentStatus: 'granted',
      consentSource: 'admission_enquiry_form',
      consentRecordedAt: new Date('2026-06-15T05:00:00.000Z'),
      consentEvidenceRef: 'REG-5C-RS-EXP',
      doNotCall: false,
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: fixture.campaign._id,
      leadId: leadB._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const sessionExp = await prepareOpenSimulatedSession({
      admin: fixture.admin,
      campaign: fixture.campaign,
      lead: leadB,
      agent: fixture.agent,
    });

    let clockExp = new Date('2026-06-15T06:00:00.000Z');
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: String(sessionExp._id),
          payload: {
            turnId: 'turn_rs_expire_optout',
            studentMessage: 'Stop calling',
            language: 'en',
          },
          bridgeClient: rsBridge,
          now: () => clockExp,
          leaseDurationMs: 30000,
          enableLeaseHeartbeat: false,
          requireTransactions: true,
          _testHooks: {
            async onBeforeProtectedTransaction() {
              clockExp = new Date('2026-06-15T06:01:00.000Z');
            },
          },
        }),
      (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
    );
    const leadBAfterExp = await Lead.findById(leadB._id).lean();
    assert.equal(leadBAfterExp.doNotCall, false);
    assert.equal(await AuditLog.countDocuments({ 'details.turnId': 'turn_rs_expire_optout' }), 0);

    // --- Scenario C: TX 2B Rollback on failure + Idempotent Audit Retry Within Transaction (no Python re-call) ---
    await CampaignLead.create({
      campaignId: secondaryCampaign._id,
      leadId: leadB._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const queueB = await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(secondaryCampaign._id),
        leadId: String(leadB._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_rs_queue_b',
      },
      now: new Date('2026-06-16T07:00:00.000Z'),
    });

    let rsOptOutPythonCalls = 0;
    const countingRsBridge = {
      async processConversationTurn(sid, payload) {
        rsOptOutPythonCalls += 1;
        return rsBridge.processConversationTurn(sid, payload);
      },
    };

    const optOutTxPayload = {
      turnId: 'turn_rs_tx_rollback_recover_optout',
      studentMessage: 'Stop calling me.',
      language: 'en',
    };

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: String(sessionExp._id),
          payload: optOutTxPayload,
          bridgeClient: countingRsBridge,
          requireTransactions: true,
          _testHooks: { failAtStep: 'audit_log_secondary' },
        }),
      /Injected partial failure before secondary AuditLog persistence/
    );
    assert.equal(rsOptOutPythonCalls, 1);

    // All TX 2B mutations (Lead opt-out, CallQueue cancel, CallSession update, primary AuditLog) rolled back atomically
    assert.equal((await Lead.findById(leadB._id).lean()).doNotCall, false);
    assert.equal((await CallQueue.findById(queueB.queueItem._id).lean()).status, 'pending');
    assert.equal((await CallSession.findById(sessionExp._id).lean()).optOutDetected, false);
    assert.equal(
      await AuditLog.countDocuments({ 'details.turnId': 'turn_rs_tx_rollback_recover_optout' }),
      0
    );

    // Pre-insert primary AuditLog to also test duplicate-audit retry inside TX 2B without tx 11000 abort
    await AuditLog.create({
      actorId: fixture.admin._id,
      actorEmail: fixture.admin.email,
      actorRole: fixture.admin.role,
      action: 'CONVERSATION_TURN_PROCESSED',
      resourceType: 'call_session',
      resourceId: String(sessionExp._id),
      status: 'success',
      details: { turnId: 'turn_rs_tx_rollback_recover_optout' },
      auditIdempotencyKey: `conv_turn:${sessionExp._id}:turn_rs_tx_rollback_recover_optout:CONVERSATION_TURN_PROCESSED`,
    });

    const recoveredRs = await processSimulatedTurn({
      actor: fixture.admin,
      callSessionId: String(sessionExp._id),
      payload: optOutTxPayload,
      bridgeClient: {
        async processConversationTurn() {
          throw new Error('Python MUST NOT be re-invoked during transaction retry recovery.');
        },
      },
      requireTransactions: true,
    });
    assert.equal(recoveredRs.idempotentReplay, false);
    assert.equal(recoveredRs.recoveredPartialFailure, true);
    assert.equal(recoveredRs.callSession.status, 'completed');
    assert.equal(recoveredRs.callSession.optOutDetected, true);
    assert.equal(recoveredRs.assistantTurn.processingStatus, 'completed');
    assert.equal((await Lead.findById(leadB._id).lean()).doNotCall, true);
    assert.equal((await CallQueue.findById(queueB.queueItem._id).lean()).status, 'cancelled');
    assert.equal(
      await AuditLog.countDocuments({
        action: 'CONVERSATION_TURN_PROCESSED',
        'details.turnId': 'turn_rs_tx_rollback_recover_optout',
      }),
      1
    );
    assert.equal(
      await AuditLog.countDocuments({
        action: 'CONVERSATION_OPT_OUT_RECORDED',
        'details.turnId': 'turn_rs_tx_rollback_recover_optout',
      }),
      1
    );
    assert.equal(rsOptOutPythonCalls, 1);

    // --- Scenario D: Real WiredTiger WriteConflict during concurrent CallSession takeover in TX ---
    const leadD = await Lead.create({
      studentName: 'RS WriteConflict Student',
      rawMobile: '9876508802',
      normalizedMobile: '+919876508802',
      course: 'Full Stack Web Development',
      qualification: 'B.E.',
      preferredLanguage: 'en',
      status: 'new',
      consentStatus: 'granted',
      consentSource: 'admission_enquiry_form',
      consentRecordedAt: new Date('2026-06-15T05:00:00.000Z'),
      consentEvidenceRef: 'REG-5C-RS-WC',
      doNotCall: false,
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: fixture.campaign._id,
      leadId: leadD._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const sessionWC = await prepareOpenSimulatedSession({
      admin: fixture.admin,
      campaign: fixture.campaign,
      lead: leadD,
      agent: fixture.agent,
    });

    let externalTakeoverSession = null;
    try {
      await assert.rejects(
        () =>
          processSimulatedTurn({
            actor: fixture.admin,
            callSessionId: String(sessionWC._id),
            payload: {
              turnId: 'turn_rs_write_conflict_optout',
              studentMessage: 'Stop calling.',
              language: 'en',
            },
            bridgeClient: rsBridge,
            leaseDurationMs: 30000,
            enableLeaseHeartbeat: false,
            requireTransactions: true,
            _testHooks: {
              async onBeforeProtectedTransaction() {
                // Concurrent TX modifies CallSession lock unconditionally to force a real WiredTiger WriteConflict
                externalTakeoverSession = await mongoose.connection.startSession();
                externalTakeoverSession.startTransaction({
                  readConcern: { level: 'snapshot' },
                  writeConcern: { w: 'majority' },
                });
                await CallSession.findOneAndUpdate(
                  { _id: sessionWC._id },
                  {
                    $set: {
                      pendingTurnId: 'turn_external_concurrent',
                      pendingTurnLeaseToken: 'lease_external_concurrent',
                    },
                    $inc: { pendingTurnFenceToken: 1 },
                  },
                  { session: externalTakeoverSession }
                );
              },
            },
          }),
        (err) => err instanceof CallingError && err.statusCode === 409 && err.code === 'STALE_TURN_LEASE'
      );

      if (externalTakeoverSession && externalTakeoverSession.inTransaction()) {
        await externalTakeoverSession.commitTransaction();
      }
    } finally {
      if (externalTakeoverSession) {
        if (externalTakeoverSession.inTransaction()) {
          await externalTakeoverSession.abortTransaction();
        }
        await externalTakeoverSession.endSession();
      }
    }
    assert.equal((await Lead.findById(leadD._id).lean()).doNotCall, false);
    assert.equal((await CallSession.findById(sessionWC._id).lean()).pendingTurnLeaseToken, 'lease_external_concurrent');
    assert.equal((await CallSession.findById(sessionWC._id).lean()).pendingTurnFenceToken, 2);
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});


test('Module 6 Step 5C Mandatory Fail-Closed Tests A & B: Standalone MongoDB rejects with 503 TRANSACTIONS_UNSUPPORTED, skips Python/writes, and ignores requireTransactions:false', async () => {
  await acquireTestDbLock();
  let standaloneHandle = null;
  try {
    await disconnectDB();
    standaloneHandle = await startIsolatedMongod({ replicaSet: false });
    await resetDb(standaloneHandle.directUri);

    // Confirm isolated test instance is genuinely standalone for this fail-closed proof
    const probe = await probeMongoTransactionSupport(mongoose.connection);
    assert.equal(probe.supported, false);
    assert.equal(probe.topology, 'standalone');

    const fixture = await seedFixture({ leadMobile: '+919876509901' });
    const secondaryCampaign = await Campaign.create({
      name: 'Standalone Fail-Closed Queue Campaign',
      objective: 'Verify no queue cancellation or lead opt-out runs on standalone',
      language: 'en',
      startDate: fixture.campaign.startDate,
      startDateKey: fixture.campaign.startDateKey,
      endDate: fixture.campaign.endDate,
      endDateKey: fixture.campaign.endDateKey,
      callingWindow: fixture.campaign.callingWindow,
      status: 'active',
      createdBy: fixture.admin._id,
    });
    await CampaignLead.create({
      campaignId: secondaryCampaign._id,
      leadId: fixture.lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fixture.admin._id,
    });
    const pendingQ = await enqueueCompliantCall({
      actor: fixture.admin,
      payload: {
        campaignId: String(secondaryCampaign._id),
        leadId: String(fixture.lead._id),
        agentId: String(fixture.agent._id),
        idempotencyKey: 'idem_standalone_failclosed_q',
      },
      now: new Date('2026-06-16T07:00:00.000Z'),
    });

    const callSession = await prepareStandalonePreparedSession(fixture);
    const sessionId = String(callSession._id);
    const app = createApp({ enableLoginRateLimit: false });
    const adminToken = signAuthToken({
      userId: fixture.admin._id,
      role: fixture.admin.role,
      tokenVersion: fixture.admin.tokenVersion,
    }).token;

    // 1. Direct runInMongoTransaction MUST reject and NEVER execute workFn(null) — even if requireTransaction:false is passed
    let directCallbackRan = false;
    await assert.rejects(
      () =>
        runInMongoTransaction(
          async () => {
            directCallbackRan = true;
            return 'must_not_run';
          },
          { requireTransaction: false }
        ),
      (err) => err instanceof TransactionsUnsupportedError && err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
    );
    assert.equal(directCallbackRan, false);

    // 2. Test A & Test B via processSimulatedTurn (both default & explicit requireTransactions:false bypass attempt)
    let pythonCalls = 0;
    const forbiddenBridge = {
      async processConversationTurn() {
        pythonCalls += 1;
        throw new Error('Python MUST NOT be called when transactions are unsupported.');
      },
    };

    const auditCountBefore = await AuditLog.countDocuments({
      action: { $in: ['CONVERSATION_TURN_PROCESSED', 'CONVERSATION_OPT_OUT_RECORDED', 'CALL_QUEUE_CANCELLED_OPT_OUT'] },
    });

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_standalone_blocked_a',
            studentMessage: 'Stop calling me.',
            language: 'en',
          },
          bridgeClient: forbiddenBridge,
        }),
      (err) => err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
    );

    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fixture.admin,
          callSessionId: sessionId,
          payload: {
            turnId: 'turn_standalone_bypass_attempt_b',
            studentMessage: 'Stop calling me.',
            language: 'en',
          },
          bridgeClient: forbiddenBridge,
          requireTransactions: false,
        }),
      (err) => err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
    );

    // 3. Also test HTTP POST /api/calls/:callSessionId/turns returns 503 TRANSACTIONS_UNSUPPORTED
    const httpRes = await request(app)
      .post(`/api/calls/${sessionId}/turns`)
      .set('Authorization', `Bearer ${adminToken}`)
      .set('X-Auth-Client', 'bearer')
      .send({
        turnId: 'turn_standalone_http_503',
        studentMessage: 'What is the fee?',
        language: 'en',
      });
    assert.equal(httpRes.status, 503);
    assert.equal(httpRes.body.code, 'TRANSACTIONS_UNSUPPORTED');

    // Verify ZERO Python calls, ZERO turns created, ZERO Lead/Queue/Audit mutations, ZERO occupied leases
    assert.equal(pythonCalls, 0);
    assert.equal(await ConversationTurn.countDocuments({ callSessionId: callSession._id }), 0);
    assert.equal((await Lead.findById(fixture.lead._id).lean()).doNotCall, false);
    assert.equal((await CallQueue.findById(pendingQ.queueItem._id).lean()).status, 'pending');

    const freshSession = await CallSession.findById(callSession._id).lean();
    assert.equal(freshSession.pendingTurnId, '');
    assert.equal(freshSession.pendingTurnLeaseToken, '');
    assert.equal(freshSession.pendingTurnFenceToken, 0);
    assert.equal(freshSession.status, 'prepared');
    assert.equal(freshSession.optOutDetected, false);

    const auditCountAfter = await AuditLog.countDocuments({
      action: { $in: ['CONVERSATION_TURN_PROCESSED', 'CONVERSATION_OPT_OUT_RECORDED', 'CALL_QUEUE_CANCELLED_OPT_OUT'] },
    });
    assert.equal(auditCountAfter, auditCountBefore);
  } finally {
    if (standaloneHandle) {
      await standaloneHandle.stop();
    } else {
      await disconnectDB();
    }
    releaseTestDbLock();
  }
});

test('Module 6 Step 5C Mandatory Test C: Transaction startup error fails closed with 503 TRANSACTIONS_UNSUPPORTED and no fallback', async () => {
  await acquireTestDbLock();
  try {
    await connectSharedReplicaSetDb();

    const fixture = await seedFixture({ leadMobile: '+919876509902' });
    const callSession = await prepareOpenSimulatedSession(fixture);

    // 1. Direct runInMongoTransaction fails closed if session.startTransaction throws IllegalOperation (code 20)
    let workFnCalled = false;
    let sessionEnded = false;
    const origStartSession = mongoose.connection.startSession.bind(mongoose.connection);

    mongoose.connection.startSession = async () => ({
      inTransaction() {
        return false;
      },
      startTransaction() {
        const err = new Error('Transaction numbers are only allowed on a replica set member or mongos');
        err.code = 20;
        err.codeName = 'IllegalOperation';
        throw err;
      },
      async abortTransaction() {},
      async endSession() {
        sessionEnded = true;
      },
    });

    try {
      await assert.rejects(
        () =>
          runInMongoTransaction(async () => {
            workFnCalled = true;
            return 'must_not_run';
          }),
        (err) => err instanceof TransactionsUnsupportedError && err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
      );
      assert.equal(workFnCalled, false);
      assert.equal(sessionEnded, true);

      // 2. Also verify processSimulatedTurn fails closed & releases its lease cleanly if startTransaction throws code 20
      let pythonCalls = 0;

      await assert.rejects(
        () =>
          processSimulatedTurn({
            actor: fixture.admin,
            callSessionId: String(callSession._id),
            payload: {
              turnId: 'turn_tx_startup_err_c',
              studentMessage: 'Fee details please.',
              language: 'en',
            },
            bridgeClient: {
              async processConversationTurn() {
                pythonCalls += 1;
                throw new Error('Python MUST NOT be called when TX1 fails to start.');
              },
            },
          }),
        (err) => err instanceof TransactionsUnsupportedError && err.statusCode === 503 && err.code === 'TRANSACTIONS_UNSUPPORTED'
      );

      assert.equal(pythonCalls, 0);
      assert.equal(await ConversationTurn.countDocuments({ callSessionId: callSession._id }), 0);
      const sessionAfterErr = await CallSession.findById(callSession._id).lean();
      assert.equal(sessionAfterErr.pendingTurnId, '');
      assert.equal(sessionAfterErr.pendingTurnLeaseToken, '');
    } finally {
      mongoose.connection.startSession = origStartSession;
    }
  } finally {
    await disconnectDB();
    releaseTestDbLock();
  }
});

test('Module 6 Step 5C Mandatory Test E: Health/readiness endpoint accurately distinguishes standalone (Step 5C unavailable) vs replica set (ready) without leaking secrets', async () => {
  await acquireTestDbLock();
  let standaloneHandle = null;
  try {
    const app = createApp({ enableLoginRateLimit: false });

    // 1. Standalone MongoDB readiness diagnostics (topology-isolated)
    await disconnectDB();
    standaloneHandle = await startIsolatedMongod({ replicaSet: false });
    const standalonePort = new URL(standaloneHandle.directUri).port;
    const standaloneProbe = await probeMongoTransactionSupport(mongoose.connection);
    assert.equal(standaloneProbe.supported, false);
    assert.equal(standaloneProbe.topology, 'standalone');

    const healthStandalone = await request(app).get('/api/health');
    assert.equal(healthStandalone.status, 200);
    assert.equal(healthStandalone.body.status, 'ok');
    assert.equal(healthStandalone.body.capabilities.databaseConnected, true);
    assert.equal(healthStandalone.body.capabilities.transactionsSupported, false);
    assert.equal(healthStandalone.body.capabilities.step5cProtectedProcessingReady, false);
    assert.equal(healthStandalone.body.capabilities.mongodbTopology, 'standalone');
    assert.equal(healthStandalone.body.readiness.overall, 'ready');
    assert.equal(healthStandalone.body.readiness.step5cProtectedProcessing, 'unavailable');
    assert.equal(healthStandalone.body.readiness.step5cReasonCode, 'TRANSACTIONS_UNSUPPORTED');

    const step5cHealthStandalone = await request(app).get('/api/health?scope=step5c');
    assert.equal(step5cHealthStandalone.status, 503);
    assert.equal(step5cHealthStandalone.body.status, 'unavailable');
    assert.equal(step5cHealthStandalone.body.capabilities.step5cProtectedProcessingReady, false);
    assert.equal(step5cHealthStandalone.body.readiness.step5cReasonCode, 'TRANSACTIONS_UNSUPPORTED');

    const rawStandaloneBody = JSON.stringify(healthStandalone.body);
    assert.ok(!rawStandaloneBody.includes('mongodb://'));
    assert.ok(!rawStandaloneBody.includes(standalonePort));
    assert.ok(!rawStandaloneBody.includes('wegrow_voice_ai'));

    await standaloneHandle.stop();
    standaloneHandle = null;

    // 2. Replica-set MongoDB readiness diagnostics
    await connectSharedReplicaSetDb();
    const rsProbe = await probeMongoTransactionSupport(mongoose.connection);
    assert.equal(rsProbe.supported, true);
    assert.equal(rsProbe.topology, 'replica_set');

    const healthRs = await request(app).get('/api/health');
    assert.equal(healthRs.status, 200);
    assert.equal(healthRs.body.capabilities.transactionsSupported, true);
    assert.equal(healthRs.body.capabilities.step5cProtectedProcessingReady, true);
    assert.equal(healthRs.body.capabilities.mongodbTopology, 'replica_set');
    assert.equal(healthRs.body.readiness.step5cProtectedProcessing, 'ready');
    assert.equal(healthRs.body.readiness.step5cReasonCode, undefined);

    const step5cHealthRs = await request(app).get('/api/health?scope=step5c');
    assert.equal(step5cHealthRs.status, 200);
    assert.equal(step5cHealthRs.body.status, 'ok');
    assert.equal(step5cHealthRs.body.capabilities.step5cProtectedProcessingReady, true);

    const rawRsBody = JSON.stringify(step5cHealthRs.body);
    assert.ok(!rawRsBody.includes('mongodb://'));
    assert.ok(!rawRsBody.includes('rsStep5cTest'));
  } finally {
    if (standaloneHandle) {
      await standaloneHandle.stop();
    }
    await disconnectDB();
    releaseTestDbLock();
  }
});
