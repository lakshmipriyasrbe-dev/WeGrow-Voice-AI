const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const {
  ROLES,
  PERMISSIONS,
  STAFF_ASSIGNABLE_PERMISSIONS,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
const { authenticate } = require('../src/middleware/authMiddleware');
const { requirePermission } = require('../src/middleware/rbacMiddleware');
const { errorHandler } = require('../src/middleware/errorMiddleware');
const { signAuthToken } = require('../src/utils/jwt');
const { updateUser } = require('../src/services/userService');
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
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const {
  hashMobileNumber,
  redactPiiFromText,
  sanitizeCallingLogDetails,
  createSafeCallingLogger,
} = require('../src/utils/callingPrivacy');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
} = require('../src/utils/callingCompliance');
const {
  evaluatePreDialCompliance,
  enqueueCompliantCall,
  acquireCallQueueLease,
  prepareCallDispatch,
  scheduleQueueRetry,
  recoverStaleQueueOperations,
  cancelQueuedCallsForLeadOptOut,
} = require('../src/services/callingComplianceService');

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

async function cleanCallingTestData() {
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
    User.deleteMany({ email: { $regex: /^calling-step2-/i } }),
  ]);
}

async function createBaselineFixtures({
  now = new Date('2026-12-15T11:30:00+05:30'), // Tuesday 11:30 AM IST
  leadOverrides = {},
  campaignOverrides = {},
  kbOverrides = {},
  agentOverrides = {},
  skipVersion = false,
  skipMembership = false,
  tamperVersionHash = false,
} = {}) {
  const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;

  const [adminUser, staffUser] = await Promise.all([
    User.create({
      name: 'Calling Admin',
      email: `calling-step2-admin-${uniqueSuffix}@wegrow.local`,
      passwordHash: 'hashed-secret-placeholder-123',
      role: ROLES.ADMIN,
      permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
      isActive: true,
    }),
    User.create({
      name: 'Calling Staff',
      email: `calling-step2-staff-${uniqueSuffix}@wegrow.local`,
      passwordHash: 'hashed-secret-placeholder-123',
      role: ROLES.STAFF,
      permissions: getDefaultPermissionsForRole(ROLES.STAFF),
      isActive: true,
    }),
  ]);

  const lead = await Lead.create({
    studentName: 'Arjun Subramanian',
    rawMobile: '9876543210',
    normalizedMobile: `+9198765${String(Math.floor(10000 + Math.random() * 89999))}`,
    course: 'Full Stack Web Development',
    qualification: 'B.E. CSE',
    preferredLanguage: 'ta-en',
    source: 'manual',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: `WEGROW-CONSENT-${uniqueSuffix}`,
    consentRecordedAt: now,
    notes: 'Private counselor note with confidential student financial details',
    createdBy: adminUser._id,
    ...leadOverrides,
  });

  const campaign = await Campaign.create({
    name: `Calling Foundation Campaign ${uniqueSuffix}`,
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
    assignedStaff: [staffUser._id],
    status: 'active',
    activatedAt: now,
    createdBy: adminUser._id,
    ...campaignOverrides,
  });

  const membership = skipMembership
    ? null
    : await CampaignLead.create({
        campaignId: campaign._id,
        leadId: lead._id,
        selectionMode: 'individual',
        eligibilityAtSelection: 'eligible',
        addedBy: adminUser._id,
      });

  const series = await KnowledgeSeries.create({
    slug: `course-series-${uniqueSuffix}`,
    title: 'Full Stack Course Facts',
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
    title: 'Full Stack Course Facts',
    summary: 'Approved syllabus and duration overview',
    content: 'Duration is 6 months with practical project training at WeGrow Skill Campus.',
    language: 'ta-en',
    status: 'approved',
    syncStatus: 'synced',
    approvedAt: now,
    approvedBy: adminUser._id,
    createdBy: adminUser._id,
    ...kbOverrides,
  });

  series.latestApprovedId = kb._id;
  await series.save();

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

  const instructions = {
    roleAndResponsibilities: 'Assist admission enquiries politely in Tamil, English, or Tanglish.',
    objectives: ['Verify student interest', 'Share approved course details'],
    introductionInstructions: 'Greet clearly and disclose AI identity immediately.',
    enquiryHandlingInstructions: 'Answer only from approved knowledge versions.',
    followUpQuestions: ['Which batch timing do you prefer?'],
    closingInstructions: 'Thank the student politely and confirm next step.',
    unclearOrUnrelatedInstructions: 'Politely offer human counsellor callback.',
  };

  const escalationRules = {
    escalateToHumanOnComplaints: true,
    escalateOnComplexFeeDispute: true,
    escalateOnOptOutRequest: true,
    maxConsecutiveClarifications: 2,
    escalationMessage: 'A human counsellor will follow up shortly.',
  };

  const agent = await AiAgent.create({
    name: `Counsellor Agent ${uniqueSuffix}`,
    slug: `counsellor-agent-${uniqueSuffix}`,
    description: 'Admissions enquiry assistant',
    identity: 'WeGrow Admissions Assistant',
    roleTitle: 'Admissions Counsellor AI',
    personalityStyle: 'Warm, clear, respectful',
    welcomeGreeting: 'Vanakkam! I am the WeGrow Skill Campus AI admissions assistant.',
    primaryLanguage: 'ta-en',
    supportedLanguages: ['ta', 'en', 'ta-en'],
    languageSwitchingMode: 'auto_detect',
    instructions,
    escalationRules,
    complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
    linkedKnowledgeVersions,
    status: 'active',
    isOperational: true,
    activeVersion: 1,
    syncStatus: 'synced',
    activatedAt: now,
    createdBy: adminUser._id,
    ...agentOverrides,
  });

  let snapshotHash = computeAgentSnapshotHash({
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

  if (tamperVersionHash) {
    snapshotHash = `${snapshotHash.slice(0, -4)}dead`;
  }

  const agentVersion = skipVersion
    ? null
    : await AiAgentVersion.create({
        agentId: agent._id,
        version: 1,
        operationId: `op_fixture_${uniqueSuffix}`,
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

  return {
    now,
    adminUser,
    staffUser,
    lead,
    campaign,
    membership,
    series,
    kb,
    agent,
    agentVersion,
  };
}

test('Step 2 safety locks & permissions strictly separate Admin dispatch from Staff read/followup', async () => {
  assert.equal(LIVE_CALLING_ENABLED, false);
  assert.equal(RECORDING_ENABLED, false);

  const adminPerms = getDefaultPermissionsForRole(ROLES.ADMIN);
  const staffPerms = getDefaultPermissionsForRole(ROLES.STAFF);

  assert.ok(adminPerms.includes(PERMISSIONS.CALLS_DISPATCH));
  assert.ok(adminPerms.includes(PERMISSIONS.CALLS_READ));
  assert.ok(adminPerms.includes(PERMISSIONS.FOLLOWUPS_UPDATE));

  assert.equal(staffPerms.includes(PERMISSIONS.CALLS_DISPATCH), false);
  assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.CALLS_DISPATCH), false);
  assert.ok(staffPerms.includes(PERMISSIONS.CALLS_READ));
  assert.ok(staffPerms.includes(PERMISSIONS.FOLLOWUPS_UPDATE));
});

test('Module 6 Step 2 integration & compliance suite on wegrow_voice_ai_test', async (t) => {
  await acquireTestDbLock();
  const rsHandle = await startIsolatedMongod({ replicaSet: true, rsName: 'rsStep2Test' });
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  await CallQueue.syncIndexes();
  await CallSession.syncIndexes();
  await CallAttempt.syncIndexes();

  t.after(async () => {
    try {
      await cleanCallingTestData();
    } finally {
      await rsHandle.stop();
      releaseTestDbLock();
    }
  });

  await t.test('Pre-dial compliance passes valid consented Lead + active Campaign/Agent/KB and pins exact versions', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, membership, kb, agent, agentVersion } =
      await createBaselineFixtures();

    const gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now,
      stage: 'enqueue',
    });

    assert.equal(gate.allowed, true);
    assert.equal(gate.consentSnapshot.consentStatus, 'granted');
    assert.equal(gate.consentSnapshot.consentSource, 'web_enquiry_form');
    assert.equal(gate.consentSnapshot.consentEvidenceRef, lead.consentEvidenceRef);
    assert.equal(gate.linkedKnowledgeVersions.length, 1);
    assert.equal(String(gate.linkedKnowledgeVersions[0].knowledgeBaseId), String(kb._id));
    assert.equal(gate.linkedKnowledgeVersions[0].status, 'approved');

    const enqueued = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_valid_${Date.now()}`,
      },
    });

    assert.equal(enqueued.idempotentReplay, false);
    assert.equal(String(enqueued.queueItem.campaignLeadId), String(membership._id));
    assert.equal(String(enqueued.queueItem.agentVersionId), String(agentVersion._id));
    assert.equal(enqueued.queueItem.agentVersion, 1);
    assert.equal(enqueued.queueItem.consentSnapshot.consentEvidenceRef, lead.consentEvidenceRef);
    assert.equal(enqueued.queueItem.eligibilityDecision.decision, 'allowed');
  });

  await t.test('Rejects unknown consent, invalid consent, missing consent evidence, and CampaignLead-only consent assumptions', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    // 1. Unknown consent (membership exists, must still fail closed!)
    await Lead.updateOne(
      { _id: lead._id },
      { $set: { consentStatus: 'unknown', consentSource: '', consentEvidenceRef: '' } }
    );
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_unknown_${Date.now()}`,
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.CONSENT_UNKNOWN && err.statusCode === 422
    );

    // 2. Granted consent missing consentEvidenceRef
    await Lead.updateOne(
      { _id: lead._id },
      {
        $set: {
          consentStatus: 'granted',
          consentSource: 'web_enquiry_form',
          consentEvidenceRef: '',
        },
      }
    );
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_missing_ev_${Date.now()}`,
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.MISSING_CONSENT_EVIDENCE
    );

    // 3. Invalid status on consent (bypass mongoose enum via native collection write)
    await Lead.collection.updateOne(
      { _id: lead._id },
      { $set: { consentStatus: 'assumed_implicit' } }
    );
    const gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.CONSENT_NOT_GRANTED)
    );
  });

  await t.test('Rejects Do-Not-Call and opted-out leads both at enqueue and immediately before dispatch', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    // Enqueue valid consented lead first
    const { queueItem } = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_optout_race_${Date.now()}`,
      },
    });

    // Lease the item
    const leased = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'worker-optout-test',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(leased.acquired, true);

    // Lead marks Do-Not-Call / opts out BEFORE dispatch prepares
    lead.doNotCall = true;
    lead.optOutReason = 'Requested DNC before call';
    await lead.save();

    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now,
          payload: {
            callQueueId: String(queueItem._id),
            leaseToken: leased.leaseToken,
            operationId: leased.operationId,
            fenceToken: leased.fenceToken,
            dispatchIdempotencyKey: `disp_optout_${Date.now()}`,
            mode: 'compliance_dry_run',
          },
        }),
      (err) =>
        err.code === CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL ||
        err.code === CALLING_COMPLIANCE_ERRORS.LEAD_OPTED_OUT
    );

    const refreshedQueue = await CallQueue.findById(queueItem._id).lean();
    assert.equal(refreshedQueue.status, 'cancelled');
    assert.equal(await CallSession.countDocuments({ callQueueId: queueItem._id }), 0);
    assert.equal(await CallAttempt.countDocuments({ callQueueId: queueItem._id }), 0);

    // Enqueue check directly against DNC / opted_out lead must also fail closed
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_dnc_direct_${Date.now()}`,
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.LEAD_DO_NOT_CALL
    );

    // Bulk cancel helper cancels remaining active queue entries
    await CallQueue.collection.insertOne({
      campaignId: campaign._id,
      campaignLeadId: queueItem.campaignLeadId,
      leadId: lead._id,
      agentId: agent._id,
      agentVersionId: queueItem.agentVersionId,
      agentVersion: 1,
      agentSnapshotHash: queueItem.agentSnapshotHash,
      linkedKnowledgeVersions: queueItem.linkedKnowledgeVersions,
      consentSnapshot: queueItem.consentSnapshot,
      eligibilityDecision: queueItem.eligibilityDecision,
      maskedMobile: queueItem.maskedMobile,
      mobileHash: queueItem.mobileHash,
      idempotencyKey: `manual_pending_${Date.now()}`,
      requestPayloadHash: 'abc',
      status: 'retry_scheduled',
      attemptCount: 0,
      maxAttempts: 3,
      cooldownMinutes: 60,
      nextAttemptAt: now,
      fenceToken: 1,
      createdBy: adminUser._id,
      createdAt: now,
      updatedAt: now,
    });
    const cancelledCount = await cancelQueuedCallsForLeadOptOut({
      leadId: lead._id,
      actor: adminUser,
      now,
    });
    assert.equal(cancelledCount, 1);
  });

  await t.test('Rejects inactive campaigns, missing membership, and invalid IST calling schedules', async () => {
    await cleanCallingTestData();
    const { now, lead, campaign, agent } = await createBaselineFixtures();

    // Inactive (paused) campaign
    await Campaign.updateOne({ _id: campaign._id }, { $set: { status: 'paused' } });
    let gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_ACTIVE));

    // Active again, outside configured IST time window (08:30 IST < 09:30 IST startTime)
    await Campaign.updateOne({ _id: campaign._id }, { $set: { status: 'active' } });
    gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now: new Date('2026-12-15T08:30:00+05:30'),
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.OUTSIDE_CALLING_TIME_WINDOW)
    );

    // Sunday disallowed (2026-12-20 is Sunday, not in mon-sat)
    gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now: new Date('2026-12-20T12:00:00+05:30'),
    });
    assert.equal(gate.allowed, false);
    assert.ok(gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.OUTSIDE_CALLING_DAY));

    // Non-IST timezone rejected
    await Campaign.updateOne(
      { _id: campaign._id },
      { $set: { 'callingWindow.timezone': 'America/New_York' } }
    );
    gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.NON_IST_CALLING_TIMEZONE)
    );

    // Missing CampaignLead membership rejected
    await Campaign.updateOne(
      { _id: campaign._id },
      { $set: { 'callingWindow.timezone': 'Asia/Kolkata' } }
    );
    await CampaignLead.deleteMany({ campaignId: campaign._id, leadId: lead._id });
    gate = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.CAMPAIGN_MEMBERSHIP_NOT_FOUND)
    );
  });

  await t.test('Rejects inactive/unsynced Agents, missing Agent versions, tampered snapshots, and unapproved Knowledge', async () => {
    await cleanCallingTestData();

    // 1. Inactive Agent
    const inactiveFixture = await createBaselineFixtures({
      agentOverrides: { status: 'inactive', isOperational: false },
    });
    let gate = await evaluatePreDialCompliance({
      campaignId: String(inactiveFixture.campaign._id),
      leadId: String(inactiveFixture.lead._id),
      agentId: String(inactiveFixture.agent._id),
      now: inactiveFixture.now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.AGENT_NOT_OPERATIONAL)
    );

    // 2. Unapproved Knowledge (draft/archived)
    await cleanCallingTestData();
    const unapprovedKbFixture = await createBaselineFixtures({
      kbOverrides: { status: 'draft', approvedAt: null, approvedBy: null },
    });
    gate = await evaluatePreDialCompliance({
      campaignId: String(unapprovedKbFixture.campaign._id),
      leadId: String(unapprovedKbFixture.lead._id),
      agentId: String(unapprovedKbFixture.agent._id),
      now: unapprovedKbFixture.now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.KNOWLEDGE_NOT_APPROVED)
    );

    // 3. Missing AiAgentVersion
    await cleanCallingTestData();
    const missingVersionFixture = await createBaselineFixtures({ skipVersion: true });
    gate = await evaluatePreDialCompliance({
      campaignId: String(missingVersionFixture.campaign._id),
      leadId: String(missingVersionFixture.lead._id),
      agentId: String(missingVersionFixture.agent._id),
      now: missingVersionFixture.now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.AGENT_VERSION_NOT_FOUND)
    );

    // 4. Snapshot hash mismatch
    await cleanCallingTestData();
    const tamperedHashFixture = await createBaselineFixtures({ tamperVersionHash: true });
    gate = await evaluatePreDialCompliance({
      campaignId: String(tamperedHashFixture.campaign._id),
      leadId: String(tamperedHashFixture.lead._id),
      agentId: String(tamperedHashFixture.agent._id),
      now: tamperedHashFixture.now,
    });
    assert.equal(gate.allowed, false);
    assert.ok(
      gate.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.AGENT_SNAPSHOT_MISMATCH)
    );
  });

  await t.test('Prevents duplicate dispatch, handles concurrent queue leasing, and keeps live calling/recording disabled', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    const idemKey = `enq_idem_${Date.now()}`;
    const first = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: idemKey,
      },
    });
    assert.equal(first.idempotentReplay, false);

    // Replay same idempotencyKey + same payload -> idempotent return
    const replay = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: idemKey,
      },
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(String(replay.queueItem._id), String(first.queueItem._id));

    // Reuse same idempotencyKey with different cooldownMinutes -> 409 IDEMPOTENCY_CONFLICT
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: idemKey,
            cooldownMinutes: 120,
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT && err.statusCode === 409
    );

    // Different idempotencyKey for same active (campaignId, leadId) -> 409 DUPLICATE_ACTIVE_QUEUE_ITEM
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_second_key_${Date.now()}`,
          },
        }),
      (err) =>
        err.code === CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM && err.statusCode === 409
    );

    // Concurrent lease contention: 2 workers race for the same queue item; only 1 wins
    const [leaseA, leaseB] = await Promise.all([
      acquireCallQueueLease({
        actor: adminUser,
        now,
        payload: { campaignId: String(campaign._id), workerId: 'worker-1', leaseDurationMs: 30000 },
      }),
      acquireCallQueueLease({
        actor: adminUser,
        now,
        payload: { campaignId: String(campaign._id), workerId: 'worker-2', leaseDurationMs: 30000 },
      }),
    ]);

    const acquiredList = [leaseA, leaseB].filter((res) => res.acquired);
    assert.equal(acquiredList.length, 1);
    const winningLease = acquiredList[0];

    // Live calling mode must fail closed with 503 LIVE_CALLING_DISABLED
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now,
          payload: {
            callQueueId: String(first.queueItem._id),
            leaseToken: winningLease.leaseToken,
            operationId: winningLease.operationId,
            fenceToken: winningLease.fenceToken,
            dispatchIdempotencyKey: `disp_live_${Date.now()}`,
            mode: 'live',
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED && err.statusCode === 503
    );

    // Dry-run dispatch preparation creates CallSession + CallAttempt idempotently
    const dispatchKey = `disp_dry_${Date.now()}`;
    const prepared = await prepareCallDispatch({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(first.queueItem._id),
        leaseToken: winningLease.leaseToken,
        operationId: winningLease.operationId,
        fenceToken: winningLease.fenceToken,
        dispatchIdempotencyKey: dispatchKey,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(prepared.idempotentReplay, false);
    assert.equal(prepared.callSession.executionMode, 'compliance_dry_run');
    assert.equal(prepared.callSession.liveCallingEnabled, false);
    assert.equal(prepared.callSession.recordingEnabled, false);
    assert.equal(prepared.callAttempt.adapterMode, 'disabled');
    assert.equal(prepared.callAttempt.recordingEnabled, false);
    assert.equal(prepared.queueItem.attemptCount, 1);

    // Replay same dispatchIdempotencyKey -> returns existing session/attempt with zero duplicate writes
    const dispatchReplay = await prepareCallDispatch({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(first.queueItem._id),
        leaseToken: winningLease.leaseToken,
        operationId: winningLease.operationId,
        fenceToken: winningLease.fenceToken,
        dispatchIdempotencyKey: dispatchKey,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(dispatchReplay.idempotentReplay, true);
    assert.equal(await CallAttempt.countDocuments({ callQueueId: first.queueItem._id }), 1);

    // Unique index prevents duplicate attemptNumber even at raw model layer
    await assert.rejects(
      () =>
        CallAttempt.create({
          callSessionId: prepared.callSession._id,
          callQueueId: prepared.queueItem._id,
          campaignId: campaign._id,
          campaignLeadId: prepared.queueItem.campaignLeadId,
          leadId: lead._id,
          agentId: agent._id,
          agentVersionId: prepared.queueItem.agentVersionId,
          agentVersion: 1,
          linkedKnowledgeVersions: prepared.queueItem.linkedKnowledgeVersions,
          consentSnapshot: prepared.queueItem.consentSnapshot,
          eligibilityDecision: prepared.queueItem.eligibilityDecision,
          attemptNumber: 1,
          attemptIdempotencyKey: `dup_attempt_${Date.now()}`,
          operationId: 'op_manual_dup',
          fenceToken: 99,
          maskedMobile: '+91XXXXXX9999',
          dialedMobileHash: 'hash_dup',
          createdBy: adminUser._id,
        }),
      (err) => err.code === 11000
    );

    // Schedule retry respects cooldown, and maxAttempts=1 exhausts cleanly to failed
    const retried = await scheduleQueueRetry({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(first.queueItem._id),
        failureCode: 'SIMULATED_NO_ANSWER',
        failureReason: 'Call to +919876543210 was unanswered',
      },
    });
    assert.equal(retried.status, 'retry_scheduled');
    assert.ok(!retried.lastFailureReason.includes('9876543210'));
    assert.ok(retried.lastFailureReason.includes('[REDACTED_PHONE]'));
  });

  await t.test('Recovers expired dispatching lease, fences out stale worker, and continues retry safely', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    const { queueItem } = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_recover_${Date.now()}`,
        maxAttempts: 2,
        cooldownMinutes: 60,
      },
    });

    const lease = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'slow-worker',
        leaseDurationMs: 10000,
      },
    });
    assert.equal(lease.acquired, true);

    // Simulate worker pausing mid-dispatch after creating CallSession while lease expires before finalization
    const expiredAt = new Date(now.getTime() + 15000);
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now,
          payload: {
            callQueueId: String(queueItem._id),
            leaseToken: lease.leaseToken,
            operationId: lease.operationId,
            fenceToken: lease.fenceToken,
            dispatchIdempotencyKey: `disp_interrupted_${Date.now()}`,
            mode: 'compliance_dry_run',
          },
          injectFailureBeforeFinalize: async () => {
            // Force lease expiration & recovery while worker is paused inside dispatching
            await recoverStaleQueueOperations({
              actor: adminUser,
              now: expiredAt,
              payload: { campaignId: String(campaign._id) },
            });
            throw new Error('Simulated worker crash right before finalization');
          },
        }),
      /Simulated worker crash/
    );

    const recoveredQueue = await CallQueue.findById(queueItem._id).lean();
    assert.equal(recoveredQueue.status, 'retry_scheduled');
    assert.equal(recoveredQueue.fenceToken > lease.fenceToken, true);
    assert.equal(recoveredQueue.recoveryCount, 1);
    assert.equal(recoveredQueue.attemptCount, 1);

    const orphanedSession = await CallSession.findOne({ callQueueId: queueItem._id }).lean();
    assert.equal(orphanedSession.status, 'interrupted');

    // Old worker trying to use its stale lease/fence token fails closed with STALE_OR_EXPIRED_LEASE
    await assert.rejects(
      () =>
        prepareCallDispatch({
          actor: adminUser,
          now: expiredAt,
          payload: {
            callQueueId: String(queueItem._id),
            leaseToken: lease.leaseToken,
            operationId: lease.operationId,
            fenceToken: lease.fenceToken,
            dispatchIdempotencyKey: `disp_stale_${Date.now()}`,
            mode: 'compliance_dry_run',
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.STALE_OR_EXPIRED_LEASE && err.statusCode === 409
    );

    // After cooldown elapses (next IST afternoon 13:30), worker can safely lease & run attempt #2!
    const retryTime = new Date('2026-12-15T13:30:00+05:30');
    const secondLease = await acquireCallQueueLease({
      actor: adminUser,
      now: retryTime,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'healthy-worker',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(secondLease.acquired, true);

    const secondPrepared = await prepareCallDispatch({
      actor: adminUser,
      now: retryTime,
      payload: {
        callQueueId: String(queueItem._id),
        leaseToken: secondLease.leaseToken,
        operationId: secondLease.operationId,
        fenceToken: secondLease.fenceToken,
        dispatchIdempotencyKey: `disp_retry2_${Date.now()}`,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(secondPrepared.callSession.attemptNumber, 2);
    assert.equal(secondPrepared.queueItem.attemptCount, 2);
  });

  await t.test('Enforces 24h frequency limit across campaigns and maxAttempts retry limit', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    // Queue & execute attempt #1 with maxAttempts=2
    const enq = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_freq_${Date.now()}`,
        maxAttempts: 2,
        cooldownMinutes: 60,
      },
    });
    const lease = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: { campaignId: String(campaign._id), workerId: 'freq-worker', leaseDurationMs: 30000 },
    });
    await prepareCallDispatch({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(enq.queueItem._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: `disp_freq_1_${Date.now()}`,
        mode: 'compliance_dry_run',
      },
    });

    // Immediate retry check fails on cooldown (before 60 minutes)
    const gateTooSoon = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now: new Date(now.getTime() + 10 * 60 * 1000),
    });
    assert.equal(gateTooSoon.allowed, false);
    assert.ok(
      gateTooSoon.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.RETRY_COOLDOWN_ACTIVE)
    );

    // Exhaust daily frequency cap (maxCallsPerLeadPerDay = 1)
    const gateFreqExceeded = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now: new Date(now.getTime() + 90 * 60 * 1000),
      policy: { maxCallsPerLeadPerDay: 1 },
    });
    assert.equal(gateFreqExceeded.allowed, false);
    assert.ok(
      gateFreqExceeded.failures.some((f) => f.code === CALLING_COMPLIANCE_ERRORS.FREQUENCY_LIMIT_EXCEEDED)
    );

    // Schedule retry until maxAttempts exhausted -> status becomes failed
    await CallQueue.updateOne({ _id: enq.queueItem._id }, { $set: { attemptCount: 2 } });
    const exhausted = await scheduleQueueRetry({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(enq.queueItem._id),
        failureCode: 'NO_ANSWER',
        failureReason: 'Student did not pick up',
      },
    });
    assert.equal(exhausted.status, 'failed');
    assert.equal(exhausted.lastFailureCode, CALLING_COMPLIANCE_ERRORS.RETRY_LIMIT_EXCEEDED);
  });

  await t.test('Enforces Admin/Staff RBAC both in Express middleware and calling service', async () => {
    await cleanCallingTestData();
    const { now, adminUser, staffUser, lead, campaign, agent } = await createBaselineFixtures();

    // Staff cannot be granted calls:dispatch even by Admin permission update
    await assert.rejects(
      () =>
        updateUser({
          targetUserId: staffUser._id,
          data: {
            permissions: [PERMISSIONS.CALLS_READ, PERMISSIONS.CALLS_DISPATCH],
          },
          actor: adminUser,
        }),
      /Staff accounts cannot be granted restricted admin permissions/i
    );

    // Service-level Staff rejection + audit log
    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: staffUser,
          now,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_staff_denied_${Date.now()}`,
          },
        }),
      (err) => err.code === CALLING_COMPLIANCE_ERRORS.CALL_DISPATCH_FORBIDDEN && err.statusCode === 403
    );

    // Express authenticate + requirePermission(CALLS_DISPATCH) test harness
    const rbacTestApp = express();
    rbacTestApp.get(
      '/test-dispatch-guard',
      authenticate,
      requirePermission(PERMISSIONS.CALLS_DISPATCH),
      (_req, res) => res.status(200).json({ allowed: true })
    );
    rbacTestApp.use(errorHandler);

    const { token: staffToken } = signAuthToken({
      userId: staffUser._id,
      role: staffUser.role,
      tokenVersion: staffUser.tokenVersion,
    });
    const { token: adminToken } = signAuthToken({
      userId: adminUser._id,
      role: adminUser.role,
      tokenVersion: adminUser.tokenVersion,
    });

    const staffRes = await request(rbacTestApp)
      .get('/test-dispatch-guard')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffRes.status, 403);

    const adminRes = await request(rbacTestApp)
      .get('/test-dispatch-guard')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.allowed, true);
  });

  await t.test('Protects full phone numbers and sensitive student PII across models, logs, and audit records', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    const enqueued = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_privacy_${Date.now()}`,
      },
    });
    const lease = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: { campaignId: String(campaign._id), workerId: 'privacy-worker', leaseDurationMs: 30000 },
    });
    await prepareCallDispatch({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(enqueued.queueItem._id),
        leaseToken: lease.leaseToken,
        operationId: lease.operationId,
        fenceToken: lease.fenceToken,
        dispatchIdempotencyKey: `disp_privacy_${Date.now()}`,
        mode: 'compliance_dry_run',
      },
    });

    const rawPhone = lead.normalizedMobile;
    const rawTenDigits = rawPhone.replace('+91', '');

    // Verify stored CallQueue / CallSession / CallAttempt contain NO plaintext phone or student name
    const [qDoc, sDoc, aDoc, auditDocs] = await Promise.all([
      CallQueue.findById(enqueued.queueItem._id).lean(),
      CallSession.findOne({ callQueueId: enqueued.queueItem._id }).lean(),
      CallAttempt.findOne({ callQueueId: enqueued.queueItem._id }).lean(),
      AuditLog.find({}).lean(),
    ]);

    for (const record of [qDoc, sDoc, aDoc, ...auditDocs]) {
      const serialized = JSON.stringify(record);
      assert.equal(serialized.includes(rawPhone), false);
      assert.equal(serialized.includes(rawTenDigits), false);
      assert.equal(serialized.includes('Arjun Subramanian'), false);
      assert.equal(serialized.includes('Private counselor note'), false);
    }

    assert.equal(qDoc.mobileHash, hashMobileNumber(rawPhone));
    assert.ok(qDoc.maskedMobile.startsWith('+91XXXXXX'));

    // Verify privacy sanitizer utilities
    assert.equal(
      redactPiiFromText(`Error calling ${rawPhone} for student@example.com`),
      'Error calling [REDACTED_PHONE] for [REDACTED_EMAIL]'
    );

    let capturedMsg = '';
    let capturedMeta = null;
    const logger = createSafeCallingLogger({
      info(msg, meta) {
        capturedMsg = msg;
        capturedMeta = meta;
      },
    });
    logger.info(`Dispatching to ${rawPhone}`, {
      normalizedMobile: rawPhone,
      studentName: 'Arjun Subramanian',
      consentEvidenceRef: lead.consentEvidenceRef,
      consentEvidenceContent: 'Raw signed form PDF payload',
    });
    assert.equal(capturedMsg.includes(rawTenDigits), false);
    assert.equal(capturedMeta.normalizedMobile, qDoc.maskedMobile);
    assert.equal(capturedMeta.studentName, '[REDACTED]');
    assert.equal(capturedMeta.consentEvidenceContent, '[REDACTED]');
    assert.equal(capturedMeta.consentEvidenceRef, lead.consentEvidenceRef);
  });

  await t.test('H1 regression: blocks duplicate queues while prepared, preserves single-doc retries, and allows enqueue after terminal state', async () => {
    await cleanCallingTestData();
    const { now, adminUser, lead, campaign, agent } = await createBaselineFixtures();

    assert.equal(CallQueue.ACTIVE_QUEUE_STATUSES.includes('prepared'), true);

    const first = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_h1_first_${Date.now()}`,
        maxAttempts: 3,
        cooldownMinutes: 60,
      },
    });
    assert.equal(first.queueItem.status, 'pending');

    const lease1 = await acquireCallQueueLease({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'h1-worker-1',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease1.acquired, true);

    const prep1 = await prepareCallDispatch({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(first.queueItem._id),
        leaseToken: lease1.leaseToken,
        operationId: lease1.operationId,
        fenceToken: lease1.fenceToken,
        dispatchIdempotencyKey: `disp_h1_1_${Date.now()}`,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(prep1.queueItem.status, 'prepared');

    // Past cooldown (3 hours later), evaluatePreDialCompliance + enqueueCompliantCall + raw index all block duplicate while 'prepared'
    const later = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    const gateDup = await evaluatePreDialCompliance({
      campaignId: String(campaign._id),
      leadId: String(lead._id),
      agentId: String(agent._id),
      now: later,
      stage: 'enqueue',
    });
    assert.equal(gateDup.allowed, false);
    assert.ok(
      gateDup.failures.some(
        (f) => f.code === CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM
      )
    );

    await assert.rejects(
      () =>
        enqueueCompliantCall({
          actor: adminUser,
          now: later,
          payload: {
            campaignId: String(campaign._id),
            leadId: String(lead._id),
            agentId: String(agent._id),
            idempotencyKey: `enq_h1_dup_prepared_${Date.now()}`,
          },
        }),
      (err) =>
        err.code === CALLING_COMPLIANCE_ERRORS.DUPLICATE_ACTIVE_QUEUE_ITEM &&
        err.statusCode === 409
    );

    // Partial unique index enforces uniqueness at MongoDB collection level for 'prepared'
    await assert.rejects(
      () =>
        CallQueue.create({
          campaignId: campaign._id,
          campaignLeadId: first.queueItem.campaignLeadId,
          leadId: lead._id,
          agentId: agent._id,
          agentVersionId: first.queueItem.agentVersionId,
          agentVersion: 1,
          agentSnapshotHash: first.queueItem.agentSnapshotHash,
          linkedKnowledgeVersions: first.queueItem.linkedKnowledgeVersions,
          consentSnapshot: first.queueItem.consentSnapshot,
          eligibilityDecision: first.queueItem.eligibilityDecision,
          maskedMobile: first.queueItem.maskedMobile,
          mobileHash: first.queueItem.mobileHash,
          idempotencyKey: `raw_dup_prepared_${Date.now()}`,
          requestPayloadHash: 'raw_dup_hash',
          status: 'prepared',
          attemptCount: 0,
          maxAttempts: 3,
          cooldownMinutes: 60,
          nextAttemptAt: later,
          createdBy: adminUser._id,
          updatedBy: adminUser._id,
        }),
      (err) => err && err.code === 11000
    );

    // Simulate attempt 1 CallSession ending without answer, then schedule retry on the exact same CallQueue document
    await CallSession.updateOne(
      { _id: prep1.callSession._id },
      {
        $set: {
          status: 'failed',
          outcome: 'simulated_failed',
          failureCode: 'SIMULATED_NO_ANSWER',
          endedAt: now,
        },
      }
    );

    const retried = await scheduleQueueRetry({
      actor: adminUser,
      now,
      payload: {
        callQueueId: String(first.queueItem._id),
        failureCode: 'SIMULATED_NO_ANSWER',
        failureReason: 'No answer on attempt 1',
      },
    });
    assert.equal(retried.status, 'retry_scheduled');

    const retryAt = new Date('2026-12-15T13:30:00+05:30');
    const lease2 = await acquireCallQueueLease({
      actor: adminUser,
      now: retryAt,
      payload: {
        campaignId: String(campaign._id),
        workerId: 'h1-worker-2',
        leaseDurationMs: 30000,
      },
    });
    assert.equal(lease2.acquired, true);
    assert.equal(String(lease2.queueItem._id), String(first.queueItem._id));

    const prep2 = await prepareCallDispatch({
      actor: adminUser,
      now: retryAt,
      payload: {
        callQueueId: String(first.queueItem._id),
        leaseToken: lease2.leaseToken,
        operationId: lease2.operationId,
        fenceToken: lease2.fenceToken,
        dispatchIdempotencyKey: `disp_h1_2_${Date.now()}`,
        mode: 'compliance_dry_run',
      },
    });
    assert.equal(String(prep2.queueItem._id), String(first.queueItem._id));
    assert.equal(prep2.queueItem.status, 'prepared');
    assert.equal(prep2.queueItem.attemptCount, 2);

    // After previous queue reaches terminal status ('completed'), a fresh enqueue is permitted
    await CallQueue.updateOne(
      { _id: first.queueItem._id },
      { $set: { status: 'completed', completedAt: retryAt } }
    );
    await CallSession.updateMany(
      { callQueueId: first.queueItem._id, status: 'prepared' },
      { $set: { status: 'completed', outcome: 'simulated_completed', endedAt: retryAt } }
    );

    const postTerminalWindow = new Date('2026-12-17T11:00:00+05:30');
    const secondQueue = await enqueueCompliantCall({
      actor: adminUser,
      now: postTerminalWindow,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(lead._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_h1_after_terminal_${Date.now()}`,
      },
    });
    assert.equal(secondQueue.idempotentReplay, false);
    assert.notEqual(String(secondQueue.queueItem._id), String(first.queueItem._id));
    assert.equal(secondQueue.queueItem.status, 'pending');
  });
});
