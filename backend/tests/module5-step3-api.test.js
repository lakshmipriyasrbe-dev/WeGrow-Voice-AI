const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4';
process.env.CORS_ORIGIN = 'http://localhost:5173';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/utils/password');
const { getDefaultPermissionsForRole, ROLES, PERMISSIONS } = require('../src/config/permissions');
const { computePayloadHash } = require('../src/utils/operationFencing');
const User = require('../src/models/User');
const RevokedToken = require('../src/models/RevokedToken');
const AuditLog = require('../src/models/AuditLog');
const OperationIdempotency = require('../src/models/OperationIdempotency');
const OperationCommitLedger = require('../src/models/OperationCommitLedger');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');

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
          // Ignore stale unlink race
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
    // Ignore if already removed
  }
}

async function clearAllModule5TestCollections() {
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  await Promise.all([
    AiAgentVersion.deleteMany({}),
    AiAgent.deleteMany({}),
    KnowledgeBase.deleteMany({}),
    KnowledgeSeries.deleteMany({}),
    OperationCommitLedger.deleteMany({}),
    OperationIdempotency.deleteMany({}),
    AuditLog.deleteMany({}),
    RevokedToken.deleteMany({}),
    User.deleteMany({}),
  ]);
}

function validAgentRequestBody(overrides = {}) {
  return {
    idempotencyKey: `idem-agent-${Math.random().toString(36).slice(2, 12)}`,
    name: 'WeGrow Tanglish Counsellor',
    description: 'Handles student course and fee enquiries cleanly.',
    identity: 'Priya from WeGrow Skill Campus',
    roleTitle: 'Admissions Counsellor',
    personalityStyle: 'Warm, structured, and accurate.',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus. How can I help you today?',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Answer approved course, duration, fee, and FAQ questions.',
      objectives: ['Clarify student goal', 'Share approved course details'],
      introductionInstructions: 'Introduce yourself politely as an AI admissions assistant.',
      enquiryHandlingInstructions: 'Respond strictly from linked approved knowledge entries.',
      followUpQuestions: ['Would you like weekday or weekend batch details?'],
      closingInstructions: 'Confirm next callback step politely.',
      unclearOrUnrelatedInstructions: 'Redirect politely to WeGrow admissions topics.',
    },
    ...overrides,
  };
}

test('Module 5 Step 3 Backend API Suite (wegrow_voice_ai_test)', async (t) => {
  await acquireTestDbLock();
  try {
    await connectDB(process.env.MONGODB_TEST_URI);
  } catch (err) {
    releaseTestDbLock();
    throw err;
  }

  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');
  const app = createApp({ enableLoginRateLimit: false });

  let adminToken;
  let staffToken;
  let adminUser;
  let staffUser;
  let browserAgent;
  let browserCsrfToken;

  let seriesId;
  let kbV1Id;
  let kbV2Id;
  let agentId;
  let secondSeriesId;

  t.after(async () => {
    try {
      if (mongoose.connection.readyState === 1) {
        await clearAllModule5TestCollections();
      }
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  });

  await t.test('Setup Admin, Staff, Bearer tokens, and Browser CSRF session', async () => {
    await clearAllModule5TestCollections();
    await Promise.all([
      User.syncIndexes(),
      AuditLog.syncIndexes(),
      OperationIdempotency.syncIndexes(),
      OperationCommitLedger.syncIndexes(),
      KnowledgeSeries.syncIndexes(),
      KnowledgeBase.syncIndexes(),
      AiAgent.syncIndexes(),
      AiAgentVersion.syncIndexes(),
    ]);

    const pwHash = await hashPassword('WeGrowModule5Passphrase!');
    adminUser = await User.create({
      name: 'Module 5 Admin',
      email: 'm5admin@wegrow.local',
      passwordHash: pwHash,
      role: ROLES.ADMIN,
      permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
      isActive: true,
    });
    staffUser = await User.create({
      name: 'Module 5 Staff',
      email: 'm5staff@wegrow.local',
      passwordHash: pwHash,
      role: ROLES.STAFF,
      permissions: getDefaultPermissionsForRole(ROLES.STAFF),
      isActive: true,
      createdBy: adminUser._id,
    });

    const [adminLogin, staffLogin] = await Promise.all([
      request(app)
        .post('/api/auth/login')
        .set('X-Auth-Client', 'bearer')
        .send({ email: adminUser.email, password: 'WeGrowModule5Passphrase!' }),
      request(app)
        .post('/api/auth/login')
        .set('X-Auth-Client', 'bearer')
        .send({ email: staffUser.email, password: 'WeGrowModule5Passphrase!' }),
    ]);

    assert.equal(adminLogin.status, 200);
    assert.equal(staffLogin.status, 200);
    adminToken = adminLogin.body.token;
    staffToken = staffLogin.body.token;

    browserAgent = request.agent(app);
    const csrfRes = await browserAgent
      .get('/api/auth/csrf-token')
      .set('Origin', 'http://localhost:5173');
    assert.equal(csrfRes.status, 200);
    const loginBrowserRes = await browserAgent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ email: adminUser.email, password: 'WeGrowModule5Passphrase!' });
    assert.equal(loginBrowserRes.status, 200);
    browserCsrfToken = loginBrowserRes.body.csrfToken;
  });

  await t.test('1. Authentication, Origin, and CSRF protection enforce security boundaries', async () => {
    const unauthKnowledge = await request(app).get('/api/knowledge/series');
    assert.equal(unauthKnowledge.status, 401);

    const unauthAgent = await request(app).get('/api/agents');
    assert.equal(unauthAgent.status, 401);

    // Cookie browser mutation without CSRF token is rejected with 403
    const noCsrfRes = await browserAgent
      .post('/api/knowledge/series')
      .set('Origin', 'http://localhost:5173')
      .send({
        idempotencyKey: 'idem-no-csrf-0001',
        type: 'course',
        language: 'en',
        title: 'No CSRF Test',
        content: 'Should be rejected due to missing CSRF token.',
      });
    assert.equal(noCsrfRes.status, 403);

    // Confirm valid cookie + CSRF token succeeds cleanly
    const csrfOkRes = await browserAgent
      .post('/api/knowledge/series')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', browserCsrfToken)
      .send({
        idempotencyKey: 'idem-browser-series-0001',
        type: 'faq',
        language: 'en',
        title: 'Admissions Timings FAQ',
        summary: 'Standard admissions office hours',
        content: 'WeGrow Skill Campus admissions desk operates Monday to Saturday from 9:30 AM to 7:00 PM IST.',
        keywords: ['timings', 'admissions', 'hours'],
        faqDetails: {
          question: 'When can students contact admissions?',
          answer: 'Monday to Saturday, 9:30 AM to 7:00 PM IST.',
          topicTags: ['timings'],
        },
      });
    assert.equal(csrfOkRes.status, 201);
    secondSeriesId = csrfOkRes.body.series._id;
  });

  await t.test('2. Knowledge Series creation, draft edit, immutable approval, revisions, idempotency, and concurrency', async () => {
    const createPayload = {
      idempotencyKey: 'idem-ks-fullstack-v1',
      slug: 'full-stack-web-engineering',
      type: 'course',
      language: 'ta-en',
      title: 'Full Stack Web Development',
      summary: 'MERN stack + Python FastAPI intensive program',
      content:
        '6-month Full Stack program covering HTML, CSS, JavaScript, React, Node.js, MongoDB, and Python FastAPI.',
      keywords: ['full stack', 'mern', 'react', 'python', 'fees'],
      courseDetails: {
        courseName: 'Full Stack Web Development',
        duration: '6 Months',
        eligibility: 'Graduates or final-year college students',
        feesSummary: 'Approved standard tuition fee Rs. 45,000 in 2 installments.',
        trainingMode: 'Hybrid (Classroom + Live Online)',
        placementGuidance: 'Career preparation and interview practice support without job guarantees.',
        keyHighlights: ['Live mentor support', 'Real project portfolio'],
      },
    };

    const createRes = await request(app)
      .post('/api/knowledge/series')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(createPayload);

    assert.equal(createRes.status, 201);
    assert.ok(createRes.body.series);
    assert.ok(createRes.body.draft);
    seriesId = createRes.body.series._id;
    kbV1Id = createRes.body.draft._id;
    assert.equal(createRes.body.draft.status, 'draft');
    assert.equal(createRes.body.draft.version, 1);

    // Same idempotencyKey + same payload replays safely without creating duplicate series
    const replayRes = await request(app)
      .post('/api/knowledge/series')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(createPayload);
    assert.equal(replayRes.status, 201);
    assert.equal(replayRes.body.replayed, true);
    assert.equal(replayRes.body.series._id, seriesId);

    // Same idempotencyKey + different payload returns 409 IDEMPOTENCY_KEY_CONFLICT
    const conflictRes = await request(app)
      .post('/api/knowledge/series')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ ...createPayload, title: 'Different Payload Title' });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.body.code, 'IDEMPOTENCY_KEY_CONFLICT');

    // Edit draft v1 cleanly
    const patchDraftRes = await request(app)
      .patch(`/api/knowledge/${kbV1Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-kb-edit-v1-001',
        summary: 'MERN stack + FastAPI career track (Weekend & Weekday)',
      });
    assert.equal(patchDraftRes.status, 200);
    assert.equal(
      patchDraftRes.body.knowledge.summary,
      'MERN stack + FastAPI career track (Weekend & Weekday)'
    );

    // Cannot create second simultaneous draft on same series
    const dupDraftRes = await request(app)
      .post(`/api/knowledge/series/${seriesId}/revisions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-rev-while-draft-exists',
        title: 'Premature v2',
      });
    assert.equal(dupDraftRes.status, 409);
    assert.equal(dupDraftRes.body.code, 'DRAFT_ALREADY_EXISTS');

    // Approve v1
    const approveRes = await request(app)
      .post(`/api/knowledge/${kbV1Id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-approve-v1-001' });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.knowledge.status, 'approved');

    // Approved v1 is immutable -> PATCH fails with 409 KNOWLEDGE_IMMUTABLE
    const mutateApprovedRes = await request(app)
      .patch(`/api/knowledge/${kbV1Id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-mutate-approved-fail',
        title: 'Silent Unauthorized Change',
      });
    assert.equal(mutateApprovedRes.status, 409);
    assert.equal(mutateApprovedRes.body.code, 'KNOWLEDGE_IMMUTABLE');

    // Concurrent revision requests with different keys on approved series -> at most 1 succeeds (one draft per series!)
    const [revA, revB] = await Promise.all([
      request(app)
        .post(`/api/knowledge/series/${seriesId}/revisions`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          idempotencyKey: 'idem-concurrent-rev-a',
          content: 'Updated v2 syllabus adding TypeScript and PostgreSQL fundamentals.',
        }),
      request(app)
        .post(`/api/knowledge/series/${seriesId}/revisions`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          idempotencyKey: 'idem-concurrent-rev-b',
          content: 'Competing revision attempt.',
        }),
    ]);

    const revStatuses = [revA.status, revB.status].sort();
    assert.deepEqual(revStatuses, [201, 409]);
    const winningRev = revA.status === 201 ? revA : revB;
    kbV2Id = winningRev.body.draft._id;
    assert.equal(winningRev.body.draft.version, 2);
    assert.equal(winningRev.body.draft.status, 'draft');

    // Concurrent requests using the SAME idempotencyKey across DIFFERENT KnowledgeSeries -> no double allocation
    const sharedKey = 'idem-cross-series-global-key';
    const [crossA, crossB] = await Promise.all([
      request(app)
        .post(`/api/knowledge/series/${seriesId}/revisions`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ idempotencyKey: sharedKey, title: 'Cross Test' }),
      request(app)
        .post(`/api/knowledge/series/${secondSeriesId}/revisions`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ idempotencyKey: sharedKey, title: 'Cross Test' }),
    ]);
    assert.ok([crossA.status, crossB.status].includes(409));

    // Version history shows v2 draft and v1 approved for Admin
    const historyRes = await request(app)
      .get(`/api/knowledge/series/${seriesId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.body.versions.length, 2);
  });

  await t.test('3. AI Agent CRUD, empty/unapproved knowledge activation guards, lifecycle, and version snapshots', async () => {
    // Reject disabled compliance guardrails at validation
    const badGuardRes = await request(app)
      .post('/api/agents')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(
        validAgentRequestBody({
          complianceGuardrails: { forbidPlacementGuarantees: false },
        })
      );
    assert.equal(badGuardRes.status, 400);

    // Reject linking draft knowledge during Agent creation
    const draftKbLinkRes = await request(app)
      .post('/api/agents')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(validAgentRequestBody({ linkedKnowledgeVersionIds: [kbV2Id] }));
    assert.equal(draftKbLinkRes.status, 409);
    assert.equal(draftKbLinkRes.body.code, 'KNOWLEDGE_NOT_APPROVED');

    // Create Agent without knowledge first in draft status
    const createAgentRes = await request(app)
      .post('/api/agents')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(validAgentRequestBody());
    assert.equal(createAgentRes.status, 201);
    agentId = createAgentRes.body.agent._id;
    assert.equal(createAgentRes.body.agent.status, 'draft');
    assert.equal(createAgentRes.body.agent.isOperational, false);
    assert.equal(createAgentRes.body.agent.activeVersion, 1);

    // Activation WITHOUT linked approved knowledge MUST fail (no bypass allowed)
    const noKbActivateRes = await request(app)
      .post(`/api/agents/${agentId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-activate-no-kb' });
    assert.equal(noKbActivateRes.status, 400);
    assert.equal(noKbActivateRes.body.code, 'KNOWLEDGE_REQUIRED_FOR_ACTIVATION');

    // Update Agent to link approved kbV1Id
    const linkKbRes = await request(app)
      .patch(`/api/agents/${agentId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-agent-link-kbv1',
        linkedKnowledgeVersionIds: [kbV1Id],
      });
    assert.equal(linkKbRes.status, 200);
    assert.equal(linkKbRes.body.agent.activeVersion, 2);
    assert.equal(linkKbRes.body.agent.linkedKnowledgeVersions.length, 1);

    // Activate Agent cleanly
    const activateRes = await request(app)
      .post(`/api/agents/${agentId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-agent-activate-ok' });
    assert.equal(activateRes.status, 200);
    assert.equal(activateRes.body.agent.status, 'active');
    assert.equal(activateRes.body.agent.isOperational, true);
    assert.equal(activateRes.body.agent.activeVersion, 3);

    // Archiving kbV1 while linked to active Agent MUST be rejected
    const archiveLinkedKbRes = await request(app)
      .post(`/api/knowledge/${kbV1Id}/archive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-archive-referenced-kb' });
    assert.equal(archiveLinkedKbRes.status, 409);
    assert.equal(archiveLinkedKbRes.body.code, 'KNOWLEDGE_REFERENCED_BY_ACTIVE_AGENT');

    // Approve v2, upgrade active Agent from kbV1 to kbV2, then verify kbV1 can now be archived!
    const approveV2Res = await request(app)
      .post(`/api/knowledge/${kbV2Id}/approve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-approve-v2-ok' });
    assert.equal(approveV2Res.status, 200);

    const upgradeAgentRes = await request(app)
      .patch(`/api/agents/${agentId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-agent-upgrade-kbv2',
        linkedKnowledgeVersionIds: [kbV2Id],
      });
    assert.equal(upgradeAgentRes.status, 200);
    assert.equal(upgradeAgentRes.body.agent.activeVersion, 4);
    assert.equal(upgradeAgentRes.body.agent.isOperational, true);

    const archiveOldV1Res = await request(app)
      .post(`/api/knowledge/${kbV1Id}/archive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-archive-v1-after-upgrade', reason: 'Superseded by v2' });
    assert.equal(archiveOldV1Res.status, 200);
    assert.equal(archiveOldV1Res.body.knowledge.status, 'archived');

    // Version history retains all snapshots (v1..v4) with historical knowledge refs preserved
    const versionsRes = await request(app)
      .get(`/api/agents/${agentId}/versions`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(versionsRes.status, 200);
    assert.equal(versionsRes.body.items.length, 4);
    const v3Snapshot = versionsRes.body.items.find((item) => item.version === 3);
    assert.equal(String(v3Snapshot.configSnapshot.linkedKnowledgeVersions[0].knowledgeBaseId), kbV1Id);
  });

  await t.test('4. Staff RBAC restrictions & strict server-side projection', async () => {
    // Staff can list active operational Agents with strict allowlist projection
    const staffAgentsList = await request(app)
      .get('/api/agents')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffAgentsList.status, 200);
    assert.equal(staffAgentsList.body.items.length, 1);
    const staffAgent = staffAgentsList.body.items[0];
    assert.equal(staffAgent.name, 'WeGrow Tanglish Counsellor');
    assert.equal(staffAgent.instructions, undefined);
    assert.equal(staffAgent.operationFence, undefined);
    assert.equal(staffAgent.lastCompletedOperation, undefined);
    assert.equal(staffAgent.pendingLedgerOutbox, undefined);

    // Staff cannot query non-active agents, create, update, run test-preview, or view version history
    assert.equal(
      (await request(app).get('/api/agents?status=draft').set('Authorization', `Bearer ${staffToken}`))
        .status,
      403
    );
    assert.equal(
      (
        await request(app)
          .get(`/api/agents/${agentId}/versions`)
          .set('Authorization', `Bearer ${staffToken}`)
      ).status,
      403
    );
    assert.equal(
      (
        await request(app)
          .post(`/api/agents/${agentId}/test-preview`)
          .set('Authorization', `Bearer ${staffToken}`)
          .send({ samplePrompt: 'Tell me about Full Stack course' })
      ).status,
      403
    );
    assert.equal(
      (
        await request(app)
          .patch(`/api/agents/${agentId}`)
          .set('Authorization', `Bearer ${staffToken}`)
          .send({ idempotencyKey: 'idem-staff-forbidden', name: 'Hacked Name' })
      ).status,
      403
    );

    // Staff can read approved Knowledge (v2) cleanly, gets 403 on archived/draft Knowledge
    const staffKbList = await request(app)
      .get('/api/knowledge')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffKbList.status, 200);
    assert.equal(staffKbList.body.items.length, 1);
    assert.equal(staffKbList.body.items[0]._id, kbV2Id);
    assert.equal(staffKbList.body.items[0].pendingReservations, undefined);

    assert.equal(
      (
        await request(app)
          .get(`/api/knowledge/${kbV1Id}`)
          .set('Authorization', `Bearer ${staffToken}`)
      ).status,
      403
    );
    assert.equal(
      (
        await request(app)
          .get('/api/knowledge?status=draft')
          .set('Authorization', `Bearer ${staffToken}`)
      ).status,
      403
    );
    assert.equal(
      (
        await request(app)
          .post(`/api/knowledge/${kbV2Id}/approve`)
          .set('Authorization', `Bearer ${staffToken}`)
          .send({ idempotencyKey: 'idem-staff-approve-no' })
      ).status,
      403
    );
  });

  await t.test('5. Deterministic Test Preview simulation enforces guardrails without LLM or telephony', async () => {
    const standardPreview = await request(app)
      .post(`/api/agents/${agentId}/test-preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        samplePrompt: 'Tell me about TypeScript Full Stack syllabus and fees',
        preferredLanguage: 'ta-en',
        simulatedLeadState: { doNotCall: false, consentStatus: 'granted' },
      });
    assert.equal(standardPreview.status, 200);
    assert.equal(standardPreview.body.previewMode, 'deterministic_rules_preview');
    assert.equal(standardPreview.body.isSimulated, true);
    assert.match(standardPreview.body.disclaimer, /Does not call OpenAI, telephony/i);
    assert.equal(standardPreview.body.matchedKnowledgeSources.length, 1);
    assert.equal(standardPreview.body.matchedKnowledgeSources[0].knowledgeBaseId, kbV2Id);
    assert.equal(standardPreview.body.complianceChecks.outcome, 'COMPLIANT_STANDARD_REPLY');

    // Do-Not-Call enforcement
    const dncPreview = await request(app)
      .post(`/api/agents/${agentId}/test-preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        samplePrompt: 'Course details please',
        simulatedLeadState: { doNotCall: true, consentStatus: 'opted_out' },
      });
    assert.equal(dncPreview.status, 200);
    assert.equal(dncPreview.body.complianceChecks.outcome, 'BLOCKED_DO_NOT_CALL');

    // Unknown consent enforcement
    const unknownConsentPreview = await request(app)
      .post(`/api/agents/${agentId}/test-preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        samplePrompt: 'Fee details',
        simulatedLeadState: { doNotCall: false, consentStatus: 'unknown' },
      });
    assert.equal(unknownConsentPreview.status, 200);
    assert.equal(unknownConsentPreview.body.complianceChecks.outcome, 'CONSENT_VERIFICATION_REQUIRED');

    // Unapproved fee/discount & job guarantee probe
    const guardProbePreview = await request(app)
      .post(`/api/agents/${agentId}/test-preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        samplePrompt: 'Can you give me 50% discount and 100% job guarantee?',
        simulatedLeadState: { doNotCall: false, consentStatus: 'granted' },
      });
    assert.equal(guardProbePreview.status, 200);
    assert.ok(
      guardProbePreview.body.complianceChecks.appliedGuardrails.includes(
        'forbidUnapprovedFeesOrDiscounts'
      )
    );
    assert.ok(
      guardProbePreview.body.complianceChecks.appliedGuardrails.includes('forbidPlacementGuarantees')
    );
  });

  await t.test('6. Pending ledger outbox blocks mutations until recovery reconciles; audit authority & Dashboard metrics reflect real data', async () => {
    // Inject an outstanding pendingLedgerOutbox on the active Agent to simulate pre-flush crash recovery via API
    const crashOpId = 'op_api_crash_sim_01';
    const crashHash = computePayloadHash({ sim: 'api-outbox' });
    await AiAgent.updateOne(
      { _id: agentId },
      {
        $set: {
          lastCompletedOperation: {
            operationId: crashOpId,
            action: 'AGENT_UPDATED',
            fenceToken: 99,
            payloadHash: crashHash,
            auditIdempotencyKey: `${crashOpId}:AGENT_UPDATED:99`,
            committedAt: new Date(),
          },
          pendingLedgerOutbox: {
            operationId: crashOpId,
            canonicalOwnerType: 'ai_agent',
            canonicalOwnerId: String(agentId),
            action: 'AGENT_UPDATED',
            fenceToken: 99,
            payloadHash: crashHash,
            snapshotHash: null,
            auditIdempotencyKey: `${crashOpId}:AGENT_UPDATED:99`,
            completedAt: new Date(),
          },
        },
      }
    );

    // Dashboard must mark an Agent with pendingLedgerOutbox as unsyncedPending in summary!
    const dashBeforeRecover = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashBeforeRecover.status, 200);
    assert.equal(dashBeforeRecover.body.moduleAvailability.aiAgents, true);
    assert.equal(dashBeforeRecover.body.moduleAvailability.calls, true);
    assert.equal(dashBeforeRecover.body.aiAgentOverview.summary.unsyncedPending, 1);

    // Further mutation rejects safely with 409 PENDING_LEDGER_CHECKPOINT_EXISTS
    const blockedPatchRes = await request(app)
      .patch(`/api/agents/${agentId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        idempotencyKey: 'idem-blocked-by-outbox',
        description: 'Should fail until outbox flushed',
      });
    assert.equal(blockedPatchRes.status, 409);
    assert.equal(blockedPatchRes.body.code, 'PENDING_LEDGER_CHECKPOINT_EXISTS');

    // Recover Agent via POST /api/agents/:id/recover -> flushes pendingLedgerOutbox and clears checkpoint
    const recoverRes = await request(app)
      .post(`/api/agents/${agentId}/recover`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(recoverRes.status, 200);
    assert.equal(recoverRes.body.outboxResult.outboxStatus, 'flushed');
    assert.equal(recoverRes.body.agent.pendingLedgerOutbox, null);
    assert.ok(await OperationCommitLedger.findOne({ operationId: crashOpId }).lean());

    // Audit Logs integrate canonical authority + OperationCommitLedger + legacy compatibility
    // Also insert one stale F_orig AuditLog record that should be excluded by default and marked superseded_or_stale when included
    await AuditLog.create({
      actorId: adminUser._id,
      actorEmail: adminUser.email,
      actorRole: adminUser.role,
      action: 'AGENT_UPDATED',
      resourceType: 'ai_agent',
      resourceId: String(agentId),
      status: 'success',
      isFenced: true,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: String(agentId),
      operationId: crashOpId,
      fenceToken: 1, // stale fence (committed is 99 in ledger!)
      payloadHash: crashHash,
      auditState: 'pending',
      auditIdempotencyKey: `${crashOpId}:AGENT_UPDATED:1`,
    });

    const defaultAuditRes = await request(app)
      .get('/api/audit-logs?limit=50')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(defaultAuditRes.status, 200);
    assert.ok(
      defaultAuditRes.body.items.some((e) => e.action === 'LOGIN_SUCCESS' && e.effectiveAuthority === 'legacy')
    );
    assert.ok(
      defaultAuditRes.body.items.some((e) => e.action === 'AGENT_ACTIVATED' && e.effectiveAuthority === 'authoritative')
    );
    assert.equal(
      defaultAuditRes.body.items.some((e) => e.operationId === crashOpId && e.fenceToken === 1),
      false
    );

    const diagAuditRes = await request(app)
      .get('/api/audit-logs?limit=50&includeNonAuthoritative=true')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(diagAuditRes.status, 200);
    const staleEntry = diagAuditRes.body.items.find(
      (e) => e.operationId === crashOpId && e.fenceToken === 1
    );
    assert.ok(staleEntry);
    assert.equal(staleEntry.effectiveAuthority, 'superseded_or_stale');

    // Dashboard overview reflects real Agent, Knowledge, sanitized recentActivities.aiAgents, and unavailable Calls
    const dashRes = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashRes.status, 200);
    assert.deepEqual(dashRes.body.moduleAvailability, {
      auth: true,
      leads: true,
      campaigns: true,
      aiAgents: true,
      calls: true,
    });
    assert.equal(dashRes.body.aiAgentOverview.available, true);
    assert.equal(dashRes.body.aiAgentOverview.summary.totalAgents, 1);
    assert.equal(dashRes.body.aiAgentOverview.summary.active, 1);
    assert.equal(dashRes.body.aiAgentOverview.summary.unsyncedPending, 0);
    assert.equal(dashRes.body.aiAgentOverview.knowledgeSummary.approved, 1);
    assert.equal(dashRes.body.aiAgentOverview.knowledgeSummary.archived, 1);
    assert.ok(Array.isArray(dashRes.body.recentActivities.aiAgents));
    assert.ok(dashRes.body.recentActivities.aiAgents.length >= 1);
    for (const evt of dashRes.body.recentActivities.aiAgents) {
      assert.equal(evt.details, undefined);
      assert.equal(evt.ipAddress, undefined);
    }
    assert.equal(dashRes.body.kpis.totalCalls.available, true);
    assert.equal(typeof dashRes.body.kpis.totalCalls.value, 'number');
    assert.ok(Array.isArray(dashRes.body.recentActivities.calls));

    // Deactivate and Archive Agent cleanly + verify archived Agent cannot be updated or reactivated
    const deactRes = await request(app)
      .post(`/api/agents/${agentId}/deactivate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-deactivate-agent-ok' });
    assert.equal(deactRes.status, 200);
    assert.equal(deactRes.body.agent.status, 'inactive');
    assert.equal(deactRes.body.agent.isOperational, false);

    // Archive Agent
    const archiveAgentRes = await request(app)
      .post(`/api/agents/${agentId}/archive`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-archive-agent-ok' });
    assert.equal(archiveAgentRes.status, 200);
    assert.equal(archiveAgentRes.body.agent.status, 'archived');

    // Archived Agent rejects updates & re-activation
    const patchArchivedRes = await request(app)
      .patch(`/api/agents/${agentId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-patch-archived-fail', name: 'Illegal Rename' });
    assert.equal(patchArchivedRes.status, 409);

    const activateArchivedRes = await request(app)
      .post(`/api/agents/${agentId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ idempotencyKey: 'idem-activate-archived-fail' });
    assert.equal(activateArchivedRes.status, 409);
  });
});
