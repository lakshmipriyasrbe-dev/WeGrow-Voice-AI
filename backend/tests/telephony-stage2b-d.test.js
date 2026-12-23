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
  env,
  getTerminationRecoveryConfig,
  validateTerminationClaimLeaseMs,
} = require('../src/config/env');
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
  isSimulatedFastApiProviderSession,
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  dispatchNextQueuedCall,
  recoverStaleQueueOperations,
  flushPendingProviderTerminations,
  recoverPendingCampaignTerminations,
  reconcileStaleAndPendingRecoveries,
  createRecoverySweeper,
  sanitizeCallingHttpPayload,
} = require('../src/services/callingComplianceService');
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
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');

const TEST_BRIDGE_SECRET = 'stage2bd_internal_hmac_secret_min_32_characters_01';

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

async function loginBearer(app, email, password = 'WeGrowStage2BDTestPass123!') {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function seedStage2BDFixture({ suffix = '01', leadCount = 1, maxAttempts = 3 } = {}) {
  const unique = `${suffix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
  const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const startDate = shiftCalendarDateKey(todayIst, -2);
  const endDate = shiftCalendarDateKey(todayIst, 10);
  const fixedNow = new Date();
  const pwHash = await hashPassword('WeGrowStage2BDTestPass123!');

  const admin = await User.create({
    name: `Admin ${unique}`,
    email: `admin-2bd-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const staff = await User.create({
    name: `Staff ${unique}`,
    email: `staff-2bd-${unique}@wegrow.test`,
    passwordHash: pwHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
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
      consentEvidenceRef: `FORM-2BD-${unique}-${i}`,
      consentRecordedAt: fixedNow,
      createdBy: admin._id,
    });
    leads.push(lead);
  }

  const series = await KnowledgeSeries.create({
    slug: `fswd-2bd-${unique}`,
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
    name: `Agent 2BD ${unique}`,
    slug: `agent-2bd-${unique}`,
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
    operationId: `op_2bd_ver_${unique}`,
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
    name: `Campaign 2BD ${unique}`,
    description: 'Stage 2B-D Recovery Test Campaign',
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
    admin,
    staff,
    lead: leads[0],
    leads,
    agent,
    agentVersion,
    snapshotHash,
    campaign,
  };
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

test('Module 7 Stage 2B-D: Termination recovery, claim ownership, restart reconciliation & automated sweeper', async (t) => {
  const rsMongo = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStage2BDTest' });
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
    AI_ENGINE_TOPOLOGY_MODE: process.env.AI_ENGINE_TOPOLOGY_MODE,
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

  async function seedPausedPendingTermination({ suffix, bridgeService }) {
    const fx = await seedStage2BDFixture({ suffix, maxAttempts: 3 });
    await enqueueCompliantCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        leadId: String(fx.lead._id),
        agentId: String(fx.agent._id),
        idempotencyKey: `enq_${suffix}_${fx.unique}`,
        cooldownMinutes: 5,
      },
    });
    const disp = await dispatchNextQueuedCall({
      actor: fx.admin,
      now: fx.now,
      payload: {
        campaignId: String(fx.campaign._id),
        workerId: `w_${suffix}`,
        dispatchIdempotencyKey: `disp_${suffix}_${fx.unique}`,
        mode: 'simulated_fastapi',
      },
      bridgeService,
    });
    await assert.rejects(
      () =>
        transitionCampaignLifecycle({
          campaignId: String(fx.campaign._id),
          allowedFromStatuses: ['active'],
          targetStatus: 'paused',
          auditAction: 'CAMPAIGN_PAUSED',
          actor: fx.admin,
          now: fx.now,
          bridgeService,
          _testHooks: {
            async afterCampaignTxBeforeTerminationFlush() {
              throw new Error('SKIP_IMMEDIATE_FLUSH');
            },
          },
        }),
      /SKIP_IMMEDIATE_FLUSH/
    );
    return { fx, disp };
  }

  await t.test('1. Safety flags, simulated identity predicate, env defaults & redaction', async () => {
    await clearAll();
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);
    assert.equal(env.AI_ENGINE_TOPOLOGY_MODE, 'multi_instance_unproven');
    assert.equal(env.RECOVERY_SWEEPER_ENABLED, false);
    assert.equal(env.TERMINATION_CLAIM_LEASE_MS, 30000);
    assert.equal(env.PROVIDER_TERMINATION_MAX_ATTEMPTS, 5);
    assert.throws(() => validateTerminationClaimLeaseMs(10000, 5000), /must be >=/);

    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    const health = await liveBridge.checkInternalHealth();
    assert.equal(health.data.mode, 'simulated');
    assert.deepEqual(
      {
        live: health.data.featureFlags.liveCallingEnabled,
        rec: health.data.featureFlags.recordingEnabled,
        stt: health.data.featureFlags.sttEnabled,
        tts: health.data.featureFlags.ttsEnabled,
        llm: health.data.featureFlags.llmEnabled,
        oa: health.data.featureFlags.openaiEnabled,
        sa: health.data.featureFlags.sarvamEnabled,
        db: health.data.featureFlags.directDbAccessEnabled,
        man: health.data.featureFlags.runOpenaiManualTest,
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

    assert.equal(
      isSimulatedFastApiProviderSession({
        isSimulated: true,
        liveCallingEnabled: false,
        executionMode: 'simulated_fastapi',
        telephonyProvider: '',
      }),
      true
    );
    assert.equal(
      isSimulatedFastApiProviderSession({
        isSimulated: true,
        liveCallingEnabled: false,
        executionMode: 'simulated_fastapi',
        telephonyProvider: 'simulated_local_adapter',
      }),
      true
    );
    assert.equal(
      isSimulatedFastApiProviderSession({
        isSimulated: true,
        liveCallingEnabled: false,
        executionMode: 'compliance_dry_run',
        telephonyProvider: '',
      }),
      false
    );
    assert.equal(
      isSimulatedFastApiProviderSession({
        isSimulated: true,
        liveCallingEnabled: false,
        executionMode: 'simulated_fastapi',
        telephonyProvider: 'exotel',
      }),
      false
    );
    assert.equal(
      isSimulatedFastApiProviderSession({
        isSimulated: false,
        liveCallingEnabled: false,
        executionMode: 'simulated_fastapi',
        telephonyProvider: 'simulated_local_adapter',
      }),
      false
    );

    const cleanHttp = sanitizeCallingHttpPayload({
      callSession: {
        terminationClaimToken: 'secret_claim_tok',
        providerTerminationStatus: 'pending',
      },
    });
    assert.equal(cleanHttp.callSession.terminationClaimToken, undefined);
  });

  await t.test('2. Forced Worker A / B claim race, claim expiry during HTTP & stale 200/404 protection', async () => {
    await clearAll();
    delete process.env.AI_ENGINE_TOPOLOGY_MODE;
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // 2A. 11-step forced barrier claim race before Python HTTP
    const { fx: fx2a, disp: d2a } = await seedPausedPendingTermination({
      suffix: 'claim_race',
      bridgeService: liveBridge,
    });
    const sessIdA = d2a.callSession._id;
    const qIdA = d2a.queueItem._id;
    let clockNow = new Date(fx2a.now.getTime());

    const gateClaimAcquired = deferred();
    const gateReleaseA = deferred();
    let workerBHttpCalls = 0;

    const workerAPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdA), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      workerId: 'worker-A',
      _testHooks: {
        getNow: () => clockNow,
        async afterTerminationClaimAcquired() {
          gateClaimAcquired.resolve();
          await gateReleaseA.promise;
        },
      },
    });

    await gateClaimAcquired.promise;

    // While Worker A's claim is active & unexpired, Worker B is blocked and makes 0 HTTP calls
    const blockedB = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdA), reason: 'campaign_paused' }],
      bridgeService: {
        async terminateSimulatedCall() {
          workerBHttpCalls += 1;
          throw new Error('Worker B must NOT dispatch HTTP while Claim A is active');
        },
      },
      now: clockNow,
      workerId: 'worker-B-early',
    });
    assert.equal(blockedB[0].status, 'skipped_claimed_or_backoff');
    assert.equal(workerBHttpCalls, 0);

    // Advance clock beyond claim expiry (30s) -> simulate A stalled before HTTP!
    clockNow = new Date(clockNow.getTime() + 31000);
    gateReleaseA.resolve();
    const resA = await workerAPromise;
    assert.equal(resA[0].status, 'skipped_claim_expired_before_http');

    // Verify claim expiry did NOT corrupt attempt counter or backoff
    const midSess2a = await CallSession.findById(sessIdA).lean();
    assert.equal(midSess2a.providerTerminationAttempts, 0);
    assert.equal(midSess2a.terminationNextRetryAt, null);

    // Worker B now acquires fresh claim & finishes termination + TX
    const resB = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdA), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: clockNow,
      workerId: 'worker-B-winner',
    });
    assert.equal(resB[0].status, 'completed');
    assert.equal((await CallQueue.findById(qIdA).lean()).status, 'retry_scheduled');
    assert.equal((await CallQueue.findById(qIdA).lean()).logicalAttemptCycle, 2);

    // 2B (Test A & C1). Claim expires DURING in-flight HTTP 200 -> delayed stale Worker A cannot overwrite Worker B
    const { fx: fx2b, disp: d2b } = await seedPausedPendingTermination({
      suffix: 'inflight_200',
      bridgeService: liveBridge,
    });
    const sessIdB = d2b.callSession._id;
    let clock2b = new Date(fx2b.now.getTime());
    const inFlightStart = deferred();
    const inFlightFinish = deferred();

    const staleWorker200Promise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdB), reason: 'campaign_paused' }],
      bridgeService: {
        async terminateSimulatedCall(id, opts) {
          inFlightStart.resolve();
          await inFlightFinish.promise;
          return liveBridge.terminateSimulatedCall(id, opts);
        },
      },
      workerId: 'worker-A-slow200',
      _testHooks: { getNow: () => clock2b },
    });

    await inFlightStart.promise;
    clock2b = new Date(clock2b.getTime() + 35000); // Claim A expires while HTTP is in flight

    // Worker B takes over and completes cleanly (Python termination is idempotent)
    const winner2b = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdB), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: clock2b,
      workerId: 'worker-B-200',
    });
    assert.equal(winner2b[0].status, 'completed');

    // Stale Worker A HTTP finally resolves -> rejected by DB fencing (0 duplicate increments)
    inFlightFinish.resolve();
    const staleRes200 = await staleWorker200Promise;
    assert.equal(staleRes200[0].status, 'skipped_stale_claim');
    const sessAfter2b = await CallSession.findById(sessIdB).lean();
    assert.equal(sessAfter2b.providerTerminationAttempts, 1);
    assert.equal((await CallQueue.findById(d2b.queueItem._id).lean()).logicalAttemptCycle, 2);

    // 2C (Test C2). Stale HTTP 404 after Claim A expiry & Worker B acquires Claim B cannot overwrite Claim B
    const { fx: fx2c, disp: d2c } = await seedPausedPendingTermination({
      suffix: 'stale_404',
      bridgeService: liveBridge,
    });
    const sessIdC = d2c.callSession._id;
    let clock2c = new Date(fx2c.now.getTime());
    const start404A = deferred();
    const release404A = deferred();

    const stale404Promise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdC), reason: 'campaign_paused' }],
      bridgeService: {
        async terminateSimulatedCall() {
          start404A.resolve();
          await release404A.promise;
          const e = new Error('Simulated 404 after claim lost');
          e.statusCode = 404;
          e.code = 'SESSION_NOT_FOUND';
          throw e;
        },
      },
      workerId: 'worker-A-404',
      _testHooks: { getNow: () => clock2c },
    });

    await start404A.promise;
    clock2c = new Date(clock2c.getTime() + 35000);

    // Pause Worker B immediately after acquiring Claim B
    const claimBStart = deferred();
    const claimBRelease = deferred();
    const workerBHoldPromise = flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessIdC), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      now: clock2c,
      workerId: 'worker-B-active',
      _testHooks: {
        async afterTerminationClaimAcquired() {
          claimBStart.resolve();
          await claimBRelease.promise;
        },
      },
    });
    await claimBStart.promise;

    // Now stale Worker A finishes with 404 while Worker B holds Claim B -> MUST NOT clobber Claim B!
    release404A.resolve();
    const stale404Res = await stale404Promise;
    assert.equal(stale404Res[0].status, 'skipped_stale_claim');

    const heldDoc = await CallSession.findById(sessIdC).lean();
    assert.equal(heldDoc.terminationClaimedBy, 'worker-B-active');
    assert.equal(heldDoc.providerTerminationAttempts, 0);

    claimBRelease.resolve();
    const winC = await workerBHoldPromise;
    assert.equal(winC[0].status, 'completed');
    assert.equal(await CallSession.countDocuments({ callQueueId: d2c.queueItem._id }), 1);
    assert.equal(await CallAttempt.countDocuments({ callQueueId: d2c.queueItem._id }), 1);
  });

  await t.test('3. Missing engineProcessInstanceId fails closed (Test B), topology guards & real FastAPI restarts', async () => {
    await clearAll();
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    // 3A (Test B): Stored engineProcessInstanceId is '' even in single_instance + probe engineStartedAt > startedAt -> NEVER infer restart!
    process.env.AI_ENGINE_TOPOLOGY_MODE = 'single_instance';
    const { fx: fxB, disp: dB } = await seedPausedPendingTermination({
      suffix: 'missing_eng',
      bridgeService: liveBridge,
    });
    const fakeRestartBridge = {
      async terminateSimulatedCall() {
        const err = new Error('Simulated 404');
        err.statusCode = 404;
        err.code = 'SESSION_NOT_FOUND';
        throw err;
      },
      async fetchCallStatusBySession(id) {
        const err = new Error('Call not found');
        err.statusCode = 404;
        err.code = 'SIMULATED_CALL_NOT_FOUND';
        err.details = {
          callSessionId: id,
          engineProcessInstanceId: 'py_eng_brand_new_instance',
          engineStartedAt: new Date(Date.now() + 60000).toISOString(),
        };
        throw err;
      },
    };
    await CallSession.updateOne(
      { _id: dB.callSession._id },
      { $set: { engineProcessInstanceId: '' } }
    );
    const missRes = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(dB.callSession._id), reason: 'campaign_paused' }],
      bridgeService: fakeRestartBridge,
      now: fxB.now,
    });
    assert.equal(missRes[0].status, 'failed');
    const missSess = await CallSession.findById(dB.callSession._id).lean();
    assert.equal(missSess.pendingProviderTermination, true);
    assert.equal(missSess.providerTerminationStatus, 'failed');
    assert.equal(missSess.providerRestartDetectedAt, null);
    assert.equal((await CallQueue.findById(dB.queueItem._id).lean()).status, 'prepared');

    // 3B: multi_instance_unproven refuses lost_on_restart even when stored engineProcessInstanceId mismatches!
    process.env.AI_ENGINE_TOPOLOGY_MODE = 'multi_instance_unproven';
    await CallSession.updateOne(
      { _id: dB.callSession._id },
      { $set: { engineProcessInstanceId: 'py_eng_old_instance', terminationNextRetryAt: null } }
    );
    const multiRes = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(dB.callSession._id), reason: 'campaign_paused' }],
      bridgeService: fakeRestartBridge,
      now: new Date(fxB.now.getTime() + 60000),
    });
    assert.equal(multiRes[0].status, 'failed');
    assert.equal((await CallSession.findById(dB.callSession._id).lean()).providerTerminationStatus, 'failed');

    // 3C: Same-process 404 in single_instance stays fail-closed
    process.env.AI_ENGINE_TOPOLOGY_MODE = 'single_instance';
    await CallSession.updateOne(
      { _id: dB.callSession._id },
      {
        $set: {
          engineProcessInstanceId: 'py_eng_brand_new_instance',
          terminationNextRetryAt: null,
        },
      }
    );
    const sameProcRes = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(dB.callSession._id), reason: 'campaign_paused' }],
      bridgeService: fakeRestartBridge,
      now: new Date(fxB.now.getTime() + 120000),
    });
    assert.equal(sameProcRes[0].status, 'failed');

    // 3D & 3E: REAL FastAPI Process Restart on dedicated port (before & after termination)
    const restartPort = await getFreePort();
    let pyRestartProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);
    const restartBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${restartPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    try {
      // Restart BEFORE recovery
      const { fx: fxR1, disp: dR1 } = await seedPausedPendingTermination({
        suffix: 'real_py_restart_pre',
        bridgeService: restartBridge,
      });
      // Restart AFTER HTTP 200 (TX aborted right after HTTP 200)
      const { fx: fxR2, disp: dR2 } = await seedPausedPendingTermination({
        suffix: 'real_py_restart_post200',
        bridgeService: restartBridge,
      });
      await assert.rejects(
        () =>
          flushPendingProviderTerminations({
            terminationTargets: [{ callSessionId: String(dR2.callSession._id), reason: 'campaign_paused' }],
            bridgeService: restartBridge,
            now: fxR2.now,
            _testHooks: {
              async afterSessionConfirmBeforeQueueReconcileInTx() {
                throw new Error('CRASH_AFTER_HTTP_200');
              },
            },
          }),
        /CRASH_AFTER_HTTP_200/
      );

      // Kill FastAPI #1 and boot FastAPI #2 on same port
      await stopTempFastApiServer(pyRestartProc);
      pyRestartProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);

      const recR1 = await reconcileStaleAndPendingRecoveries({
        actor: fxR1.admin,
        now: fxR1.now,
        payload: { campaignId: String(fxR1.campaign._id), respectBackoff: false },
        bridgeService: restartBridge,
      });
      assert.equal(recR1.terminationsLostOnRestart, 1);
      const sR1After = await CallSession.findById(dR1.callSession._id).lean();
      assert.equal(sR1After.pendingProviderTermination, false);
      assert.equal(sR1After.providerTerminationStatus, 'lost_on_restart');
      assert.equal(sR1After.providerTerminationCompletedAt, null);
      assert.ok(sR1After.providerLostEngineInstanceId);
      assert.equal((await CallQueue.findById(dR1.queueItem._id).lean()).status, 'retry_scheduled');
      assert.equal((await CallQueue.findById(dR1.queueItem._id).lean()).logicalAttemptCycle, 2);

      const recR2 = await reconcileStaleAndPendingRecoveries({
        actor: fxR2.admin,
        now: fxR2.now,
        payload: { campaignId: String(fxR2.campaign._id), respectBackoff: false },
        bridgeService: restartBridge,
      });
      assert.equal(recR2.terminationsLostOnRestart, 1);
      assert.equal((await CallQueue.findById(dR2.queueItem._id).lean()).status, 'retry_scheduled');
      assert.equal((await CallQueue.findById(dR2.queueItem._id).lean()).logicalAttemptCycle, 2);
    } finally {
      await stopTempFastApiServer(pyRestartProc);
      delete process.env.AI_ENGINE_TOPOLOGY_MODE;
    }
  });

  await t.test('4. Stale dispatching simulated session recovery, slow Phase 2 race & no duplicate dials', async () => {
    await clearAll();
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    const fx = await seedStage2BDFixture({ suffix: 'stale_sim_phase2' });
    const q = (
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.lead._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_stale_${fx.unique}`,
          cooldownMinutes: 5,
        },
      })
    ).queueItem;

    const lease = await acquireCallQueueLease({
      actor: fx.admin,
      now: fx.now,
      payload: { campaignId: String(fx.campaign._id), workerId: 'w-slow-p2', leaseDurationMs: 10000 },
    });

    const p2Start = deferred();
    const p2Release = deferred();
    const slowPhase2Promise = prepareCallDispatch({
      actor: fx.admin,
      now: fx.now,
      payload: {
        callQueueId: String(q._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: `disp_stale_${fx.unique}`,
        mode: 'simulated_fastapi',
        dispatchMode: 'async_webhook',
      },
      bridgeService: {
        async executeSimulatedCall(execPayload) {
          p2Start.resolve();
          await p2Release.promise;
          return liveBridge.executeSimulatedCall(execPayload);
        },
        terminateSimulatedCall(...args) {
          return liveBridge.terminateSimulatedCall(...args);
        },
        fetchCallStatusBySession(...args) {
          return liveBridge.fetchCallStatusBySession(...args);
        },
      },
    });

    await p2Start.promise;

    // Lease expires while worker stalled in Phase 2 -> Pass 1 parks queue in 'prepared' with pendingProviderTermination=true
    const expiredAt = new Date(fx.now.getTime() + 20000);
    const stalePass = await recoverStaleQueueOperations({
      actor: fx.admin,
      now: expiredAt,
      payload: { campaignId: String(fx.campaign._id) },
    });
    assert.equal(stalePass.recoveredCount, 1);
    assert.equal(stalePass.pendingTerminationTargets.length, 1);

    const qParked = await CallQueue.findById(q._id).lean();
    assert.equal(qParked.status, 'prepared');
    assert.ok(qParked.pendingExecutionIdempotencyKey);
    assert.equal(qParked.logicalAttemptCycle, 1);

    // Another worker CANNOT acquire a new dial while termination is unresolved
    assert.equal(
      (
        await acquireCallQueueLease({
          actor: fx.admin,
          now: expiredAt,
          payload: { campaignId: String(fx.campaign._id), workerId: 'w-dup-try' },
        })
      ).acquired,
      false
    );

    // Stale Phase 2 worker eventually finishes -> Phase 3B hits 409 and flushes live Python termination
    p2Release.resolve();
    await assert.rejects(
      () => slowPhase2Promise,
      (err) => err && err.statusCode === 409
    );

    const qAfter = await CallQueue.findById(q._id).lean();
    const sAfter = await CallSession.findOne({ callQueueId: q._id }).lean();
    assert.equal(sAfter.status, 'interrupted');
    assert.equal(sAfter.providerTerminationStatus, 'completed');
    assert.equal(qAfter.status, 'retry_scheduled');
    assert.equal(qAfter.logicalAttemptCycle, 2);
  });

  await t.test('5. Exponential backoff, max-retry exhaustion, sweeper re-entrancy, Admin API & standalone fail-closed', async (t5) => {
    await clearAll();
    const fx = await seedStage2BDFixture({ suffix: 'backoff_api' });
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffToken = await loginBearer(app, fx.staff.email);
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    const { disp } = await seedPausedPendingTermination({
      suffix: 'exhaust',
      bridgeService: liveBridge,
    });
    const sessId = disp.callSession._id;
    const timeoutBridge = {
      async terminateSimulatedCall() {
        const e = new Error('Timeout');
        e.statusCode = 504;
        e.code = CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT;
        throw e;
      },
    };

    // Sweep 1 fails (attempt 1 -> backoff 5s)
    let sweepNow = new Date(fx.now.getTime());
    const r1 = await reconcileStaleAndPendingRecoveries({
      actor: fx.admin,
      now: sweepNow,
      payload: { campaignId: String(disp.callSession.campaignId) },
      bridgeService: timeoutBridge,
    });
    assert.equal(r1.terminationsFailed, 1);

    // Before backoff elapses (+2s), sweeper respects terminationNextRetryAt and scans 0
    const rTooSoon = await reconcileStaleAndPendingRecoveries({
      actor: fx.admin,
      now: new Date(sweepNow.getTime() + 2000),
      payload: { campaignId: String(disp.callSession.campaignId) },
      bridgeService: timeoutBridge,
    });
    assert.equal(rTooSoon.terminationsScanned, 0);

    // Drive attempts 2..5 past exponential backoff -> exhaustion at maxAttempts=5
    for (let step = 2; step <= 5; step += 1) {
      const sCurr = await CallSession.findById(sessId).lean();
      sweepNow = new Date(sCurr.terminationNextRetryAt.getTime() + 100);
      await reconcileStaleAndPendingRecoveries({
        actor: fx.admin,
        now: sweepNow,
        payload: { campaignId: String(disp.callSession.campaignId) },
        bridgeService: timeoutBridge,
      });
    }

    const sExhausted = await CallSession.findById(sessId).lean();
    assert.equal(sExhausted.providerTerminationAttempts, 5);
    assert.equal(sExhausted.terminationRetryExhausted, true);
    assert.equal(sExhausted.pendingProviderTermination, true);

    // Auto-sweeper skips exhausted records while retries remain blocked
    const rAfterExh = await reconcileStaleAndPendingRecoveries({
      actor: fx.admin,
      now: new Date(sweepNow.getTime() + 999999),
      payload: { campaignId: String(disp.callSession.campaignId) },
      bridgeService: liveBridge,
    });
    assert.equal(rAfterExh.terminationsScanned, 0);

    // Staff denied on POST /api/calls/recovery/run; Admin allowed with includeExhausted: true
    const staffDeny = await request(app)
      .post('/api/calls/recovery/run')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({});
    assert.equal(staffDeny.status, 403);

    const adminRun = await request(app)
      .post('/api/calls/recovery/run')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ campaignId: String(disp.callSession.campaignId), includeExhausted: true, limit: 10 });
    assert.equal(adminRun.status, 200);
    assert.equal(adminRun.body.terminationsCompleted, 1);
    assert.equal(JSON.stringify(adminRun.body).includes('+91'), false);

    // Re-entrancy guard on createRecoverySweeper
    const slowStarted = deferred();
    const slowFinish = deferred();
    const sweeper = createRecoverySweeper({
      bridgeService: {
        async terminateSimulatedCall() {
          slowStarted.resolve();
          await slowFinish.promise;
        },
      },
    });
    // Create another unresolved session so sweeper tick enters bridge
    const { disp: dSweep } = await seedPausedPendingTermination({
      suffix: 'reent',
      bridgeService: liveBridge,
    });
    const tick1Promise = sweeper.runOnce();
    await slowStarted.promise;
    const tick2Overlap = await sweeper.runOnce();
    assert.equal(tick2Overlap.skippedReentrancy, true);
    slowFinish.resolve();
    await tick1Promise;
    sweeper.stop();
    await CallSession.updateOne(
      { _id: dSweep.callSession._id },
      { $set: { pendingProviderTermination: false, providerTerminationStatus: 'completed' } }
    );

    // Standalone MongoDB fails closed 503 TRANSACTIONS_UNSUPPORTED on POST /api/calls/recovery/run
    await mongoose.disconnect();
    const standalone = await startIsolatedMongod({ replicaSet: false });
    t5.after(async () => {
      await standalone.stop();
      await mongoose.connect(rsMongo.directUri);
    });

    const stFx = await seedStage2BDFixture({ suffix: 'standalone_rec' });
    const stToken = await loginBearer(app, stFx.admin.email);
    const stRes = await request(app)
      .post('/api/calls/recovery/run')
      .set('Authorization', `Bearer ${stToken}`)
      .send({});
    assert.equal(stRes.status, 503);
    assert.equal(stRes.body.code, 'TRANSACTIONS_UNSUPPORTED');
  });

  await t.test('6. Cancelled campaign restart reconciliation, handover/opt-out & concurrent webhook protection', async () => {
    await clearAll();
    const restartPort = await getFreePort();
    let pyProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);
    const restartBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${restartPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });
    process.env.AI_ENGINE_TOPOLOGY_MODE = 'single_instance';

    try {
      const fx = await seedStage2BDFixture({ suffix: 'cancel_hand_restart', leadCount: 2 });
      // Lead 0: cancelled campaign under real Python restart
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[0]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_c0_${fx.unique}`,
        },
      });
      const d0 = await dispatchNextQueuedCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          workerId: 'w-c0',
          dispatchIdempotencyKey: `disp_c0_${fx.unique}`,
          mode: 'simulated_fastapi',
        },
        bridgeService: restartBridge,
      });

      // Lead 1: handover session on paused campaign
      await enqueueCompliantCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          leadId: String(fx.leads[1]._id),
          agentId: String(fx.agent._id),
          idempotencyKey: `enq_c1_${fx.unique}`,
        },
      });
      const d1 = await dispatchNextQueuedCall({
        actor: fx.admin,
        now: fx.now,
        payload: {
          campaignId: String(fx.campaign._id),
          workerId: 'w-c1',
          dispatchIdempotencyKey: `disp_c1_${fx.unique}`,
          mode: 'simulated_fastapi',
        },
        bridgeService: restartBridge,
      });
      await CallSession.updateOne(
        { _id: d1.callSession._id },
        {
          $set: {
            requiresHumanHandover: true,
            conversationStage: 'handover',
            telephonyState: 'handover',
            handoverReason: 'Counsellor needed',
            handoverFlaggedAt: fx.now,
          },
        }
      );

      await assert.rejects(
        () =>
          transitionCampaignLifecycle({
            campaignId: String(fx.campaign._id),
            allowedFromStatuses: ['active'],
            targetStatus: 'cancelled',
            auditAction: 'CAMPAIGN_CANCELLED',
            reason: 'Restart cancel test',
            actor: fx.admin,
            now: fx.now,
            bridgeService: restartBridge,
            _testHooks: {
              async afterCampaignTxBeforeTerminationFlush() {
                throw new Error('SKIP_CANCEL_FLUSH');
              },
            },
          }),
        /SKIP_CANCEL_FLUSH/
      );

      await stopTempFastApiServer(pyProc);
      pyProc = await startTempFastApiServer(restartPort, TEST_BRIDGE_SECRET);

      const recCancel = await reconcileStaleAndPendingRecoveries({
        actor: fx.admin,
        now: fx.now,
        payload: { campaignId: String(fx.campaign._id), respectBackoff: false },
        bridgeService: restartBridge,
      });
      assert.equal(recCancel.terminationsLostOnRestart, 2);

      const q0After = await CallQueue.findById(d0.queueItem._id).lean();
      const s1After = await CallSession.findById(d1.callSession._id).lean();
      assert.equal(q0After.status, 'cancelled');
      assert.equal(q0After.logicalAttemptCycle, 1);
      assert.equal(q0After.pendingExecutionIdempotencyKey, null);
      assert.equal(s1After.requiresHumanHandover, true);
      assert.equal(s1After.telephonyState, 'handover');

      // Out-of-order / delayed webhook arriving after lost_on_restart is safely ignored
      const lateAfterLost = await processInternalCallEvent({
        now: fx.now,
        payload: {
          providerName: 'simulated_local_adapter',
          providerEventId: `evt_late_lost_${fx.unique}`,
          providerCallId: d0.callSession.providerCallId,
          callSessionId: String(d0.callSession._id),
          eventType: 'call.completed.simulated',
          telephonyState: 'completed',
          sequenceNumber: 2,
          eventTimestamp: fx.now.toISOString(),
        },
      });
      assert.equal(lateAfterLost.processingStatus, 'ignored_out_of_order');
    } finally {
      await stopTempFastApiServer(pyProc);
      delete process.env.AI_ENGINE_TOPOLOGY_MODE;
    }
  });

  await t.test('8. H4 regression: omitted now uses live wall-clock Date inside flushPendingProviderTerminations', async (tH4) => {
    await clearAll();
    delete process.env.AI_ENGINE_TOPOLOGY_MODE;
    const liveBridge = createAiEngineBridge({
      baseUrl: `http://127.0.0.1:${fastapiPort}`,
      secret: TEST_BRIDGE_SECRET,
      timeoutMs: 10000,
    });

    const { fx, disp } = await seedPausedPendingTermination({
      suffix: 'h4_live_clock',
      bridgeService: liveBridge,
    });
    const sessId = disp.callSession._id;
    const qId = disp.queueItem._id;
    let httpCalls = 0;

    tH4.mock.timers.enable({ apis: ['Date'], now: fx.now.getTime() });
    try {
      const resExpired = await flushPendingProviderTerminations({
        terminationTargets: [{ callSessionId: String(sessId), reason: 'campaign_paused' }],
        bridgeService: {
          async terminateSimulatedCall() {
            httpCalls += 1;
            throw new Error('HTTP must NOT be called when live Date detects expired termination claim');
          },
        },
        workerId: 'worker-h4-live-clock',
        _testHooks: {
          async afterTerminationClaimAcquired() {
            tH4.mock.timers.tick(35000);
          },
        },
      });
      assert.equal(resExpired[0].status, 'skipped_claim_expired_before_http');
      assert.equal(httpCalls, 0);
      assert.equal((await CallSession.findById(sessId).lean()).providerTerminationAttempts, 0);
    } finally {
      tH4.mock.timers.reset();
    }

    const resCleared = await flushPendingProviderTerminations({
      terminationTargets: [{ callSessionId: String(sessId), reason: 'campaign_paused' }],
      bridgeService: liveBridge,
      workerId: 'worker-h4-live-clock-2',
    });
    assert.equal(resCleared[0].status, 'completed');
    const qAfter = await CallQueue.findById(qId).lean();
    assert.equal(qAfter.status, 'retry_scheduled');
    assert.equal(qAfter.logicalAttemptCycle, 2);
  });
});
