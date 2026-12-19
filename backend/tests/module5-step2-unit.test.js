const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const {
  ROLES,
  PERMISSIONS,
  STAFF_ASSIGNABLE_PERMISSIONS,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
const AuditLog = require('../src/models/AuditLog');
const OperationIdempotency = require('../src/models/OperationIdempotency');
const OperationCommitLedger = require('../src/models/OperationCommitLedger');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');
const { MAX_RECENT_COMMITTED_AUDITS } = require('../src/models/schemas/canonicalAuditSchema');
const {
  createAgentSchema,
  createKnowledgeSeriesSchema,
  createKnowledgeRevisionSchema,
} = require('../src/validators/aiAgentValidator');
const {
  validateComplianceGuardrails,
  validateAgentActivationPreconditions,
  computeAgentOperationalReadiness,
  projectAgentForRole,
  projectKnowledgeForRole,
} = require('../src/utils/aiAgentLifecycle');
const {
  computePayloadHash,
  computeAgentSnapshotHash,
  createOperationId,
  createOwnerToken,
  acquireEntityOperationOwnership,
  renewEntityOperationLease,
  advanceEntityCheckpoint,
  takeoverExpiredOperation,
  finalizeCanonicalCompletion,
} = require('../src/utils/operationFencing');
const {
  sortKnowledgeIdsDeterministically,
  reserveKnowledgeVersions,
  promoteKnowledgeReservation,
  releaseActiveAgentRef,
  reconcileKnowledgeRefsDuringRecovery,
  rollbackKnowledgeRefsAndReservations,
  canArchiveKnowledgeVersion,
} = require('../src/utils/knowledgeCoordination');
const {
  acquireGlobalOperationIdempotency,
  completeIdempotencyRecord,
  allocateSeriesRevisionVersion,
  recoverInterruptedSeriesAllocation,
} = require('../src/utils/idempotencyHelper');
const {
  buildAgentConfigSnapshot,
  stageAgentVersionSnapshot,
  commitAgentVersionSnapshot,
} = require('../src/utils/snapshotHelper');
const {
  recordAuditLog,
  stageFencedAuditLog,
  recordOperationCommitLedger,
  flushPendingLedgerOutbox,
  reconcileCanonicalCommitLedger,
  finalizeFencedAuditState,
  resolveAuditLogsAuthority,
  reconcileSecondaryVersionAuditRefs,
} = require('../src/services/auditService');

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
    // Ignore if already deleted
  }
}

async function cleanModule5Collections() {
  await Promise.all([
    AiAgentVersion.deleteMany({}),
    AiAgent.deleteMany({}),
    KnowledgeBase.deleteMany({}),
    KnowledgeSeries.deleteMany({}),
    OperationCommitLedger.deleteMany({}),
    OperationIdempotency.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
}

function sampleAgentPayload(overrides = {}) {
  return {
    name: 'WeGrow Admissions Assistant',
    slug: `wegrow-admissions-${Math.random().toString(36).slice(2, 8)}`,
    description: 'Tamil & Tanglish student enquiry specialist',
    identity: 'Priya from WeGrow Skill Campus',
    roleTitle: 'Admissions Counsellor',
    personalityStyle: 'Warm, respectful, accurate and clear',
    welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus. How may I assist you today?',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions: {
      roleAndResponsibilities: 'Answer approved course, eligibility, and fee queries accurately.',
      objectives: ['Understand student background', 'Share approved course information'],
      introductionInstructions: 'Introduce yourself politely as WeGrow Admissions AI Assistant.',
      enquiryHandlingInstructions: 'Use only approved KnowledgeBase entries for course facts.',
      followUpQuestions: ['Which course track interests you most?'],
      closingInstructions: 'Thank the student and confirm human counsellor callback if needed.',
      unclearOrUnrelatedInstructions: 'Politely redirect back to WeGrow Skill Campus admissions.',
    },
    ...overrides,
  };
}

test('Module 5 permissions assign read-only to Staff and restrict mutations/tests to Admin', () => {
  const adminPerms = getDefaultPermissionsForRole(ROLES.ADMIN);
  const staffPerms = getDefaultPermissionsForRole(ROLES.STAFF);

  assert.ok(adminPerms.includes(PERMISSIONS.AGENTS_READ));
  assert.ok(adminPerms.includes(PERMISSIONS.AGENTS_CREATE));
  assert.ok(adminPerms.includes(PERMISSIONS.AGENTS_UPDATE));
  assert.ok(adminPerms.includes(PERMISSIONS.AGENTS_TEST));
  assert.ok(adminPerms.includes(PERMISSIONS.KNOWLEDGE_READ));
  assert.ok(adminPerms.includes(PERMISSIONS.KNOWLEDGE_CREATE));
  assert.ok(adminPerms.includes(PERMISSIONS.KNOWLEDGE_UPDATE));

  assert.ok(staffPerms.includes(PERMISSIONS.AGENTS_READ));
  assert.ok(staffPerms.includes(PERMISSIONS.KNOWLEDGE_READ));
  assert.ok(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.AGENTS_READ));
  assert.ok(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.KNOWLEDGE_READ));

  for (const restricted of [
    PERMISSIONS.AGENTS_CREATE,
    PERMISSIONS.AGENTS_UPDATE,
    PERMISSIONS.AGENTS_TEST,
    PERMISSIONS.KNOWLEDGE_CREATE,
    PERMISSIONS.KNOWLEDGE_UPDATE,
  ]) {
    assert.equal(staffPerms.includes(restricted), false);
    assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(restricted), false);
  }
});

test('Compliance guardrails, validators, activation preconditions, and Staff projections enforce strict safety', async () => {
  const invalidGuard = validateComplianceGuardrails({ forbidPlacementGuarantees: false });
  assert.equal(invalidGuard.valid, false);
  assert.equal(invalidGuard.code, 'COMPLIANCE_GUARDRAIL_LOCKED');

  const zodBad = createAgentSchema.safeParse({
    ...sampleAgentPayload(),
    idempotencyKey: 'idem-agent-create-001',
    complianceGuardrails: { enforceDoNotCall: false },
  });
  assert.equal(zodBad.success, false);

  const seriesBad = createKnowledgeSeriesSchema.safeParse({
    idempotencyKey: 'short',
    type: 'course',
    language: 'ta-en',
    title: 'Full Stack Web',
    content: 'Approved course syllabus and fee structure.',
  });
  assert.equal(seriesBad.success, false);

  const revGood = createKnowledgeRevisionSchema.safeParse({
    idempotencyKey: 'idem-rev-key-0001',
    title: 'Updated Full Stack Web Curriculum',
  });
  assert.equal(revGood.success, true);

  // Activation without linked approved knowledge must fail (no bypass allowed)
  const draftAgent = {
    _id: new mongoose.Types.ObjectId(),
    ...sampleAgentPayload(),
    status: 'draft',
    syncStatus: 'synced',
    linkedKnowledgeVersions: [],
  };
  const noKbCheck = validateAgentActivationPreconditions(draftAgent, []);
  assert.equal(noKbCheck.valid, false);
  assert.equal(noKbCheck.code, 'KNOWLEDGE_REQUIRED_FOR_ACTIVATION');

  // Archived agent cannot be activated
  const archivedCheck = validateAgentActivationPreconditions(
    { ...draftAgent, status: 'archived' },
    []
  );
  assert.equal(archivedCheck.valid, false);
  assert.equal(archivedCheck.code, 'AGENT_ARCHIVED');

  // Unsynced agent cannot be operational and is hidden from Staff projection
  const unsyncedActive = {
    _id: new mongoose.Types.ObjectId(),
    ...sampleAgentPayload(),
    status: 'active',
    syncStatus: 'promoting_references',
    pendingOperation: { operationId: 'op_1' },
    linkedKnowledgeVersions: [{ knowledgeBaseId: new mongoose.Types.ObjectId() }],
    lastCompletedOperation: { operationId: 'op_0' },
  };
  assert.equal(computeAgentOperationalReadiness(unsyncedActive), false);
  assert.equal(projectAgentForRole(unsyncedActive, ROLES.STAFF), null);

  const operationalActive = {
    ...unsyncedActive,
    syncStatus: 'synced',
    pendingOperation: null,
    isOperational: true,
    activeVersion: 2,
  };
  assert.equal(computeAgentOperationalReadiness(operationalActive), true);
  const staffAgentView = projectAgentForRole(operationalActive, ROLES.STAFF);
  assert.ok(staffAgentView);
  assert.equal(staffAgentView.name, operationalActive.name);
  assert.equal(staffAgentView.lastCompletedOperation, undefined);
  assert.equal(staffAgentView.operationFence, undefined);

  assert.equal(projectKnowledgeForRole({ status: 'draft', title: 'Draft' }, ROLES.STAFF), null);
  const staffKbView = projectKnowledgeForRole(
    { status: 'approved', title: 'Python Course', version: 1, content: 'Approved content' },
    ROLES.STAFF
  );
  assert.equal(staffKbView.title, 'Python Course');
});

test('KnowledgeBase immutability, one-draft-per-series, global idempotency, and series recovery work safely on standalone MongoDB', async () => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  try {
    assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
    await cleanModule5Collections();
    await Promise.all([
      OperationIdempotency.syncIndexes(),
      KnowledgeSeries.syncIndexes(),
      KnowledgeBase.syncIndexes(),
      AiAgent.syncIndexes(),
      AiAgentVersion.syncIndexes(),
      AuditLog.syncIndexes(),
    ]);

    const series = await KnowledgeSeries.create({
      slug: 'full-stack-web-course',
      title: 'Full Stack Web Development',
      type: 'course',
      language: 'ta-en',
      nextVersionNumber: 2,
      creationIdempotencyKey: 'series-create-0001',
      creationPayloadHash: computePayloadHash({ slug: 'full-stack-web-course' }),
      allocationState: 'ready',
    });

    // Duplicate creationIdempotencyKey rejected by partial unique index
    await assert.rejects(
      () =>
        KnowledgeSeries.create({
          slug: 'full-stack-web-duplicate',
          title: 'Duplicate Series',
          type: 'course',
          language: 'en',
          creationIdempotencyKey: 'series-create-0001',
        }),
      (err) => err && err.code === 11000
    );

    const v1 = await KnowledgeBase.create({
      seriesId: series._id,
      version: 1,
      type: 'course',
      title: 'Full Stack Web Development',
      content: '6 months intensive JavaScript and Python training.',
      language: 'ta-en',
      status: 'approved',
      approvedAt: new Date(),
    });

    // Approved KnowledgeBase content is immutable via both .save() and query updates
    v1.title = 'Silently Mutated Fee Title';
    await assert.rejects(() => v1.save(), /Cannot modify immutable field "title"/i);

    await assert.rejects(
      () => KnowledgeBase.findOneAndUpdate({ _id: v1._id }, { $set: { content: 'Bypass' } }),
      /Immutable KnowledgeBase field "content"/i
    );

    // KnowledgeSeries vs KnowledgeBase canonical audit isolation
    const opSeries = createOperationId('ks');
    const ownerSeries = createOwnerToken();
    const seriesHash = computePayloadHash({ slug: series.slug, action: 'KNOWLEDGE_CREATED' });
    const acqSeries = await acquireEntityOperationOwnership({
      Model: KnowledgeSeries,
      entityId: series._id,
      action: 'KNOWLEDGE_CREATED',
      operationId: opSeries,
      ownerToken: ownerSeries,
      expectedPayloadHash: seriesHash,
      initialCheckpoint: 'finalizing',
    });
    await finalizeCanonicalCompletion({
      Model: KnowledgeSeries,
      entityId: series._id,
      fenceToken: acqSeries.operationFence,
      operationId: opSeries,
      ownerToken: ownerSeries,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: seriesHash,
      action: 'KNOWLEDGE_CREATED',
    });
    await stageFencedAuditLog({
      action: 'KNOWLEDGE_CREATED',
      resourceType: 'knowledge_series',
      resourceId: series._id,
      canonicalOwnerType: 'knowledge_series',
      canonicalOwnerId: series._id,
      operationId: opSeries,
      fenceToken: acqSeries.operationFence,
      payloadHash: seriesHash,
    });
    await finalizeFencedAuditState({
      canonicalOwnerModel: KnowledgeSeries,
      canonicalOwnerId: series._id,
      operationId: opSeries,
      action: 'KNOWLEDGE_CREATED',
      fenceToken: acqSeries.operationFence,
      payloadHash: seriesHash,
    });

    const opKb = createOperationId('kb');
    const ownerKb = createOwnerToken();
    const kbHash = computePayloadHash({ kbId: String(v1._id), action: 'KNOWLEDGE_APPROVED' });
    const acqKb = await acquireEntityOperationOwnership({
      Model: KnowledgeBase,
      entityId: v1._id,
      action: 'KNOWLEDGE_APPROVED',
      operationId: opKb,
      ownerToken: ownerKb,
      expectedPayloadHash: kbHash,
      initialCheckpoint: 'finalizing',
    });
    await finalizeCanonicalCompletion({
      Model: KnowledgeBase,
      entityId: v1._id,
      fenceToken: acqKb.operationFence,
      operationId: opKb,
      ownerToken: ownerKb,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: kbHash,
      action: 'KNOWLEDGE_APPROVED',
    });
    await stageFencedAuditLog({
      action: 'KNOWLEDGE_APPROVED',
      resourceType: 'knowledge_base',
      resourceId: v1._id,
      canonicalOwnerType: 'knowledge_base',
      canonicalOwnerId: v1._id,
      operationId: opKb,
      fenceToken: acqKb.operationFence,
      payloadHash: kbHash,
    });

    const kbAndSeriesLogs = await AuditLog.find({ operationId: { $in: [opSeries, opKb] } }).lean();
    const resolvedKsKb = await resolveAuditLogsAuthority(kbAndSeriesLogs, {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
    });
    assert.equal(
      resolvedKsKb.find((l) => l.operationId === opSeries).effectiveAuthority,
      'authoritative'
    );
    assert.equal(
      resolvedKsKb.find((l) => l.operationId === opKb).effectiveAuthority,
      'authoritative'
    );

    // One-draft-per-series unique partial index
    await KnowledgeBase.create({
      seriesId: series._id,
      version: 2,
      type: 'course',
      title: 'Draft v2',
      content: 'Draft revision content for curriculum.',
      language: 'ta-en',
      status: 'draft',
    });

    await assert.rejects(
      () =>
        KnowledgeBase.create({
          seriesId: series._id,
          version: 3,
          type: 'course',
          title: 'Second Draft v3',
          content: 'Should be blocked by partial unique index.',
          language: 'ta-en',
          status: 'draft',
        }),
      (err) => err && err.code === 11000
    );

    // Global OperationIdempotency rejects same key for different series / payload
    const key = 'global-rev-idem-0001';
    const hashA = computePayloadHash({ seriesId: String(series._id), title: 'Rev A' });
    const acq = await acquireGlobalOperationIdempotency({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey: key,
      scope: 'knowledge_series:revise',
      payloadHash: hashA,
      targetResourceType: 'knowledge_series',
      targetResourceId: series._id,
    });
    assert.equal(acq.mode, 'acquired');

    const otherSeriesId = new mongoose.Types.ObjectId();
    await assert.rejects(
      () =>
        acquireGlobalOperationIdempotency({
          OperationIdempotencyModel: OperationIdempotency,
          idempotencyKey: key,
          scope: 'knowledge_series:revise',
          payloadHash: computePayloadHash({ seriesId: String(otherSeriesId), title: 'Rev A' }),
          targetResourceType: 'knowledge_series',
          targetResourceId: otherSeriesId,
        }),
      (err) => err && err.code === 'IDEMPOTENCY_KEY_CONFLICT'
    );

    await completeIdempotencyRecord({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey: key,
      ownerToken: acq.record.ownerToken,
      fenceToken: acq.record.fenceToken,
      responseStatusCode: 201,
      responseSnapshot: { version: 2 },
    });

    const replay = await acquireGlobalOperationIdempotency({
      OperationIdempotencyModel: OperationIdempotency,
      idempotencyKey: key,
      scope: 'knowledge_series:revise',
      payloadHash: hashA,
      targetResourceType: 'knowledge_series',
      targetResourceId: series._id,
    });
    assert.equal(replay.mode, 'replay');
    assert.equal(replay.record.responseSnapshot.version, 2);

    // Crashed series allocation never reuses allocated version numbers
    await KnowledgeBase.deleteMany({ seriesId: series._id, status: 'draft' });
    await KnowledgeSeries.updateOne({ _id: series._id }, { $set: { nextVersionNumber: 10 } });

    const crashStart = new Date(Date.now() - 120000);
    const alloc = await allocateSeriesRevisionVersion({
      KnowledgeSeriesModel: KnowledgeSeries,
      seriesId: series._id,
      expectedPayloadHash: 'hash-crash-10',
      leaseMs: 10000, // already expired relative to Date.now()
      now: crashStart,
    });
    assert.equal(alloc.allocatedVersion, 10);

    const recovered = await recoverInterruptedSeriesAllocation({
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      seriesId: series._id,
      now: new Date(),
    });
    assert.equal(recovered.outcome, 'cleared_orphan_slot');
    assert.equal(recovered.skippedVersion, 10);
    assert.equal(recovered.series.nextVersionNumber, 11);
    assert.equal(recovered.series.allocationState, 'ready');
  } finally {
    try {
      if (mongoose.connection.readyState === 1) {
        await cleanModule5Collections();
      }
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  }
});

test('Operation fencing, expired-lease rejection before recovery, stale promotions, stale releases, archive rollback, and canonical audit validation work deterministically', async () => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);

  try {
    await cleanModule5Collections();
    await Promise.all([
      AiAgent.syncIndexes(),
      AiAgentVersion.syncIndexes(),
      KnowledgeBase.syncIndexes(),
      KnowledgeSeries.syncIndexes(),
      OperationIdempotency.syncIndexes(),
      OperationCommitLedger.syncIndexes(),
      AuditLog.syncIndexes(),
    ]);

    const series = await KnowledgeSeries.create({
      slug: 'python-data-science',
      title: 'Python & Data Science',
      type: 'course',
      language: 'en',
      nextVersionNumber: 3,
      allocationState: 'ready',
    });

    const k1 = await KnowledgeBase.create({
      seriesId: series._id,
      version: 1,
      type: 'course',
      title: 'Python Foundations',
      content: 'Core Python, data structures and OOP fundamentals.',
      language: 'en',
      status: 'approved',
      approvedAt: new Date(),
    });

    const k2 = await KnowledgeBase.create({
      seriesId: series._id,
      version: 2,
      type: 'course',
      title: 'Data Analytics Track',
      content: 'Pandas, SQL and visualization modules.',
      language: 'en',
      status: 'approved',
      approvedAt: new Date(),
    });

    const agent = await AiAgent.create({
      ...sampleAgentPayload({
        linkedKnowledgeVersions: [
          {
            knowledgeBaseId: k1._id,
            seriesId: series._id,
            version: 1,
            type: 'course',
            title: k1.title,
            language: k1.language,
          },
          {
            knowledgeBaseId: k2._id,
            seriesId: series._id,
            version: 2,
            type: 'course',
            title: k2.title,
            language: k2.language,
          },
        ],
      }),
    });

    // -----------------------------------------------------------------------
    // Case A: Expired worker lease attempting final completion BEFORE Recovery runs
    // -----------------------------------------------------------------------
    const opA = createOperationId('act');
    const ownerA = createOwnerToken();
    const t0 = new Date(Date.now() - 60000);
    const payloadHashA = computePayloadHash({ agentId: String(agent._id), action: 'AGENT_ACTIVATED' });
    const snapshotA = buildAgentConfigSnapshot(agent, { version: 1, status: 'active' });
    const snapshotHashA = computeAgentSnapshotHash(snapshotA);

    const ownedA = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      expectedStatuses: ['draft'],
      action: 'AGENT_ACTIVATED',
      operationId: opA,
      ownerToken: ownerA,
      leaseMs: 1000, // expired 59s ago!
      expectedPayloadHash: payloadHashA,
      expectedSnapshotHash: snapshotHashA,
      initialCheckpoint: 'finalizing',
      targetStatus: 'active',
      targetVersion: 1,
      targetKnowledgeVersionIds: sortKnowledgeIdsDeterministically([k1._id, k2._id]),
      now: t0,
    });
    assert.equal(ownedA.operationFence, 1);

    // Valid lease check: unexpired cannot be preempted (test with t0 + 500ms)
    await assert.rejects(
      () =>
        takeoverExpiredOperation({
          Model: AiAgent,
          entityId: agent._id,
          now: new Date(t0.getTime() + 500),
        }),
      (err) => err && err.code === 'LEASE_STILL_ACTIVE'
    );

    // Expired worker tries final atomic completion BEFORE Recovery runs -> MUST fail cleanly!
    await assert.rejects(
      () =>
        finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agent._id,
          fenceToken: 1,
          operationId: opA,
          ownerToken: ownerA,
          expectedCheckpoint: 'finalizing',
          expectedPayloadHash: payloadHashA,
          expectedSnapshotHash: snapshotHashA,
          action: 'AGENT_ACTIVATED',
          setFields: { status: 'active', isOperational: true, activeVersion: 1 },
          now: new Date(),
        }),
      (err) => err && err.code === 'FINAL_COMPLETION_REJECTED'
    );

    const stillUnsynced = await AiAgent.findById(agent._id).lean();
    assert.equal(stillUnsynced.syncStatus, 'finalizing');
    assert.equal(stillUnsynced.isOperational, false);
    assert.equal(stillUnsynced.lastCompletedOperation, null);

    // -----------------------------------------------------------------------
    // Case B: Recovery takeover, Stale Promotion, Stale Release, Late Audit Insertion & Secondary Drift
    // -----------------------------------------------------------------------
    const recNow = new Date();
    const ownerRec = createOwnerToken();
    const recAgent = await takeoverExpiredOperation({
      Model: AiAgent,
      entityId: agent._id,
      newOwnerToken: ownerRec,
      leaseMs: 30000,
      recoveryCheckpoint: 'promoting_references',
      now: recNow,
    });
    const recFence = recAgent.operationFence;
    assert.equal(recFence, 2);

    // Lease renewal works for active Recovery owner, rejected for stale Worker A
    await assert.rejects(
      () =>
        renewEntityOperationLease({
          Model: AiAgent,
          entityId: agent._id,
          operationId: opA,
          fenceToken: 1,
          ownerToken: ownerA,
          now: recNow,
        }),
      (err) => err && err.code === 'OPERATION_FENCED_OUT'
    );
    await renewEntityOperationLease({
      Model: AiAgent,
      entityId: agent._id,
      operationId: opA,
      fenceToken: recFence,
      ownerToken: ownerRec,
      leaseMs: 30000,
      now: recNow,
    });

    // Reserve K1, K2 for Recovery (and test stale promotion rejection + stale release reconstruction)
    await reserveKnowledgeVersions({
      KnowledgeBaseModel: KnowledgeBase,
      knowledgeBaseIds: [k2._id, k1._id],
      agentId: agent._id,
      operationId: opA,
      fenceToken: recFence,
      leaseExpiresAt: new Date(recNow.getTime() + 30000),
      now: recNow,
    });

    // Archival blocked while pendingReservations exist
    const k1BeforePromo = await KnowledgeBase.findById(k1._id).lean();
    const archiveCheck = canArchiveKnowledgeVersion(k1BeforePromo);
    assert.equal(archiveCheck.allowed, false);
    assert.equal(archiveCheck.code, 'KNOWLEDGE_HAS_PENDING_RESERVATION');

    // Old worker A (F_orig = 1) attempts to promote Recovery's reservation -> blocked!
    await assert.rejects(
      () =>
        promoteKnowledgeReservation({
          KnowledgeBaseModel: KnowledgeBase,
          knowledgeBaseId: k1._id,
          agentId: agent._id,
          agentVersion: 1,
          operationId: opA,
          fenceToken: 1,
          now: recNow,
        }),
      (err) => err && err.code === 'KNOWLEDGE_PROMOTION_FENCED_OUT'
    );

    // Simulate stale Worker A having promoted K2 with F_orig=1 earlier AND then releasing K2 with F_orig=1 during Recovery
    await KnowledgeBase.updateOne(
      { _id: k2._id },
      {
        $push: {
          activeAgentRefs: {
            agentId: String(agent._id),
            agentVersion: 1,
            operationId: opA,
            fenceToken: 1,
            activatedAt: t0,
          },
        },
      }
    );
    const releaseStale = await releaseActiveAgentRef({
      KnowledgeBaseModel: KnowledgeBase,
      knowledgeBaseId: k2._id,
      agentId: agent._id,
      operationId: opA,
      fenceToken: 1,
    });
    assert.equal(releaseStale.modifiedCount, 1);

    // Reconcile strictly from durable pendingOperation.targetKnowledgeVersionIds -> reconstructs K2 & promotes K1 to F_rec!
    const reconciled = await reconcileKnowledgeRefsDuringRecovery({
      KnowledgeBaseModel: KnowledgeBase,
      agentId: agent._id,
      agentVersion: 1,
      targetKnowledgeVersionIds: recAgent.pendingOperation.targetKnowledgeVersionIds,
      operationId: opA,
      recoveryFenceToken: recFence,
      now: recNow,
    });
    assert.equal(reconciled.ok, true);

    const k2Reconciled = await KnowledgeBase.findById(k2._id).lean();
    assert.equal(k2Reconciled.activeAgentRefs.length, 1);
    assert.equal(k2Reconciled.activeAgentRefs[0].fenceToken, recFence);

    // Stale release with F_orig cannot touch F_rec's activeAgentRef
    const staleReleaseRec = await releaseActiveAgentRef({
      KnowledgeBaseModel: KnowledgeBase,
      knowledgeBaseId: k2._id,
      agentId: agent._id,
      operationId: opA,
      fenceToken: 1,
    });
    assert.equal(staleReleaseRec.modifiedCount, 0);

    // Snapshot staging: stale Worker A blocked, Recovery commits cleanly even if a stale staged row existed
    await assert.rejects(
      () =>
        stageAgentVersionSnapshot({
          AiAgentModel: AiAgent,
          AiAgentVersionModel: AiAgentVersion,
          agentDoc: recAgent,
          version: 1,
          targetStatus: 'active',
          operationId: opA,
          fenceToken: 1,
          ownerToken: ownerA,
          now: recNow,
        }),
      (err) => err && err.code === 'OPERATION_FENCED_OUT'
    );

    // Simulate a prior stale staged doc from F_orig before ownership loss
    await AiAgentVersion.create({
      agentId: agent._id,
      version: 1,
      operationId: opA,
      fenceToken: 1,
      commitState: 'staged',
      snapshotHash: snapshotHashA,
      configSnapshot: snapshotA,
    });

    const stagedRec = await stageAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentDoc: recAgent,
      version: 1,
      targetStatus: 'active',
      operationId: opA,
      fenceToken: recFence,
      ownerToken: ownerRec,
      now: recNow,
    });
    assert.equal(stagedRec.fenceToken, recFence);

    // Advance checkpoint and commit canonical completion on AiAgent (sole canonical authority)
    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agent._id,
      fenceToken: recFence,
      operationId: opA,
      ownerToken: ownerRec,
      fromCheckpoint: 'promoting_references',
      toCheckpoint: 'finalizing',
      now: recNow,
    });

    const finalAgent = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agent._id,
      fenceToken: recFence,
      operationId: opA,
      ownerToken: ownerRec,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: payloadHashA,
      expectedSnapshotHash: snapshotHashA,
      action: 'AGENT_ACTIVATED',
      setFields: {
        status: 'active',
        isOperational: true,
        activeVersion: 1,
        activatedAt: recNow,
      },
      now: recNow,
    });
    assert.equal(finalAgent.syncStatus, 'synced');
    assert.equal(finalAgent.isOperational, true);
    assert.equal(finalAgent.lastCompletedOperation.fenceToken, recFence);

    // Commit snapshot with INTENTIONALLY contradictory/stale secondary historicalAuditRef to test canonical authority isolation
    const committedVer = await commitAgentVersionSnapshot({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId: agent._id,
      version: 1,
      operationId: opA,
      fenceToken: recFence,
      ownerToken: ownerRec,
      snapshotHash: snapshotHashA,
      allowPostCanonicalCommit: true,
      historicalAuditRef: {
        operationId: opA,
        action: 'AGENT_ACTIVATED',
        fenceToken: 1, // wrong stale fence stored on secondary AiAgentVersion
        payloadHash: payloadHashA,
        recordedAt: recNow,
      },
      now: recNow,
    });
    assert.equal(committedVer.commitState, 'committed');

    // Stage and finalize authoritative AuditLog for F_rec
    await stageFencedAuditLog({
      action: 'AGENT_ACTIVATED',
      resourceType: 'ai_agent',
      resourceId: agent._id,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: opA,
      fenceToken: recFence,
      payloadHash: payloadHashA,
    });
    await finalizeFencedAuditState({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerId: agent._id,
      operationId: opA,
      action: 'AGENT_ACTIVATED',
      fenceToken: recFence,
      payloadHash: payloadHashA,
      now: recNow,
    });

    // Late stale Worker A inserts F_orig AuditLog AFTER Recovery finished & cannot promote it!
    await stageFencedAuditLog({
      action: 'AGENT_ACTIVATED',
      resourceType: 'ai_agent',
      resourceId: agent._id,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: opA,
      fenceToken: 1,
      payloadHash: payloadHashA,
    });
    await assert.rejects(
      () =>
        finalizeFencedAuditState({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerId: agent._id,
          operationId: opA,
          action: 'AGENT_ACTIVATED',
          fenceToken: 1,
          payloadHash: payloadHashA,
          now: recNow,
        }),
      (err) => err && err.code === 'AUDIT_NOT_CANONICALLY_COMMITTED'
    );

    // Legacy Module 1-4 audit log compatibility
    await recordAuditLog({
      action: 'LOGIN_SUCCESS',
      resourceType: 'auth',
      resourceId: 'user-1',
      status: 'success',
    });

    const allLogs = await AuditLog.find({}).sort({ createdAt: 1 }).lean();
    const resolved = await resolveAuditLogsAuthority(allLogs, {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
    });

    const authRec = resolved.find((l) => l.operationId === opA && l.fenceToken === recFence);
    const staleOrig = resolved.find((l) => l.operationId === opA && l.fenceToken === 1);
    const legacy = resolved.find((l) => l.action === 'LOGIN_SUCCESS');

    assert.equal(authRec.effectiveAuthority, 'authoritative');
    assert.equal(staleOrig.effectiveAuthority, 'superseded_or_stale');
    assert.equal(legacy.effectiveAuthority, 'legacy');

    // Secondary reconciliation repairs missing AND contradictory AiAgentVersion.historicalAuditRef from canonical AiAgent
    await AiAgentVersion.updateOne({ _id: committedVer._id }, { $set: { historicalAuditRef: null } });
    const resolvedWithNullSecondary = await resolveAuditLogsAuthority([authRec], {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
    });
    assert.equal(resolvedWithNullSecondary[0].effectiveAuthority, 'authoritative');

    const repairResult = await reconcileSecondaryVersionAuditRefs({
      AiAgentModel: AiAgent,
      AiAgentVersionModel: AiAgentVersion,
      agentId: agent._id,
    });
    assert.equal(repairResult.repairedCount, 1);
    const repairedVer = await AiAgentVersion.findById(committedVer._id).lean();
    assert.equal(repairedVer.historicalAuditRef.fenceToken, recFence);

    // Mismatched hash / wrong checkpoint rejected on final completion
    const badOp = createOperationId('bad');
    const badOwner = createOwnerToken();
    const badOwned = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      action: 'AGENT_UPDATED',
      operationId: badOp,
      ownerToken: badOwner,
      expectedPayloadHash: computePayloadHash({ v: 'expected' }),
      initialCheckpoint: 'updating_entity',
    });
    await assert.rejects(
      () =>
        finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agent._id,
          fenceToken: badOwned.operationFence,
          operationId: badOp,
          ownerToken: badOwner,
          expectedCheckpoint: 'finalizing', // wrong checkpoint
          expectedPayloadHash: computePayloadHash({ v: 'expected' }),
          action: 'AGENT_UPDATED',
        }),
      (err) => err && err.code === 'FINAL_COMPLETION_REJECTED'
    );
    await assert.rejects(
      () =>
        finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agent._id,
          fenceToken: badOwned.operationFence,
          operationId: badOp,
          ownerToken: badOwner,
          expectedCheckpoint: 'updating_entity',
          expectedPayloadHash: computePayloadHash({ v: 'wrong-hash' }),
          action: 'AGENT_UPDATED',
        }),
      (err) => err && err.code === 'FINAL_COMPLETION_REJECTED'
    );
    await advanceEntityCheckpoint({
      Model: AiAgent,
      entityId: agent._id,
      fenceToken: badOwned.operationFence,
      operationId: badOp,
      ownerToken: badOwner,
      fromCheckpoint: 'updating_entity',
      toCheckpoint: 'finalizing',
    });
    await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agent._id,
      fenceToken: badOwned.operationFence,
      operationId: badOp,
      ownerToken: badOwner,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: computePayloadHash({ v: 'expected' }),
      action: 'AGENT_UPDATED',
      setFields: { status: 'active', isOperational: true },
    });

    // -----------------------------------------------------------------------
    // Case C: Archive Race during Recovery triggers complete Rollback (no partial operational state)
    // -----------------------------------------------------------------------
    const kArchived = await KnowledgeBase.create({
      seriesId: series._id,
      version: 3,
      type: 'course',
      title: 'Archived Elective',
      content: 'Archived module should prevent operational partial recovery.',
      language: 'en',
      status: 'archived',
      archivedAt: new Date(),
    });

    const opArchiveRace = createOperationId('upd');
    await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      expectedStatuses: ['active'],
      action: 'AGENT_UPDATED',
      operationId: opArchiveRace,
      ownerToken: createOwnerToken(),
      leaseMs: 10,
      expectedPayloadHash: computePayloadHash({ target: 'v3' }),
      initialCheckpoint: 'promoting_references',
      targetKnowledgeVersionIds: sortKnowledgeIdsDeterministically([k1._id, kArchived._id]),
      previousKnowledgeVersionIds: sortKnowledgeIdsDeterministically([k1._id, k2._id]),
      now: new Date(Date.now() - 5000),
    });

    const recRaceAgent = await takeoverExpiredOperation({
      Model: AiAgent,
      entityId: agent._id,
      newOwnerToken: createOwnerToken(),
      recoveryCheckpoint: 'promoting_references',
      now: new Date(),
    });

    const raceRecon = await reconcileKnowledgeRefsDuringRecovery({
      KnowledgeBaseModel: KnowledgeBase,
      agentId: agent._id,
      agentVersion: 2,
      targetKnowledgeVersionIds: recRaceAgent.pendingOperation.targetKnowledgeVersionIds,
      previousKnowledgeVersionIds: recRaceAgent.pendingOperation.previousKnowledgeVersionIds,
      operationId: opArchiveRace,
      recoveryFenceToken: recRaceAgent.operationFence,
      now: new Date(),
    });
    assert.equal(raceRecon.ok, false);
    assert.equal(raceRecon.code, 'TARGET_KNOWLEDGE_UNAVAILABLE');

    const rbResult = await rollbackKnowledgeRefsAndReservations({
      KnowledgeBaseModel: KnowledgeBase,
      agentId: agent._id,
      targetKnowledgeVersionIds: recRaceAgent.pendingOperation.targetKnowledgeVersionIds,
      previousKnowledgeVersionIds: recRaceAgent.pendingOperation.previousKnowledgeVersionIds,
      previousStatus: 'active',
      previousVersion: 1,
      rollbackOperationId: opArchiveRace,
      rollbackFenceToken: recRaceAgent.operationFence,
      now: new Date(),
    });
    assert.equal(rbResult.restoredPreviousActive, true);

    // -----------------------------------------------------------------------
    // Case D: Durable OperationCommitLedger & Historical Audit Retention (> 25 operations, no TTL, recovery)
    // -----------------------------------------------------------------------
    const ledgerIndexes = await OperationCommitLedger.collection.indexes();
    assert.ok(ledgerIndexes.some((idx) => idx.key.operationId === 1 && idx.unique === true));
    assert.ok(ledgerIndexes.some((idx) => idx.key.auditIdempotencyKey === 1 && idx.unique === true));
    assert.equal(
      ledgerIndexes.some((idx) => typeof idx.expireAfterSeconds === 'number'),
      false,
      'OperationCommitLedger must never use a TTL index.'
    );

    await AiAgent.updateOne(
      { _id: agent._id },
      { $set: { syncStatus: 'synced', pendingOperation: null, status: 'active' } }
    );

    const loopOpIds = [];
    for (let i = 0; i < 30; i += 1) {
      const loopOp = `op_bounded_${i}`;
      loopOpIds.push(loopOp);
      const loopOwner = createOwnerToken();
      const loopHash = computePayloadHash({ step: i });
      const loopIdemKey = `bounded-idem-key-${i}`;
      const acqIdem = await acquireGlobalOperationIdempotency({
        OperationIdempotencyModel: OperationIdempotency,
        idempotencyKey: loopIdemKey,
        scope: 'ai_agent:update',
        payloadHash: loopHash,
        operationId: loopOp,
        ownerToken: loopOwner,
        targetResourceType: 'ai_agent',
        targetResourceId: agent._id,
      });

      const loopOwned = await acquireEntityOperationOwnership({
        Model: AiAgent,
        entityId: agent._id,
        action: 'AGENT_UPDATED',
        operationId: loopOp,
        ownerToken: loopOwner,
        expectedPayloadHash: loopHash,
        initialCheckpoint: 'finalizing',
        now: new Date(),
      });

      await stageFencedAuditLog({
        action: 'AGENT_UPDATED',
        resourceType: 'ai_agent',
        resourceId: agent._id,
        canonicalOwnerType: 'ai_agent',
        canonicalOwnerId: agent._id,
        operationId: loopOp,
        fenceToken: loopOwned.operationFence,
        payloadHash: loopHash,
      });

      // Inject a synthetic interrupted ledger write on the final step (29) before running recovery reconciliation
      const simulateInterruptedLedger = i === 29;
      await finalizeCanonicalCompletion({
        Model: AiAgent,
        entityId: agent._id,
        fenceToken: loopOwned.operationFence,
        operationId: loopOp,
        ownerToken: loopOwner,
        expectedCheckpoint: 'finalizing',
        expectedPayloadHash: loopHash,
        action: 'AGENT_UPDATED',
        setFields: { status: 'active', isOperational: true },
        skipCommitLedger: simulateInterruptedLedger,
        now: new Date(),
      });

      await completeIdempotencyRecord({
        OperationIdempotencyModel: OperationIdempotency,
        idempotencyKey: loopIdemKey,
        ownerToken: acqIdem.record.ownerToken,
        fenceToken: acqIdem.record.fenceToken,
        responseStatusCode: 200,
      });
    }

    // Recent activity stays bounded at 25 entries
    const boundedAgent = await AiAgent.findById(agent._id).lean();
    assert.equal(boundedAgent.recentCommittedAudits.length, MAX_RECENT_COMMITTED_AUDITS);
    assert.equal(boundedAgent.lastCompletedOperation.operationId, 'op_bounded_29');

    // Step 29 had an interrupted ledger write; recovery reconciles its pendingLedgerOutbox cleanly without duplicates
    const missingBeforeRecovery = await OperationCommitLedger.findOne({
      operationId: 'op_bounded_29',
    }).lean();
    assert.equal(missingBeforeRecovery, null);

    const ledgerRecovery = await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(ledgerRecovery.reconciledCount, 1);

    const recoveredStep29 = await OperationCommitLedger.findOne({
      operationId: 'op_bounded_29',
    }).lean();
    assert.ok(recoveredStep29);
    assert.equal(recoveredStep29.recordedByRecovery, true);

    // Retry reconciliation and retry recording a completed operation -> idempotent, zero duplicate records
    const retryRecon = await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(retryRecon.reconciledCount, 0);

    const retryOp0 = await recordOperationCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: 'op_bounded_29',
      action: 'AGENT_UPDATED',
      fenceToken: boundedAgent.lastCompletedOperation.fenceToken,
      payloadHash: computePayloadHash({ step: 29 }),
    });
    assert.equal(retryOp0.created, false);
    assert.equal(
      await OperationCommitLedger.countDocuments({ operationId: 'op_bounded_29' }),
      1
    );

    // Simulate OperationIdempotency 7-day TTL purge -> historical commit ledger & audit authority unaffected!
    await OperationIdempotency.deleteMany({});
    assert.equal(await OperationIdempotency.countDocuments({}), 0);

    // Even after op_bounded_0..op_bounded_4 rotated out of recentCommittedAudits AND OperationIdempotency purged,
    // ALL 30 historical AuditLogs validate as 'authoritative' via OperationCommitLedger!
    const allLoopAuditLogs = await AuditLog.find({
      operationId: { $in: loopOpIds },
    }).lean();
    assert.equal(allLoopAuditLogs.length, 30);

    const resolvedLoopAudits = await resolveAuditLogsAuthority(allLoopAuditLogs, {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      OperationCommitLedgerModel: OperationCommitLedger,
    });
    assert.equal(
      resolvedLoopAudits.filter((l) => l.effectiveAuthority === 'authoritative').length,
      30
    );
    // Verify evicted op_bounded_0 explicitly resolved from OperationCommitLedger
    const resolvedOp0 = resolvedLoopAudits.find((l) => l.operationId === 'op_bounded_0');
    assert.equal(resolvedOp0.authoritySource, 'commit_ledger');

    // Stale generation AuditLog for evicted op_bounded_0 must still be classified as superseded_or_stale
    const staleOldOpLog = await stageFencedAuditLog({
      action: 'AGENT_UPDATED',
      resourceType: 'ai_agent',
      resourceId: agent._id,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: 'op_bounded_0',
      fenceToken: 1, // wrong older fence
      payloadHash: computePayloadHash({ step: 0 }),
    });
    const [resolvedStaleOld] = await resolveAuditLogsAuthority([staleOldOpLog.toObject()], {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      OperationCommitLedgerModel: OperationCommitLedger,
    });
    assert.equal(resolvedStaleOld.effectiveAuthority, 'superseded_or_stale');

    // Stale generation cannot write an authoritative commit ledger record (service guard + unique index)
    await assert.rejects(
      () =>
        recordOperationCommitLedger({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agent._id,
          operationId: 'op_bounded_0',
          action: 'AGENT_UPDATED',
          fenceToken: 1,
          payloadHash: computePayloadHash({ step: 0 }),
        }),
      (err) => err && err.code === 'COMMIT_NOT_CANONICALLY_AUTHORIZED'
    );
    await assert.rejects(
      () =>
        OperationCommitLedger.create({
          operationId: 'op_bounded_0',
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: String(agent._id),
          action: 'AGENT_UPDATED',
          fenceToken: 1,
          payloadHash: computePayloadHash({ step: 0 }),
          auditIdempotencyKey: 'op_bounded_0:AGENT_UPDATED:1',
          completedAt: new Date(),
        }),
      (err) => err && err.code === 11000
    );
    assert.equal(
      resolvedLoopAudits.find((l) => l.operationId === 'op_bounded_29').authoritySource,
      'canonical_owner_and_ledger'
    );

    // Incomplete/pending operation must NEVER be falsely written to OperationCommitLedger by recovery
    const opInProgress = createOperationId('inprog');
    const ownerInProgress = createOwnerToken();
    const inProgressOwned = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      action: 'AGENT_UPDATED',
      operationId: opInProgress,
      ownerToken: ownerInProgress,
      expectedPayloadHash: computePayloadHash({ step: 'in-progress' }),
      initialCheckpoint: 'finalizing',
      now: new Date(),
    });
    await assert.rejects(
      () =>
        recordOperationCommitLedger({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agent._id,
          operationId: opInProgress,
          action: 'AGENT_UPDATED',
          fenceToken: inProgressOwned.operationFence,
          payloadHash: computePayloadHash({ step: 'in-progress' }),
        }),
      (err) => err && err.code === 'COMMIT_NOT_CANONICALLY_AUTHORIZED'
    );
    await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(
      await OperationCommitLedger.findOne({ operationId: opInProgress }).lean(),
      null
    );
  } finally {
    try {
      if (mongoose.connection.readyState === 1) {
        await cleanModule5Collections();
      }
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  }
});

test('Pending ledger outbox prevents eviction loss across crash + 26+ subsequent operations and enforces verification before clear', async () => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);

  try {
    await cleanModule5Collections();
    await Promise.all([
      AiAgent.syncIndexes(),
      OperationCommitLedger.syncIndexes(),
      AuditLog.syncIndexes(),
    ]);

    const agentIndexes = await AiAgent.collection.indexes();
    assert.ok(
      agentIndexes.some((idx) => idx.key['pendingLedgerOutbox.operationId'] === 1),
      'AiAgent should have partial index on pendingLedgerOutbox.operationId'
    );

    const agent = await AiAgent.create({
      ...sampleAgentPayload(),
      status: 'active',
      syncStatus: 'synced',
      isOperational: false,
      activeVersion: 1,
    });

    // 1. Complete Operation A canonically, simulating crash immediately BEFORE ledger persistence
    const opA = createOperationId('op_crash_a');
    const ownerA = createOwnerToken();
    const hashA = computePayloadHash({ op: 'A', change: 'greeting' });
    const ownedA = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      action: 'AGENT_UPDATED',
      operationId: opA,
      ownerToken: ownerA,
      expectedPayloadHash: hashA,
      initialCheckpoint: 'finalizing',
      now: new Date(),
    });
    const fenceA = ownedA.operationFence;

    await stageFencedAuditLog({
      action: 'AGENT_UPDATED',
      resourceType: 'ai_agent',
      resourceId: agent._id,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: opA,
      fenceToken: fenceA,
      payloadHash: hashA,
    });

    const afterCrash = await finalizeCanonicalCompletion({
      Model: AiAgent,
      entityId: agent._id,
      fenceToken: fenceA,
      operationId: opA,
      ownerToken: ownerA,
      expectedCheckpoint: 'finalizing',
      expectedPayloadHash: hashA,
      action: 'AGENT_UPDATED',
      skipCommitLedger: true, // crash right after canonical owner update!
      now: new Date(),
    });

    assert.equal(afterCrash.syncStatus, 'synced');
    assert.ok(afterCrash.pendingLedgerOutbox);
    assert.equal(afterCrash.pendingLedgerOutbox.operationId, opA);
    assert.equal(await OperationCommitLedger.findOne({ operationId: opA }).lean(), null);

    // 2 & 3. After restart, subsequent Operation B is blocked and cannot overwrite pendingLedgerOutbox
    const opB = createOperationId('op_b');
    const hashB = computePayloadHash({ op: 'B' });
    await assert.rejects(
      () =>
        acquireEntityOperationOwnership({
          Model: AiAgent,
          entityId: agent._id,
          action: 'AGENT_UPDATED',
          operationId: opB,
          ownerToken: createOwnerToken(),
          expectedPayloadHash: hashB,
          initialCheckpoint: 'finalizing',
          now: new Date(),
        }),
      (err) => err && err.code === 'PENDING_LEDGER_CHECKPOINT_EXISTS'
    );

    const checkPreserved = await AiAgent.findById(agent._id).lean();
    assert.equal(checkPreserved.pendingLedgerOutbox.operationId, opA);
    assert.equal(checkPreserved.pendingLedgerOutbox.payloadHash, hashA);

    // 7. Stale generation cannot create or replace the pending ledger checkpoint
    await assert.rejects(
      () =>
        finalizeCanonicalCompletion({
          Model: AiAgent,
          entityId: agent._id,
          fenceToken: fenceA - 1, // stale fence
          operationId: opB,
          ownerToken: ownerA,
          expectedCheckpoint: 'finalizing',
          expectedPayloadHash: hashB,
          action: 'AGENT_UPDATED',
          skipCommitLedger: true,
          now: new Date(),
        }),
      (err) => err && err.code === 'FINAL_COMPLETION_REJECTED'
    );

    // 4a. If post-write verification fails (e.g. missing/corrupt ledger read), pendingLedgerOutbox MUST NOT be cleared!
    const failingVerificationLedgerModel = {
      async create() {
        return { _id: 'fake' };
      },
      findOne() {
        return {
          lean: async () => null, // simulate failed verification read
        };
      },
    };
    await assert.rejects(
      () =>
        flushPendingLedgerOutbox({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agent._id,
          recordedByRecovery: true,
          OperationCommitLedgerModel: failingVerificationLedgerModel,
        }),
      (err) => err && err.code === 'LEDGER_VERIFICATION_FAILED'
    );
    const notClearedAfterFailedVerify = await AiAgent.findById(agent._id).lean();
    assert.ok(notClearedAfterFailedVerify.pendingLedgerOutbox);
    assert.equal(notClearedAfterFailedVerify.pendingLedgerOutbox.operationId, opA);

    // 4b. Real recovery persists Operation A, verifies all 7 fields, and clears pendingLedgerOutbox
    const recoveredA = await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(recoveredA.reconciledCount, 1);
    assert.equal(recoveredA.outboxStatus, 'flushed');

    const ledgerA = await OperationCommitLedger.findOne({ operationId: opA }).lean();
    assert.ok(ledgerA);
    assert.equal(ledgerA.operationId, opA);
    assert.equal(ledgerA.canonicalOwnerType, 'ai_agent');
    assert.equal(ledgerA.canonicalOwnerId, String(agent._id));
    assert.equal(ledgerA.action, 'AGENT_UPDATED');
    assert.equal(ledgerA.fenceToken, fenceA);
    assert.equal(ledgerA.payloadHash, hashA);
    assert.equal(ledgerA.auditIdempotencyKey, `${opA}:AGENT_UPDATED:${fenceA}`);
    assert.equal(ledgerA.recordedByRecovery, true);

    const clearedAfterRecovery = await AiAgent.findById(agent._id).lean();
    assert.equal(clearedAfterRecovery.pendingLedgerOutbox, null);

    // 5. Retrying recovery / ledger persistence multiple times remains idempotent with zero duplicates
    const retry1 = await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(retry1.outboxStatus, 'already_clear');
    assert.equal(retry1.reconciledCount, 0);

    const retryDirect = await recordOperationCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
      operationId: opA,
      action: 'AGENT_UPDATED',
      fenceToken: fenceA,
      payloadHash: hashA,
    });
    assert.equal(retryDirect.created, false);
    assert.equal(await OperationCommitLedger.countDocuments({ operationId: opA }), 1);

    // 6. Now complete 26+ subsequent operations, evicting opA from recentCommittedAudits
    for (let i = 0; i < 27; i += 1) {
      const subOp = `op_after_recovery_${i}`;
      const subOwner = createOwnerToken();
      const subHash = computePayloadHash({ after: i });
      const subOwned = await acquireEntityOperationOwnership({
        Model: AiAgent,
        entityId: agent._id,
        action: 'AGENT_UPDATED',
        operationId: subOp,
        ownerToken: subOwner,
        expectedPayloadHash: subHash,
        initialCheckpoint: 'finalizing',
        now: new Date(),
      });
      await finalizeCanonicalCompletion({
        Model: AiAgent,
        entityId: agent._id,
        fenceToken: subOwned.operationFence,
        operationId: subOp,
        ownerToken: subOwner,
        expectedCheckpoint: 'finalizing',
        expectedPayloadHash: subHash,
        action: 'AGENT_UPDATED',
        now: new Date(),
      });
    }

    const after27 = await AiAgent.findById(agent._id).lean();
    assert.equal(after27.recentCommittedAudits.length, MAX_RECENT_COMMITTED_AUDITS);
    assert.equal(
      after27.recentCommittedAudits.some((c) => c.operationId === opA),
      false,
      'Operation A should be evicted from bounded recentCommittedAudits'
    );

    const logOpA = await AuditLog.findOne({ operationId: opA }).lean();
    const [resolvedOpA] = await resolveAuditLogsAuthority([logOpA], {
      AiAgentModel: AiAgent,
      KnowledgeSeriesModel: KnowledgeSeries,
      KnowledgeBaseModel: KnowledgeBase,
      OperationCommitLedgerModel: OperationCommitLedger,
    });
    assert.equal(resolvedOpA.effectiveAuthority, 'authoritative');
    assert.equal(resolvedOpA.authoritySource, 'commit_ledger');

    // 8. Incomplete/pending operation never creates a completed ledger record
    const opIncomplete = createOperationId('op_incomplete');
    const ownerIncomplete = createOwnerToken();
    const ownedIncomplete = await acquireEntityOperationOwnership({
      Model: AiAgent,
      entityId: agent._id,
      action: 'AGENT_UPDATED',
      operationId: opIncomplete,
      ownerToken: ownerIncomplete,
      expectedPayloadHash: computePayloadHash({ op: 'incomplete' }),
      initialCheckpoint: 'finalizing',
      now: new Date(),
    });
    await assert.rejects(
      () =>
        recordOperationCommitLedger({
          canonicalOwnerModel: AiAgent,
          canonicalOwnerType: 'ai_agent',
          canonicalOwnerId: agent._id,
          operationId: opIncomplete,
          action: 'AGENT_UPDATED',
          fenceToken: ownedIncomplete.operationFence,
          payloadHash: computePayloadHash({ op: 'incomplete' }),
        }),
      (err) => err && err.code === 'COMMIT_NOT_CANONICALLY_AUTHORIZED'
    );
    await reconcileCanonicalCommitLedger({
      canonicalOwnerModel: AiAgent,
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: agent._id,
    });
    assert.equal(await OperationCommitLedger.findOne({ operationId: opIncomplete }).lean(), null);
  } finally {
    try {
      if (mongoose.connection.readyState === 1) {
        await cleanModule5Collections();
      }
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  }
});
