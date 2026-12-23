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
const {
  ROLES,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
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
  scheduleQueueRetry,
  recoverStaleQueueOperations,
  flushPendingProviderTerminations,
  recoverPendingCampaignTerminations,
} = require('../src/services/callingComplianceService');
const { transitionCampaignLifecycle } = require('../src/services/campaignService');
const { processSimulatedTurn } = require('../src/services/conversationTurnService');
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
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');

const TEST_BRIDGE_SECRET = 'stage2bc_internal_hmac_secret_min_32_characters_01';

function shiftCalendarDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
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

async function loginBearer(app, email, password = 'WeGrowStage2BCTestPass123!') {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function seedStage2BCFixture({
  suffix = '01',
  leadCount = 1,
  maxAttempts = 3,
} = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const startDate = shiftCalendarDateKey(todayIst, -2);
  const endDate = shiftCalendarDateKey(todayIst, 10);
  const fixedNow = new Date();
  const pwHash = await hashPassword('WeGrowStage2BCTestPass123!');

  const admin = await User.create({
    name: `Admin ${unique}`,
    email: `admin-2bc-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const leads = [];
  for (let i = 0; i < leadCount; i += 1) {
    const tail = String(10000 + Math.floor(Math.random() * 89999));
    const rawMobile = `98765${tail}`;
    const lead = await Lead.create({
      studentName: `Student ${i + 1} ${unique}`,
      rawMobile,
      normalizedMobile: `+91${rawMobile}`,
      course: 'Full Stack Web Development',
      qualification: 'B.Sc Computer Science',
      preferredLanguage: 'ta-en',
      source: 'manual',
      status: 'new',
      doNotCall: false,
      consentStatus: 'granted',
      consentSource: 'web_enquiry_form',
      consentEvidenceRef: `FORM-2BC-${unique}-${i}`,
      consentRecordedAt: fixedNow,
      createdBy: admin._id,
    });
    leads.push(lead);
  }

  const series = await KnowledgeSeries.create({
    slug: `fswd-2bc-${unique}`,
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
    approvedAt: fixedNow,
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
    name: `Agent 2BC ${unique}`,
    slug: `agent-2bc-${unique}`,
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
    activatedAt: fixedNow,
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
    operationId: `op_2bc_ver_${unique}`,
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
    committedAt: fixedNow,
    createdBy: admin._id,
  });

  const campaign = await Campaign.create({
    name: `Campaign 2BC ${unique}`,
    description: 'Stage 2B-C Propagation Test Campaign',
    objective: 'Admissions outreach',
    language: 'ta-en',
    status: 'active',
    startDate,
    endDate,
    callingWindow: {
      startTime: '00:00',
      endTime: '23:59',
      timezone: DEFAULT_TIMEZONE,
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
    },
    callingPolicy: {
      maxAttemptsPerCampaignLead: maxAttempts,
      minAttemptCooldownMinutes: 5,
    },
    createdBy: admin._id,
  });

  for (const lead of leads) {
    await CampaignLead.create({
      campaignId: campaign._id,
      leadId: lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: admin._id,
    });
  }

  return {
    unique,
    now: fixedNow,
    startDate,
    endDate,
    admin,
    lead: leads[0],
    leads,
    agent,
    agentVersion,
    snapshotHash,
    kb,
    series,
    campaign,
  };
}

test('Module 7 Stage 2B-C: Campaign pause/cancel cross-call propagation, termination safety & races', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2BCTest' });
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
      else process.env[k];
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
    AuditLog.syncIndexes(),
    OperationIdempotency.syncIndexes(),
    InternalAuthNonce.syncIndexes(),
    ProviderWebhookEvent.syncIndexes(),
    CallQueue.syncIndexes(),
    CallSession.syncIndexes(),
    CallAttempt.syncIndexes(),
  ]);

  async function clearAll() {
    await Promise.all([
      ProviderWebhookEvent.deleteMany({}),
      InternalAuthNonce.deleteMany({}),
      OperationIdempotency.deleteMany({}),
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
      User.deleteMany({}),
    ]);
  }

  await t.test('1. Safety locks, Pause with pending/leased/prepared-dry-run items, Resume & duplicate pause', async () => {
    await clearAll();
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    const fx = await seedStage2BCFixture({ suffix: 'pause_basic', leadCount: 3 });
    const adminToken = await loginBearer(app, fx.admin.email);

    const qPend = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[0]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_pend_${fx.unique}`,
        },
      })
    ).queueItem;

    const qLease = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[1]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_lease_${fx.unique}`,
        },
      })
    ).queueItem;

    const qDry = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[2]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_dry_${fx.unique}`,
          cooldownMinutes: 5,
        },
      })
    ).queueItem;

    // Lease qDry first -> prepare dry-run session (no external Python call)
    await CallQueue.updateMany(
      { _id: { $in: [qPend._id, qLease._id] } },
      { $set: { nextAttemptAt: new Date(fx.now.getTime() + 60000) } }
    );
    const dryLease = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-dry' },
    });
    assert.equal(dryLease.acquired, true);
    assert.equal(String(dryLease.queueItem._id), String(qDry._id));
    const dryPrep = await prepareCallDispatch({
      actor: fx.admin,
      now: fx.now,
      payload: {
        callQueueId: String(qDry._id),
        leaseToken: dryLease.leaseToken,
        operationId: dryLease.operationId,
        fenceToken: dryLease.fenceToken,
        dispatchIdempotencyKey: `disp_dry_${fx.unique}`,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(dryPrep.queueItem.status, 'prepared');

    // Lease qLease (leaves qPend as pending)
    await CallQueue.updateOne({ _id: qLease._id }, { $set: { nextAttemptAt: fx.now } });
    const leasedWorker = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-leased' },
    });
    assert.equal(leasedWorker.acquired, true);
    assert.equal(String(leasedWorker.queueItem._id), String(qLease._id));

    // Restore qPend nextAttemptAt due now and pause via HTTP REST API
    await CallQueue.updateOne({ _id: qPend._id }, { $set: { nextAttemptAt: fx.now } });
    const pauseRes = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/pause`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.body.campaign.status, 'paused');

    const [afterPend, afterLease, afterDry, afterDrySess, afterDryAtt] = await Promise.all([
      CallQueue.findById(qPend._id).lean(),
      CallQueue.findById(qLease._id).lean(),
      CallQueue.findById(qDry._id).lean(),
      CallSession.findById(dryPrep.callSession._id).lean(),
      CallAttempt.findById(dryPrep.callAttempt._id).lean(),
    ]);

    assert.equal(afterPend.status, 'pending');
    assert.equal(afterLease.status, 'pending');
    assert.equal(afterLease.leaseToken, null);
    assert.equal(afterLease.fenceToken, leasedWorker.fenceToken + 1);
    assert.equal(afterDry.status, 'retry_scheduled');
    assert.equal(afterDry.attemptCount, 1);
    assert.equal(afterDry.logicalAttemptCycle, 2);
    assert.equal(afterDry.pendingExecutionIdempotencyKey, null);
    assert.equal(afterDrySess.status, 'interrupted');
    assert.equal(afterDryAtt.status, 'interrupted');

    // Stale leased worker cannot dispatch after pause
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fx.admin,
          now: fx.now,
          payload: {
            callQueueId: String(qLease._id),
            leaseToken: leasedWorker.leaseToken,
            operationId: leasedWorker.operationId,
            fenceToken: leasedWorker.fenceToken,
            dispatchIdempotencyKey: `disp_stale_leased_${fx.unique}`,
            mode: 'compliance_dry_run',
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE
    );

    // Paused campaign cannot lease pending items even when nextAttemptAt <= now
    const pausedLeaseTry = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-paused-try' },
    });
    assert.equal(pausedLeaseTry.acquired, false);

    // Duplicate pause is rejected cleanly with 409 Conflict
    const dupPauseRes = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/pause`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(dupPauseRes.status, 409);

    // Resume campaign -> previously pending item leases cleanly
    const resumeRes = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.body.campaign.status, 'active');

    const postResumeLease = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-after-resume' },
    });
    assert.equal(postResumeLease.acquired, true);
  });

  await t.test('2. Pause during Gate #2 and during live Python HTTP dispatch terminates safely without reviving', async () => {
    await clearAll();
    const fx = await seedStage2BCFixture({ suffix: 'pause_dispatch', leadCount: 2 });
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // Case A: Pause after lease but before Gate #2 check runs
    const qGate2 = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[0]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_g2_${fx.unique}`,
        },
      })
    ).queueItem;

    const leaseG2 = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-g2' },
    });
    assert.equal(leaseG2.acquired, true);

    await transitionCampaignLifecycle({
      campaignId: String(fx.campaign._id),
      allowedFromStatuses: ['active'],
      targetStatus: 'paused',
      auditAction: 'CAMPAIGN_PAUSED',
      actor: fx.admin,
      now: fx.now,
      bridgeService: liveBridge,
    });

    // Leased item was reverted & fenced -> stale worker hits STALE_OR_EXPIRED_LEASE before Gate #2!
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fx.admin,
          now: fx.now,
          payload: {
            callQueueId: String(qGate2._id),
            leaseToken: leaseG2.leaseToken,
            operationId: leaseG2.operationId,
            fenceToken: leaseG2.fenceToken,
            dispatchIdempotencyKey: `disp_g2_${fx.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: {
            async executeSimulatedCall() {
              throw new Error('Python must never be invoked when campaign paused before Gate #2');
            },
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE
    );

    // Resume campaign for Case B
    await transitionCampaignLifecycle({
      campaignId: String(fx.campaign._id),
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: fx.admin,
      now: fx.now,
    });

    // Case B: Pause while live Python HTTP /execute is in progress
    const qHttp = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[1]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_http_${fx.unique}`,
          cooldownMinutes: 5,
        },
      })
    ).queueItem;

    // Make only qHttp due now
    await CallQueue.updateOne({ _id: qGate2._id }, { $set: { nextAttemptAt: new Date(fx.now.getTime() + 600000) } });
    const leaseHttp = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-http' },
    });
    assert.equal(String(leaseHttp.queueItem._id), String(qHttp._id));

    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fx.admin,
          now: fx.now,
          payload: {
            callQueueId: String(qHttp._id),
            leaseToken: leaseHttp.leaseToken,
            operationId: leaseHttp.operationId,
            fenceToken: leaseHttp.fenceToken,
            dispatchIdempotencyKey: `disp_http_${fx.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: liveBridge,
          _testHooks: {
            async beforePostHttpFinalize() {
              await transitionCampaignLifecycle({
                campaignId: String(fx.campaign._id),
                allowedFromStatuses: ['active'],
                targetStatus: 'paused',
                auditAction: 'CAMPAIGN_PAUSED',
                actor: fx.admin,
                now: fx.now,
                bridgeService: liveBridge,
              });
            },
          },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE
    );

    const httpSess = await CallSession.findOne({ callQueueId: qHttp._id }).lean();
    const httpAtt = await CallAttempt.findOne({ callSessionId: httpSess._id }).lean();
    const httpQ = await CallQueue.findById(qHttp._id).lean();
    assert.ok(httpSess.providerCallId);
    assert.equal(httpSess.status, 'interrupted');
    assert.equal(httpSess.telephonyState, 'cancelled');
    assert.equal(httpSess.pendingProviderTermination, false);
    assert.equal(httpSess.providerTerminationStatus, 'completed');
    assert.equal(httpAtt.status, 'interrupted');
    assert.equal(httpQ.status, 'retry_scheduled');
    assert.equal(httpQ.attemptCount, 1);
    assert.equal(httpQ.logicalAttemptCycle, 2);
    assert.equal(httpQ.pendingExecutionIdempotencyKey, null);

    // Confirm Python simulator itself reflects cancelled state
    const pyStatus = await liveBridge.fetchCallStatusBySession(String(httpSess._id));
    assert.equal(pyStatus.data.lifecycleState, 'cancelled');
  });

  await t.test('3. Pause with active simulated call terminates Python session, blocks Module 6 turns & sets retry_scheduled', async () => {
    await clearAll();
    const fx = await seedStage2BCFixture({ suffix: 'pause_active' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    await enqueueCompliantCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        leadId: String(fx.lead._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `enq_act_${fx.unique}`,
        cooldownMinutes: 5,
      },
    });

    const disp = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        workerId: 'w-act',
        dispatchIdempotencyKey: `disp_act_${fx.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    assert.equal(disp.acquired, true);
    const sessId = disp.callSession._id;

    // Move session into active 'answered' telephony state via authenticated webhook
    await processInternalCallEvent({
      now: fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_ans_${fx.unique}`,
        providerCallId: disp.callSession.providerCallId,
        callSessionId: String(sessId),
        eventType: 'call.answered.simulated',
        telephonyState: 'answered',
        sequenceNumber: 2,
        eventTimestamp: fx.now.toISOString(),
      },
    });

    // Pause campaign via HTTP REST API
    const pauseRes = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/pause`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.body.campaign.status, 'paused');
    assert.equal(pauseRes.body.propagation.providerTerminationsCompleted, 1);

    const closedSess = await CallSession.findById(sessId).lean();
    const closedQ = await CallQueue.findById(disp.queueItem._id).lean();
    assert.equal(closedSess.status, 'interrupted');
    assert.equal(closedSess.telephonyState, 'cancelled');
    assert.equal(closedSess.providerTerminationStatus, 'completed');
    assert.equal(closedQ.status, 'retry_scheduled');
    assert.equal(closedQ.attemptCount, 1);
    assert.equal(closedQ.logicalAttemptCycle, 2);

    // Python engine call status is cancelled
    const pyStatus = await liveBridge.fetchCallStatusBySession(String(sessId));
    assert.equal(pyStatus.data.lifecycleState, 'cancelled');

    // Module 6 rejects turns on interrupted/paused session
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fx.admin,
          callSessionId: String(sessId),
          payload: {
            turnId: `turn_after_pause_${fx.unique}`,
            studentMessage: 'Hello?',
            language: 'en',
          },
          bridgeService: liveBridge,
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.SESSION_NOT_ELIGIBLE
    );
  });

  await t.test('4. Critical Safety A & B: pending/failed termination blocks retry/resume/recovery, preserves cycle, and allows retry after recovery', async () => {
    await clearAll();
    const fx = await seedStage2BCFixture({ suffix: 'crit_ab', leadCount: 2, maxAttempts: 3 });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    await enqueueCompliantCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        leadId: String(fx.leads[0]._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `enq_ab_${fx.unique}`,
        cooldownMinutes: 5,
      },
    });

    const disp1 = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        workerId: 'w-ab-1',
        dispatchIdempotencyKey: `disp_ab_1_${fx.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    const origExecKey = disp1.queueItem.pendingExecutionIdempotencyKey;
    assert.ok(origExecKey);

    // Pause with simulated provider termination timeout (FAILS termination!)
    const failingTermBridge = {
      async terminateSimulatedCall() {
        const err = new Error('Simulated termination timeout');
        err.statusCode = 504;
        err.code = CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT;
        throw err;
      },
    };
    const pauseFailRes = await transitionCampaignLifecycle({
      campaignId: String(fx.campaign._id),
      allowedFromStatuses: ['active'],
      targetStatus: 'paused',
      auditAction: 'CAMPAIGN_PAUSED',
      actor: fx.admin,
      now: fx.now,
      bridgeService: failingTermBridge,
    });
    assert.equal(pauseFailRes.propagation.providerTerminationsFailed, 1);

    // Critical Safety B: execution identity preserved, cycle NOT incremented, status parked in 'prepared'
    const qAfterFail = await CallQueue.findById(disp1.queueItem._id).lean();
    const sAfterFail = await CallSession.findById(disp1.callSession._id).lean();
    assert.equal(sAfterFail.pendingProviderTermination, true);
    assert.equal(sAfterFail.providerTerminationStatus, 'failed');
    assert.equal(qAfterFail.status, 'prepared');
    assert.equal(qAfterFail.attemptCount, 1);
    assert.equal(qAfterFail.logicalAttemptCycle, 1);
    assert.equal(qAfterFail.pendingExecutionIdempotencyKey, origExecKey);

    // Resume campaign while termination has failed -> Campaign resumes, BUT lead/call MUST stay blocked!
    const resume1 = await transitionCampaignLifecycle({
      campaignId: String(fx.campaign._id),
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: fx.admin,
      now: fx.now,
    });
    assert.equal(resume1.unresolvedTerminationCount, 1);

    const leaseBlocked = await acquireCallQueueLease({
      actor: fx.admin,
      now: new Date(fx.now.getTime() + 10 * 60 * 1000),
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-blocked' },
    });
    assert.equal(leaseBlocked.acquired, false);

    // Enqueue in a second active campaign for the SAME lead[0] must also block due to unresolved termination!
    const camp2 = await Campaign.create({
      name: `Campaign2 ${fx.unique}`,
      objective: 'Cross-campaign check',
      language: 'ta-en',
      status: 'active',
      startDate: fx.startDate,
      endDate: fx.endDate,
      callingWindow: { startTime: '00:00', endTime: '23:59', timezone: DEFAULT_TIMEZONE, allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] },
      createdBy: fx.admin._id,
    });
    await CampaignLead.create({
      campaignId: camp2._id,
      leadId: fx.leads[0]._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: fx.admin._id,
    });
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: fx.admin,
          now: fx.now,
          payload: {
            campaignId: String(camp2._id),
            leadId: String(fx.leads[0]._id),
            agentId: String(fx.agent._id),
            idempotencyKey: `enq_cross_${fx.unique}`,
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.UNRESOLVED_PROVIDER_TERMINATION
    );

    // scheduleQueueRetry & recoverStaleQueueOperations must also block
    await assert.rejects(
      () =>
        scheduleQueueRetry({
          actor: fx.admin,
          now: fx.now,
          payload: {
            callQueueId: String(disp1.queueItem._id),
            failureCode: 'MANUAL_RETRY',
            failureReason: 'Try retry before termination confirmed',
          },
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.UNRESOLVED_PROVIDER_TERMINATION
    );
    const recoverBlocked = await recoverStaleQueueOperations({
      actor: fx.admin,
      now: new Date(fx.now.getTime() + 60 * 60 * 1000),
      payload: { campaignId: String(fx.campaign._id) },
    });
    assert.equal(recoverBlocked.recoveredCount, 0);

    // Repeated Pause -> Resume -> Pause cycle (Test 23) does not duplicate attempts or advance cycle
    const pause2 = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/pause`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(pause2.status, 200);
    assert.equal(pause2.body.propagation.providerTerminationsAttempted, 0);
    const qAfterPause2 = await CallQueue.findById(disp1.queueItem._id).lean();
    assert.equal(qAfterPause2.attemptCount, 1);
    assert.equal(qAfterPause2.logicalAttemptCycle, 1);
    assert.equal(qAfterPause2.pendingExecutionIdempotencyKey, origExecKey);

    // Also verify Test 7: resume while status === 'pending' (simulate node crash before post-commit flush) blocks retry
    await CallSession.updateOne(
      { _id: disp1.callSession._id },
      { $set: { providerTerminationStatus: 'pending', pendingProviderTermination: true } }
    );
    await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    const leaseStillPending = await acquireCallQueueLease({
      actor: fx.admin,
      now: new Date(fx.now.getTime() + 10 * 60 * 1000),
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-pending-term' },
    });
    assert.equal(leaseStillPending.acquired, false);

    // Test 9: Confirm termination via recovery -> queue enters retry_scheduled with cycle=2 -> dispatch attempt #2!
    const recoveryRes = await recoverPendingCampaignTerminations({
      campaignId: fx.campaign._id,
      bridgeService: liveBridge,
      now: fx.now,
      actor: fx.admin,
    });
    assert.equal(recoveryRes.length, 1);
    assert.equal(recoveryRes[0].status, 'completed');

    const qReadyAfterConfirm = await CallQueue.findById(disp1.queueItem._id).lean();
    assert.equal(qReadyAfterConfirm.status, 'retry_scheduled');
    assert.equal(qReadyAfterConfirm.logicalAttemptCycle, 2);
    assert.equal(qReadyAfterConfirm.pendingExecutionIdempotencyKey, null);

    // After cooldown (6m later), attempt #2 dispatches cleanly with a new cycle key!
    const laterTime = new Date(fx.now.getTime() + 6 * 60 * 1000);
    const disp2 = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: laterTime,
      payload: {
        campaignId: String(fx.campaign._id),
        workerId: 'w-ab-2',
        dispatchIdempotencyKey: `disp_ab_2_${fx.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    assert.equal(disp2.acquired, true);
    assert.equal(disp2.callAttempt.attemptNumber, 2);
    assert.notEqual(disp2.queueItem.pendingExecutionIdempotencyKey, origExecKey);
  });

  await t.test('5. Cancellation across all queue states, pending termination, handover/opt-out & terminal preservation', async () => {
    await clearAll();
    const fx = await seedStage2BCFixture({ suffix: 'cancel_all', leadCount: 6 });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // Helper to enqueue leads cleanly
    const queues = [];
    for (let i = 0; i < 6; i += 1) {
      const q = (
        await enqueueCompliantCall({
          actor: fx.admin,
          now: fx.now,
          payload: {
            campaignId: String(fx.campaign._id),
            leadId: String(fx.leads[i]._id),
            agentId: String(fx.agent._id),
            idempotencyKey: `enq_c_${i}_${fx.unique}`,
            cooldownMinutes: 5,
          },
        })
      ).queueItem;
      queues.push(q);
    }

    // [0], [2] wait until later; [1] leased; [5] already completed; [3] & [4] dispatched live
    await CallQueue.updateMany(
      { _id: { $in: [queues[0]._id, queues[2]._id] } },
      { $set: { nextAttemptAt: new Date(fx.now.getTime() + 900000) } }
    );
    await CallQueue.updateOne(
      { _id: queues[1]._id },
      { $set: { status: 'leased', workerId: 'w-c1', leaseToken: 'lease_c1', operationId: 'op_c1', leaseExpiresAt: new Date(fx.now.getTime() + 60000), fenceToken: 2 } }
    );
    await CallQueue.updateOne(
      { _id: queues[5]._id },
      { $set: { status: 'completed', terminalReason: 'Prior completed call', completedAt: fx.now } }
    );
    const disp3 = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-c3', dispatchIdempotencyKey: `disp_c3_${fx.unique}`, mode: 'simulated_fastapi' },
      bridgeService: liveBridge,
    });
    assert.equal(String(disp3.queueItem._id), String(queues[3]._id));
    // [3] handover prepared CallSession
    const handoverSess = await CallSession.findOneAndUpdate(
      { _id: disp3.callSession._id },
      {
        $set: {
          telephonyState: 'handover',
          requiresHumanHandover: true,
          conversationStage: 'handover',
          handoverReason: 'Fee discount request',
          handoverFlaggedAt: fx.now,
          followUpStatus: 'pending',
        },
      },
      { new: true }
    ).lean();
    assert.equal(handoverSess.telephonyState, 'handover');

    // [4] active simulated CallSession via dispatchNextQueuedCall
    const disp4 = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-c4', dispatchIdempotencyKey: `disp_c4_${fx.unique}`, mode: 'simulated_fastapi' },
      bridgeService: liveBridge,
    });
    assert.equal(String(disp4.queueItem._id), String(queues[4]._id));
    // [2] retry_scheduled with an already-pending termination session from earlier pause
    const pendingKeyKeep = `exec:${queues[2]._id}:cycle:1`;
    const prevPausedSess = await CallSession.create({
      callQueueId: queues[2]._id,
      campaignId: fx.campaign._id,
      campaignLeadId: queues[2].campaignLeadId,
      leadId: fx.leads[2]._id,
      agentId: fx.agent._id,
      agentVersionId: fx.agentVersion._id,
      agentVersion: 1,
      agentSnapshotHash: fx.snapshotHash,
      linkedKnowledgeVersions: queues[2].linkedKnowledgeVersions,
      consentSnapshot: queues[2].consentSnapshot,
      eligibilityDecision: queues[2].eligibilityDecision,
      dispatchIdempotencyKey: `disp_prev_pend_${fx.unique}`,
      operationId: `op_prev_pend_${fx.unique}`,
      fenceToken: 1,
      attemptNumber: 1,
      executionMode: 'simulated_fastapi',
      isSimulated: true,
      liveCallingEnabled: false,
      recordingEnabled: false,
      status: 'interrupted',
      outcome: 'interrupted',
      telephonyState: 'cancelled',
      maskedMobile: queues[2].maskedMobile,
      dialedMobileHash: queues[2].mobileHash,
      dispatchedBy: fx.admin._id,
      pendingProviderTermination: true,
      providerTerminationStatus: 'pending',
      providerTerminationReason: 'campaign_paused',
      providerTerminationRequestedAt: fx.now,
      logicalIdempotencyKey: pendingKeyKeep,
      startedAt: fx.now,
      endedAt: fx.now,
    });
    await CallQueue.updateOne(
      { _id: queues[2]._id },
      { $set: { status: 'prepared', activeSessionId: prevPausedSess._id, pendingExecutionIdempotencyKey: pendingKeyKeep, attemptCount: 1, logicalAttemptCycle: 1 } }
    );
    await CallQueue.updateOne({ _id: queues[0]._id }, { $set: { status: 'pending', nextAttemptAt: fx.now } });

    // Cancel campaign via HTTP REST API
    const cancelRes = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Admission batch closed' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.campaign.status, 'cancelled');
    assert.equal(cancelRes.body.campaign.cancellationReason, 'Admission batch closed');

    // Verify all non-terminal queues cancelled & completed queue preserved
    const qAll = await Promise.all([
      CallQueue.findById(queues[0]._id).lean(),
      CallQueue.findById(queues[1]._id).lean(),
      CallQueue.findById(queues[2]._id).lean(),
      CallQueue.findById(disp3.queueItem._id).lean(),
      CallQueue.findById(disp4.queueItem._id).lean(),
      CallQueue.findById(queues[5]._id).lean(),
    ]);
    assert.equal(qAll[0].status, 'cancelled');
    assert.equal(qAll[1].status, 'cancelled');
    assert.equal(qAll[1].leaseToken, null);
    assert.equal(qAll[2].status, 'cancelled');
    // Unresolved pending termination from earlier session preserved qAll[2] execution key!
    assert.equal(qAll[2].pendingExecutionIdempotencyKey, pendingKeyKeep);
    assert.equal(qAll[2].logicalAttemptCycle, 1);
    assert.equal(qAll[3].status, 'cancelled');
    assert.equal(qAll[4].status, 'cancelled');
    assert.equal(qAll[5].status, 'completed');
    assert.equal(qAll[5].terminalReason, 'Prior completed call');

    // Verify handover preserved on session 3, session 4 terminated in Python
    const [s3After, s4After] = await Promise.all([
      CallSession.findById(disp3.callSession._id).lean(),
      CallSession.findById(disp4.callSession._id).lean(),
    ]);
    assert.equal(s3After.status, 'cancelled');
    assert.equal(s3After.requiresHumanHandover, true);
    assert.equal(s3After.conversationStage, 'handover');
    assert.equal(s3After.telephonyState, 'handover');
    assert.equal(s3After.followUpStatus, 'pending');
    assert.equal(s3After.providerTerminationStatus, 'completed');
    assert.equal(s4After.status, 'cancelled');
    assert.equal(s4After.telephonyState, 'cancelled');
    assert.equal(s4After.providerTerminationStatus, 'completed');

    // Scenario 10: Campaign cancelled while a call is dispatching (mid-HTTP live Python)
    const fxMidCancel = await seedStage2BCFixture({ suffix: 'mid_http_cancel' });
    const qMidCancel = (
      await enqueueCompliantCall({
        actor: fxMidCancel.admin,
        now: fxMidCancel.now,
        payload: {
          campaignId: String(fxMidCancel.campaign._id),
          leadId: String(fxMidCancel.lead._id),
          agentId: String(fxMidCancel.agent._id),
          idempotencyKey: `enq_midc_${fxMidCancel.unique}`,
        },
      })
    ).queueItem;
    const leaseMidCancel = await acquireCallQueueLease({
      actor: fxMidCancel.admin,
      now: fxMidCancel.now,
      payload: { campaignId: String(fxMidCancel.campaign._id), workerId: 'w-midc' },
    });
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: fxMidCancel.admin,
          now: fxMidCancel.now,
          payload: {
            callQueueId: String(qMidCancel._id),
            leaseToken: leaseMidCancel.leaseToken,
            operationId: leaseMidCancel.operationId,
            fenceToken: leaseMidCancel.fenceToken,
            dispatchIdempotencyKey: `disp_midc_${fxMidCancel.unique}`,
            mode: 'simulated_fastapi',
            dispatchMode: 'async_webhook',
          },
          bridgeService: liveBridge,
          _testHooks: {
            async beforePostHttpFinalize() {
              await transitionCampaignLifecycle({
                campaignId: String(fxMidCancel.campaign._id),
                allowedFromStatuses: ['draft', 'active', 'paused'],
                targetStatus: 'cancelled',
                auditAction: 'CAMPAIGN_CANCELLED',
                reason: 'Mid-dispatch cancel race',
                actor: fxMidCancel.admin,
                now: fxMidCancel.now,
                bridgeService: liveBridge,
              });
            },
          },
        }),
      (err) => err && err.statusCode === 409 && err.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE
    );
    const midCancelSess = await CallSession.findOne({ callQueueId: qMidCancel._id }).lean();
    const midCancelQ = await CallQueue.findById(qMidCancel._id).lean();
    assert.equal(midCancelSess.status, 'cancelled');
    assert.equal(midCancelSess.providerTerminationStatus, 'completed');
    assert.equal(midCancelQ.status, 'cancelled');

    // Duplicate cancel returns 409 Conflict
    const dupCancel = await request(app)
      .post(`/api/campaigns/${fx.campaign._id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(dupCancel.status, 409);

    // Module 6 handover precedence preserved (409 SESSION_HANDOVER_REQUIRED even after cancel)
    await assert.rejects(
      () =>
        processSimulatedTurn({
          actor: fx.admin,
          callSessionId: String(disp3.callSession._id),
          payload: {
            turnId: `turn_handover_cancel_${fx.unique}`,
            studentMessage: 'Can I still talk to AI?',
            language: 'en',
          },
          bridgeService: liveBridge,
        }),
      (err) => err && err.code === CALLING_COMPLIANCE_ERRORS.SESSION_HANDOVER_REQUIRED
    );
  });

  await t.test('6. Concurrent pause & cancel, delayed callbacks, TX abort rollback & standalone fail-closed', async (t6) => {
    await clearAll();
    const fx = await seedStage2BCFixture({ suffix: 'races', leadCount: 2 });
    const adminToken = await loginBearer(app, fx.admin.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    await enqueueCompliantCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        leadId: String(fx.leads[0]._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `enq_race0_${fx.unique}`,
      },
    });
    const dispRace = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        workerId: 'w-race0',
        dispatchIdempotencyKey: `disp_race0_${fx.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });

    // Test 20: Aborted campaign pause/cancel TX leaves zero mutations and never calls Python
    let pythonCalledOnAbort = false;
    await assert.rejects(
      () =>
        transitionCampaignLifecycle({
          campaignId: String(fx.campaign._id),
          allowedFromStatuses: ['active'],
          targetStatus: 'paused',
          auditAction: 'CAMPAIGN_PAUSED',
          actor: fx.admin,
          now: fx.now,
          bridgeService: {
            async terminateSimulatedCall() {
              pythonCalledOnAbort = true;
              throw new Error('Should not be called on TX abort');
            },
          },
          _testHooks: {
            async beforeCampaignCommitInTx() {
              throw new Error('Injected campaign stop TX abort');
            },
          },
        }),
      /Injected campaign stop TX abort/
    );
    assert.equal(pythonCalledOnAbort, false);
    assert.equal((await Campaign.findById(fx.campaign._id).lean()).status, 'active');
    assert.equal((await CallSession.findById(dispRace.callSession._id).lean()).status, 'prepared');

    // Test 17: Concurrent pause + cancel -> final status is cancelled cleanly
    const [racePauseRes, raceCancelRes] = await Promise.all([
      request(app)
        .post(`/api/campaigns/${fx.campaign._id}/pause`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
      request(app)
        .post(`/api/campaigns/${fx.campaign._id}/cancel`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ reason: 'Concurrent cancel test' }),
    ]);
    assert.equal(raceCancelRes.status, 200);
    assert.ok([200, 409].includes(racePauseRes.status));
    assert.equal((await Campaign.findById(fx.campaign._id).lean()).status, 'cancelled');
    assert.equal((await CallQueue.findById(dispRace.queueItem._id).lean()).status, 'cancelled');

    // Test 13 & 19: Delayed/out-of-order webhook after cancellation is safely ignored
    const delayedCancelEvt = await processInternalCallEvent({
      now: fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_late_cancel_${fx.unique}`,
        providerCallId: dispRace.callSession.providerCallId,
        callSessionId: String(dispRace.callSession._id),
        eventType: 'call.answered.simulated',
        telephonyState: 'answered',
        sequenceNumber: 2,
        eventTimestamp: fx.now.toISOString(),
      },
    });
    assert.equal(delayedCancelEvt.processingStatus, 'ignored_out_of_order');
    const raceSessAfter = await CallSession.findById(dispRace.callSession._id).lean();
    assert.ok(['cancelled', 'interrupted'].includes(raceSessAfter.status));
    assert.equal(raceSessAfter.providerTerminationStatus, 'completed');

    // Test 14: Delayed webhook after pause (on another campaign) is safely ignored
    const fx2 = await seedStage2BCFixture({ suffix: 'late_pause' });
    await enqueueCompliantCall({
      actor: fx2.admin,
      now: fx2.now,
      payload: {
        campaignId: String(fx2.campaign._id),
        leadId: String(fx2.lead._id),
        agentId: String(fx2.agent._id),
        idempotencyKey: `enq_lp_${fx2.unique}`,
      },
    });
    const dispLP = await dispatchNextQueuedCall({
      actor: fx2.admin,
      now: fx2.now,
      payload: {
        campaignId: String(fx2.campaign._id),
        workerId: 'w-lp',
        dispatchIdempotencyKey: `disp_lp_${fx2.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    await transitionCampaignLifecycle({
      campaignId: String(fx2.campaign._id),
      allowedFromStatuses: ['active'],
      targetStatus: 'paused',
      auditAction: 'CAMPAIGN_PAUSED',
      actor: fx2.admin,
      now: fx2.now,
      bridgeService: liveBridge,
    });
    const delayedPauseEvt = await processInternalCallEvent({
      now: fx2.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_late_pause_${fx2.unique}`,
        providerCallId: dispLP.callSession.providerCallId,
        callSessionId: String(dispLP.callSession._id),
        eventType: 'call.answered.simulated',
        telephonyState: 'answered',
        sequenceNumber: 2,
        eventTimestamp: fx2.now.toISOString(),
      },
    });
    assert.equal(delayedPauseEvt.processingStatus, 'ignored_out_of_order');
    assert.equal((await CallSession.findById(dispLP.callSession._id).lean()).status, 'interrupted');

    // Test 12: Simulated Node crash after cancel before termination flush -> post-restart recovery succeeds
    const fxCrash = await seedStage2BCFixture({ suffix: 'crash_cancel' });
    await enqueueCompliantCall({
      actor: fxCrash.admin,
      now: fxCrash.now,
      payload: {
        campaignId: String(fxCrash.campaign._id),
        leadId: String(fxCrash.lead._id),
        agentId: String(fxCrash.agent._id),
        idempotencyKey: `enq_cr_${fxCrash.unique}`,
      },
    });
    const dispCrash = await dispatchNextQueuedCall({
      actor: fxCrash.admin,
      now: fxCrash.now,
      payload: {
        campaignId: String(fxCrash.campaign._id),
        workerId: 'w-cr',
        dispatchIdempotencyKey: `disp_cr_${fxCrash.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    await assert.rejects(
      () =>
        transitionCampaignLifecycle({
          campaignId: String(fxCrash.campaign._id),
          allowedFromStatuses: ['active'],
          targetStatus: 'cancelled',
          auditAction: 'CAMPAIGN_CANCELLED',
          actor: fxCrash.admin,
          now: fxCrash.now,
          bridgeService: liveBridge,
          _testHooks: {
            async afterCampaignTxBeforeTerminationFlush() {
              throw new Error('Simulated Node process restart before termination flush');
            },
          },
        }),
      /Simulated Node process restart before termination flush/
    );
    const crashedQ = await CallQueue.findById(dispCrash.queueItem._id).lean();
    assert.equal(crashedQ.status, 'cancelled');
    assert.equal(crashedQ.pendingExecutionIdempotencyKey, dispCrash.queueItem.pendingExecutionIdempotencyKey);

    const restartRecovery = await recoverPendingCampaignTerminations({
      campaignId: fxCrash.campaign._id,
      bridgeService: liveBridge,
      now: fxCrash.now,
      actor: fxCrash.admin,
    });
    assert.equal(restartRecovery[0].status, 'completed');
    assert.equal((await CallQueue.findById(dispCrash.queueItem._id).lean()).pendingExecutionIdempotencyKey, null);
  });

  await t.test('7. Terminal webhook reconciliation & atomic post-HTTP termination TX (14 scenarios)', async () => {
    await clearAll();
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // Helper: create an active dispatched call and stop its campaign with flush skipped (pending termination)
    async function seedStoppedPendingCall(suffix, stopStatus) {
      const sFx = await seedStage2BCFixture({ suffix, maxAttempts: 3 });
      await enqueueCompliantCall({
        actor: sFx.admin,
        now: sFx.now,
        payload: {
          campaignId: String(sFx.campaign._id),
          leadId: String(sFx.lead._id),
          agentId: String(sFx.agent._id),
          idempotencyKey: `enq_${suffix}_${sFx.unique}`,
          cooldownMinutes: 5,
        },
      });
      const disp = await dispatchNextQueuedCall({
        actor: sFx.admin,
        now: sFx.now,
        payload: {
          campaignId: String(sFx.campaign._id),
          workerId: `w_${suffix}`,
          dispatchIdempotencyKey: `disp_${suffix}_${sFx.unique}`,
          mode: 'simulated_fastapi',
        },
        bridgeService: liveBridge,
      });

      await assert.rejects(
        () =>
          transitionCampaignLifecycle({
            campaignId: String(sFx.campaign._id),
            allowedFromStatuses: ['active'],
            targetStatus: stopStatus,
            auditAction: stopStatus === 'cancelled' ? 'CAMPAIGN_CANCELLED' : 'CAMPAIGN_PAUSED',
            actor: sFx.admin,
            now: sFx.now,
            bridgeService: liveBridge,
            _testHooks: {
              async afterCampaignTxBeforeTerminationFlush() {
                throw new Error('STOP_BEFORE_FLUSH');
              },
            },
          }),
        /STOP_BEFORE_FLUSH/
      );
      return { fx: sFx, disp };
    }

    // 7A (1, 3, 5, 6, 10, 12, 14): Delayed non-terminal webhook stays rejected & unresolved blocks dispatch;
    // then higher-seq terminal webhook after pause reconciles once, preserves 'interrupted', advances cycle once.
    const pauseCase = await seedStoppedPendingCall('rec_pause', 'paused');
    const pSessId = pauseCase.disp.callSession._id;
    const pQueueId = pauseCase.disp.queueItem._id;
    const pOrigKey = pauseCase.disp.queueItem.pendingExecutionIdempotencyKey;

    // Non-terminal 'answered' even while pendingProviderTermination=true MUST remain rejected
    const nonTermPause = await processInternalCallEvent({
      now: pauseCase.fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_nonterm_p_${pauseCase.fx.unique}`,
        providerCallId: pauseCase.disp.callSession.providerCallId,
        callSessionId: String(pSessId),
        eventType: 'call.answered.simulated',
        telephonyState: 'answered',
        sequenceNumber: 2,
        eventTimestamp: pauseCase.fx.now.toISOString(),
      },
    });
    assert.equal(nonTermPause.processingStatus, 'ignored_out_of_order');
    assert.equal((await CallSession.findById(pSessId).lean()).pendingProviderTermination, true);

    // Unresolved termination still blocks dispatch even if campaign temporarily resumed
    await transitionCampaignLifecycle({
      campaignId: String(pauseCase.fx.campaign._id),
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: pauseCase.fx.admin,
      now: pauseCase.fx.now,
    });
    assert.equal(
      (
        await acquireCallQueueLease({
          actor: pauseCase.fx.admin,
          now: pauseCase.fx.now,
          payload: { campaignId: String(pauseCase.fx.campaign._id), workerId: 'w-blk' },
        })
      ).acquired,
      false
    );

    // Valid higher-sequence terminal 'cancelled' webhook reconciles termination & advances cycle once
    const termPausePayload = {
      providerName: 'simulated_local_adapter',
      providerEventId: `evt_term_p_${pauseCase.fx.unique}`,
      providerCallId: pauseCase.disp.callSession.providerCallId,
      callSessionId: String(pSessId),
      eventType: 'call.cancelled.simulated',
      telephonyState: 'cancelled',
      sequenceNumber: 3,
      eventTimestamp: pauseCase.fx.now.toISOString(),
    };
    const termPauseRes = await processInternalCallEvent({
      now: pauseCase.fx.now,
      payload: termPausePayload,
    });
    assert.equal(termPauseRes.processingStatus, 'processed');
    assert.equal(termPauseRes.terminationReconciled, true);

    const pSessAfter = await CallSession.findById(pSessId).lean();
    const pQueueAfter = await CallQueue.findById(pQueueId).lean();
    assert.equal(pSessAfter.status, 'interrupted'); // Status preserved!
    assert.equal(pSessAfter.telephonyState, 'cancelled');
    assert.equal(pSessAfter.lastWebhookSequence, 3);
    assert.equal(pSessAfter.pendingProviderTermination, false);
    assert.equal(pSessAfter.providerTerminationStatus, 'completed');
    assert.equal(pQueueAfter.status, 'retry_scheduled');
    assert.equal(pQueueAfter.logicalAttemptCycle, 2);
    assert.equal(pQueueAfter.pendingExecutionIdempotencyKey, null);

    // Duplicate terminal webhook replay + late seq=4 webhook + repeat flush do NOT reconcile twice!
    const dupTermPause = await processInternalCallEvent({
      now: pauseCase.fx.now,
      payload: termPausePayload,
    });
    assert.equal(dupTermPause.idempotentReplay, true);
    const lateSeq4Pause = await processInternalCallEvent({
      now: pauseCase.fx.now,
      payload: {
        ...termPausePayload,
        providerEventId: `evt_term_p_s4_${pauseCase.fx.unique}`,
        sequenceNumber: 4,
      },
    });
    assert.equal(lateSeq4Pause.processingStatus, 'ignored_out_of_order');
    const repeatFlush = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(pSessId), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: pauseCase.fx.now,
      actor: pauseCase.fx.admin,
    });
    assert.equal(repeatFlush[0].status, 'skipped_already_resolved');
    assert.equal((await CallQueue.findById(pQueueId).lean()).logicalAttemptCycle, 2);
    assert.notEqual(pOrigKey, null);

    // 7B (2, 4, 6, 7, 13): Terminal webhook after cancellation confirms termination, preserves 'cancelled', never retries or advances cycle
    const cancelCase = await seedStoppedPendingCall('rec_cancel', 'cancelled');
    const cSessId = cancelCase.disp.callSession._id;
    const cQueueId = cancelCase.disp.queueItem._id;
    const cOrigKey = cancelCase.disp.queueItem.pendingExecutionIdempotencyKey;

    const nonTermCancel = await processInternalCallEvent({
      now: cancelCase.fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_nonterm_c_${cancelCase.fx.unique}`,
        providerCallId: cancelCase.disp.callSession.providerCallId,
        callSessionId: String(cSessId),
        eventType: 'call.ringing.simulated',
        telephonyState: 'ringing',
        sequenceNumber: 2,
        eventTimestamp: cancelCase.fx.now.toISOString(),
      },
    });
    assert.equal(nonTermCancel.processingStatus, 'ignored_out_of_order');
    assert.equal((await CallQueue.findById(cQueueId).lean()).pendingExecutionIdempotencyKey, cOrigKey);

    const termCancelRes = await processInternalCallEvent({
      now: cancelCase.fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_term_c_${cancelCase.fx.unique}`,
        providerCallId: cancelCase.disp.callSession.providerCallId,
        callSessionId: String(cSessId),
        eventType: 'call.cancelled.simulated',
        telephonyState: 'cancelled',
        sequenceNumber: 3,
        eventTimestamp: cancelCase.fx.now.toISOString(),
      },
    });
    assert.equal(termCancelRes.processingStatus, 'processed');
    assert.equal(termCancelRes.terminationReconciled, true);
    const cSessAfter = await CallSession.findById(cSessId).lean();
    const cQueueAfter = await CallQueue.findById(cQueueId).lean();
    assert.equal(cSessAfter.status, 'cancelled');
    assert.equal(cSessAfter.pendingProviderTermination, false);
    assert.equal(cSessAfter.providerTerminationStatus, 'completed');
    assert.equal(cQueueAfter.status, 'cancelled');
    assert.equal(cQueueAfter.pendingExecutionIdempotencyKey, null);
    assert.equal(cQueueAfter.logicalAttemptCycle, 1);

    // 7C (8): Terminal opt-out webhook after pause propagates Lead DNC/opt-out & cancels queue
    const optCase = await seedStoppedPendingCall('rec_optout', 'paused');
    const optTermRes = await processInternalCallEvent({
      now: optCase.fx.now,
      payload: {
        providerName: 'simulated_local_adapter',
        providerEventId: `evt_opt_p_${optCase.fx.unique}`,
        providerCallId: optCase.disp.callSession.providerCallId,
        callSessionId: String(optCase.disp.callSession._id),
        eventType: 'call.opted_out.simulated',
        telephonyState: 'opted_out',
        sequenceNumber: 2,
        eventTimestamp: optCase.fx.now.toISOString(),
      },
    });
    assert.equal(optTermRes.processingStatus, 'processed');
    assert.equal((await CallSession.findById(optCase.disp.callSession._id).lean()).status, 'interrupted');
    assert.equal((await CallSession.findById(optCase.disp.callSession._id).lean()).optOutDetected, true);
    assert.equal((await CallSession.findById(optCase.disp.callSession._id).lean()).providerTerminationStatus, 'completed');
    assert.equal((await CallQueue.findById(optCase.disp.queueItem._id).lean()).status, 'cancelled');
    assert.equal((await CallQueue.findById(optCase.disp.queueItem._id).lean()).logicalAttemptCycle, 1);
    assert.equal((await Lead.findById(optCase.fx.lead._id).lean()).doNotCall, true);

    // 7D (9): TX failure between Python HTTP 200 and DB reconciliation rolls back cleanly; retry succeeds once
    const txFailCase = await seedStoppedPendingCall('rec_txfail', 'paused');
    const txfSessId = txFailCase.disp.callSession._id;
    const txfQueueId = txFailCase.disp.queueItem._id;
    const txfOrigKey = txFailCase.disp.queueItem.pendingExecutionIdempotencyKey;

    await assert.rejects(
      () =>
        recoverPendingCampaignTerminations({
          campaignId: txFailCase.fx.campaign._id,
          bridgeService: liveBridge,
          now: txFailCase.fx.now,
          actor: txFailCase.fx.admin,
          _testHooks: {
            async afterSessionConfirmBeforeQueueReconcileInTx() {
              throw new Error('Injected TX crash before CallQueue reconcile');
            },
          },
        }),
      /Injected TX crash before CallQueue reconcile/
    );

    // Must remain rolled back: termination unresolved & queue parked with original key & cycle 1!
    const txfSessMid = await CallSession.findById(txfSessId).lean();
    const txfQueueMid = await CallQueue.findById(txfQueueId).lean();
    assert.equal(txfSessMid.pendingProviderTermination, true);
    assert.equal(txfSessMid.providerTerminationStatus, 'pending');
    assert.equal(txfQueueMid.status, 'prepared');
    assert.equal(txfQueueMid.pendingExecutionIdempotencyKey, txfOrigKey);
    assert.equal(txfQueueMid.logicalAttemptCycle, 1);

    // Retry recovery now succeeds atomically
    const txfRetryRes = await recoverPendingCampaignTerminations({
      campaignId: txFailCase.fx.campaign._id,
      bridgeService: liveBridge,
      now: txFailCase.fx.now,
      actor: txFailCase.fx.admin,
    });
    assert.equal(txfRetryRes[0].status, 'completed');
    assert.equal((await CallSession.findById(txfSessId).lean()).providerTerminationStatus, 'completed');
    assert.equal((await CallQueue.findById(txfQueueId).lean()).status, 'retry_scheduled');
    assert.equal((await CallQueue.findById(txfQueueId).lean()).logicalAttemptCycle, 2);

    // 7E (11): Concurrent terminal webhook + flushPendingProviderTerminations reconcile cleanly with cycle=2 once
    const raceTermCase = await seedStoppedPendingCall('rec_conc_term', 'paused');
    const [whRaceRes, flushRaceRes] = await Promise.all([
      processInternalCallEvent({
        now: raceTermCase.fx.now,
        payload: {
          providerName: 'simulated_local_adapter',
          providerEventId: `evt_conc_t_${raceTermCase.fx.unique}`,
          providerCallId: raceTermCase.disp.callSession.providerCallId,
          callSessionId: String(raceTermCase.disp.callSession._id),
          eventType: 'call.cancelled.simulated',
          telephonyState: 'cancelled',
          sequenceNumber: 2,
          eventTimestamp: raceTermCase.fx.now.toISOString(),
        },
      }),
      recoverPendingCampaignTerminations({
        campaignId: raceTermCase.fx.campaign._id,
        bridgeService: liveBridge,
        now: raceTermCase.fx.now,
        actor: raceTermCase.fx.admin,
      }),
    ]);
    assert.equal(whRaceRes.accepted, true);
    assert.ok(['completed', 'skipped_already_resolved'].includes(flushRaceRes[0].status));
    const raceFinalQ = await CallQueue.findById(raceTermCase.disp.queueItem._id).lean();
    assert.equal(raceFinalQ.status, 'retry_scheduled');
    assert.equal(raceFinalQ.logicalAttemptCycle, 2);
    assert.equal(raceFinalQ.pendingExecutionIdempotencyKey, null);
  });

  await t.test('8. Standalone MongoDB fails closed 503 TRANSACTIONS_UNSUPPORTED on pause & cancel', async (t8) => {
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    t8.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const stFx = await seedStage2BCFixture({ suffix: 'standalone_2bc' });
    const stToken = await loginBearer(app, stFx.admin.email);

    const stPause = await request(app)
      .post(`/api/campaigns/${stFx.campaign._id}/pause`)
      .set('Authorization', `Bearer ${stToken}`)
      .send({});
    assert.equal(stPause.status, 503);
    assert.equal(stPause.body.code, 'TRANSACTIONS_UNSUPPORTED');

    const stCancel = await request(app)
      .post(`/api/campaigns/${stFx.campaign._id}/cancel`)
      .set('Authorization', `Bearer ${stToken}`)
      .send({ reason: 'Standalone fail-closed check' });
    assert.equal(stCancel.status, 503);
    assert.equal(stCancel.body.code, 'TRANSACTIONS_UNSUPPORTED');
    assert.equal((await Campaign.findById(stFx.campaign._id).lean()).status, 'active');
  });

  await t.test('8. H3 & H5 regression: pause/flush/resume cycle progression & campaign complete propagation', async () => {
    await clearAll();
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // H3: Dispatch -> Pause -> Flush termination -> Resume -> Cycle 2 dispatches fresh call cleanly
    const fxH3 = await seedStage2BCFixture({ suffix: 'h3_cycle', leadCount: 1, maxAttempts: 3 });
    const h3Token = await loginBearer(app, fxH3.admin.email);
    await enqueueCompliantCall({
      actor: fxH3.admin,
      now: fxH3.now,
      payload: {
        campaignId: String(fxH3.campaign._id),
        leadId: String(fxH3.lead._id),
        agentId: String(fxH3.agent._id),
        idempotencyKey: `enq_h3_${fxH3.unique}`,
        cooldownMinutes: 5,
      },
    });
    const dH3First = await dispatchNextQueuedCall({
      actor: fxH3.admin,
      now: fxH3.now,
      payload: {
        campaignId: String(fxH3.campaign._id),
        workerId: 'w-h3-1',
        dispatchIdempotencyKey: `disp_h3_1_${fxH3.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    assert.equal(dH3First.callAttempt.attemptNumber, 1);
    assert.match(dH3First.callSession.logicalIdempotencyKey, /:cycle:1$/);

    // Pause then resume
    const pauseH3Res = await request(app)
      .post(`/api/campaigns/${fxH3.campaign._id}/pause`)
      .set('Authorization', `Bearer ${h3Token}`)
      .send({ reason: 'Mid-attempt pause for H3 check' });
    assert.equal(pauseH3Res.status, 200);

    const qPausedH3 = await CallQueue.findById(dH3First.queueItem._id).lean();
    assert.equal(qPausedH3.status, 'retry_scheduled');
    assert.equal(qPausedH3.logicalAttemptCycle, 2);
    assert.equal(qPausedH3.pendingExecutionIdempotencyKey, null);

    // Even if a retry_scheduled queue still carried a stale pendingExecutionIdempotencyKey pointing to closed session,
    // pausing again clears it and keeps logicalAttemptCycle safe
    await CallQueue.updateOne(
      { _id: qPausedH3._id },
      {
        $set: {
          activeSessionId: dH3First.callSession._id,
          pendingExecutionIdempotencyKey: dH3First.callSession.logicalIdempotencyKey,
        },
      }
    );
    await transitionCampaignLifecycle({
      campaignId: String(fxH3.campaign._id),
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: fxH3.admin,
      now: fxH3.now,
    });
    await transitionCampaignLifecycle({
      campaignId: String(fxH3.campaign._id),
      allowedFromStatuses: ['active'],
      targetStatus: 'paused',
      auditAction: 'CAMPAIGN_PAUSED',
      actor: fxH3.admin,
      now: fxH3.now,
      bridgeService: liveBridge,
    });
    const qCleanedH3 = await CallQueue.findById(qPausedH3._id).lean();
    assert.equal(qCleanedH3.pendingExecutionIdempotencyKey, null);
    assert.equal(qCleanedH3.activeSessionId, null);
    assert.ok(qCleanedH3.logicalAttemptCycle >= 3);

    await transitionCampaignLifecycle({
      campaignId: String(fxH3.campaign._id),
      allowedFromStatuses: ['paused'],
      targetStatus: 'active',
      auditAction: 'CAMPAIGN_RESUMED',
      actor: fxH3.admin,
      now: fxH3.now,
    });
    const dH3Second = await dispatchNextQueuedCall({
      actor: fxH3.admin,
      now: new Date(fxH3.now.getTime() + 10 * 60 * 1000),
      payload: {
        campaignId: String(fxH3.campaign._id),
        workerId: 'w-h3-2',
        dispatchIdempotencyKey: `disp_h3_2_${fxH3.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    assert.equal(dH3Second.acquired, true);
    assert.equal(dH3Second.idempotentReplay, false);
    assert.notEqual(String(dH3Second.callSession._id), String(dH3First.callSession._id));
    assert.match(dH3Second.callSession.logicalIdempotencyKey, /:cycle:3$/);

    // H5: Completing a campaign closes active calls, flushes provider /terminate & cancels pending queues
    const fxH5 = await seedStage2BCFixture({ suffix: 'h5_complete', leadCount: 2, maxAttempts: 3 });
    const h5Token = await loginBearer(app, fxH5.admin.email);
    const qActiveH5 = (
      await enqueueCompliantCall({
        actor: fxH5.admin,
        now: fxH5.now,
        payload: {
          campaignId: String(fxH5.campaign._id),
          leadId: String(fxH5.leads[0]._id),
          agentId: String(fxH5.agent._id),
          idempotencyKey: `enq_h5_0_${fxH5.unique}`,
        },
      })
    ).queueItem;
    const qPendingH5 = (
      await enqueueCompliantCall({
        actor: fxH5.admin,
        now: fxH5.now,
        payload: {
          campaignId: String(fxH5.campaign._id),
          leadId: String(fxH5.leads[1]._id),
          agentId: String(fxH5.agent._id),
          idempotencyKey: `enq_h5_1_${fxH5.unique}`,
        },
      })
    ).queueItem;

    const dispH5 = await dispatchNextQueuedCall({
      actor: fxH5.admin,
      now: fxH5.now,
      payload: {
        campaignId: String(fxH5.campaign._id),
        workerId: 'w-h5-1',
        dispatchIdempotencyKey: `disp_h5_1_${fxH5.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService: liveBridge,
    });
    assert.equal(String(dispH5.queueItem._id), String(qActiveH5._id));

    const completeRes = await request(app)
      .post(`/api/campaigns/${fxH5.campaign._id}/complete`)
      .set('Authorization', `Bearer ${h5Token}`)
      .send({ reason: 'All seats filled for H5 verification' });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.body.campaign.status, 'completed');
    assert.ok(completeRes.body.campaign.completedAt);

    const qActiveAfterH5 = await CallQueue.findById(qActiveH5._id).lean();
    const qPendingAfterH5 = await CallQueue.findById(qPendingH5._id).lean();
    const sessAfterH5 = await CallSession.findById(dispH5.callSession._id).lean();
    assert.equal(qActiveAfterH5.status, 'cancelled');
    assert.equal(qActiveAfterH5.terminalReason, 'Campaign completed');
    assert.equal(qPendingAfterH5.status, 'cancelled');
    assert.equal(qPendingAfterH5.terminalReason, 'Campaign completed');
    assert.equal(sessAfterH5.status, 'cancelled');
    assert.equal(sessAfterH5.telephonyState, 'cancelled');
    assert.equal(sessAfterH5.providerTerminationStatus, 'completed');
  });
});
