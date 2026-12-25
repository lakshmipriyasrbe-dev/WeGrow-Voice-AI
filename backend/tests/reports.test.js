const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4';
process.env.CORS_ORIGIN = 'http://localhost:5173';

const { hashPassword } = require('../src/utils/password');
const {
  ROLES,
  PERMISSIONS,
  ALL_PERMISSIONS,
  STAFF_ASSIGNABLE_PERMISSIONS,
  getDefaultPermissionsForRole,
} = require('../src/config/permissions');
const {
  syncBootstrapAdminPermissions,
  syncStandardAdminReportPermissions,
  STANDARD_PRE_REPORT_ADMIN_PERMISSIONS,
} = require('../src/utils/seedAdmin');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const { createApp } = require('../src/app');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED } = require('../src/utils/callingCompliance');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { hashMobileNumber } = require('../src/utils/callingPrivacy');
const { getTodayCalendarDateKey, DEFAULT_TIMEZONE } = require('../src/utils/campaignSchedule');

const User = require('../src/models/User');
const Lead = require('../src/models/Lead');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');
const ConversationTurn = require('../src/models/ConversationTurn');
const AuditLog = require('../src/models/AuditLog');
const RevokedToken = require('../src/models/RevokedToken');

const COMMON_PASS = 'campus-report-passphrase-2026';

async function clearAllCollections() {
  await Promise.all([
    User.deleteMany({}),
    Lead.deleteMany({}),
    Campaign.deleteMany({}),
    CampaignLead.deleteMany({}),
    KnowledgeSeries.deleteMany({}),
    KnowledgeBase.deleteMany({}),
    AiAgent.deleteMany({}),
    AiAgentVersion.deleteMany({}),
    CallQueue.deleteMany({}),
    CallSession.deleteMany({}),
    CallAttempt.deleteMany({}),
    ConversationTurn.deleteMany({}),
    AuditLog.deleteMany({}),
    RevokedToken.deleteMany({}),
  ]);
}

async function loginBearer(app, email) {
  const res = await request(app)
    .post('/api/auth/login')
    .set('X-Auth-Client', 'bearer')
    .send({ email, password: COMMON_PASS });
  assert.equal(res.status, 200);
  return res.body.token;
}

function makeSnapshotFields(actorId, agent, agentVersionDoc, kbDoc, seriesId, campaign, leadMobile) {
  return {
    agentId: agent._id,
    agentVersionId: agentVersionDoc._id,
    agentVersion: 1,
    agentSnapshotHash: computeAgentSnapshotHash({
      agentId: String(agent._id),
      version: 1,
      instructions: agent.instructions,
      linkedKnowledgeVersions: agent.linkedKnowledgeVersions,
    }),
    linkedKnowledgeVersions: [
      {
        knowledgeBaseId: kbDoc._id,
        seriesId,
        version: 1,
        type: 'course',
        language: 'ta-en',
        status: 'approved',
        approvedAt: new Date(),
      },
    ],
    consentSnapshot: {
      consentStatus: 'granted',
      consentSource: 'web_form',
      consentEvidenceRef: 'EVID-REPORT-001',
      consentRecordedAt: new Date(),
    },
    eligibilityDecision: {
      decision: 'allowed',
      checkedAt: new Date(),
      isCampaignEligible: true,
      hasVerifiedCallingConsent: true,
      preQueueCheckPassed: true,
      preDispatchCheckPassed: true,
      scheduleTimezone: DEFAULT_TIMEZONE,
      campaignStartDateKey: campaign.startDateKey,
      campaignEndDateKey: campaign.endDateKey,
      reasonCodes: [],
      decisionHash: 'a'.repeat(64),
    },
    maskedMobile: '+91XXXXXX4321',
    dialedMobileHash: hashMobileNumber(leadMobile),
    createdBy: actorId,
    dispatchedBy: actorId,
  };
}

async function seedAnalyticsFixture() {
  const passwordHash = await hashPassword(COMMON_PASS);
  const admin = await User.create({
    name: 'Report Admin',
    email: 'reports.admin@wegrow.local',
    passwordHash,
    role: ROLES.ADMIN,
    permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
    isActive: true,
  });

  const restrictedAdmin = await User.create({
    name: 'Restricted Report Admin',
    email: 'reports.restricted@wegrow.local',
    passwordHash,
    role: ROLES.ADMIN,
    permissions: [PERMISSIONS.DASHBOARD_READ, PERMISSIONS.REPORTS_READ],
    createdBy: admin._id,
    isActive: true,
  });

  const noReportAdmin = await User.create({
    name: 'No Report Admin',
    email: 'reports.none@wegrow.local',
    passwordHash,
    role: ROLES.ADMIN,
    permissions: [PERMISSIONS.DASHBOARD_READ, PERMISSIONS.USERS_READ],
    createdBy: admin._id,
    isActive: true,
  });

  const staffAssigned = await User.create({
    name: 'Assigned Staff',
    email: 'reports.staff.assigned@wegrow.local',
    passwordHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    createdBy: admin._id,
    isActive: true,
  });

  const staffUnassigned = await User.create({
    name: 'Unassigned Staff',
    email: 'reports.staff.other@wegrow.local',
    passwordHash,
    role: ROLES.STAFF,
    permissions: getDefaultPermissionsForRole(ROLES.STAFF),
    createdBy: admin._id,
    isActive: true,
  });

  const now = new Date();
  const series = await KnowledgeSeries.create({
    slug: 'fswd-reports-kb',
    title: 'Full Stack Course KB',
    type: 'course',
    category: 'Courses',
    language: 'ta-en',
    nextVersionNumber: 2,
    latestApprovedVersion: 1,
    allocationState: 'ready',
    syncStatus: 'synced',
    createdBy: admin._id,
    updatedBy: admin._id,
  });

  const kbDoc = await KnowledgeBase.create({
    seriesId: series._id,
    version: 1,
    title: 'Full Stack KB v1',
    type: 'course',
    category: 'Courses',
    language: 'ta-en',
    summary: 'Full stack training program.',
    content: 'WeGrow offers full stack web engineering training with career mentorship.',
    status: 'approved',
    syncStatus: 'synced',
    approvedAt: now,
    approvedBy: admin._id,
    createdBy: admin._id,
    updatedBy: admin._id,
  });

  const makeAgent = async (slug, name, lang) => {
    const linkedKnowledgeVersions = [
      {
        knowledgeBaseId: kbDoc._id,
        seriesId: series._id,
        version: 1,
        type: 'course',
        title: kbDoc.title,
        language: kbDoc.language,
      },
    ];
    const instructions = {
      roleAndResponsibilities: 'Advise prospective students clearly on courses.',
      objectives: ['Explain syllabus', 'Check preferred batch'],
      introductionInstructions: 'Greet student warmly in their preferred language.',
      enquiryHandlingInstructions: 'Answer questions strictly from approved KB content.',
      followUpQuestions: ['Which batch time suits you best?'],
      closingInstructions: 'Thank student and confirm counsellor callback if needed.',
      unclearOrUnrelatedInstructions: 'Polite handover to counsellor when unsure.',
    };
    const escalationRules = {
      escalateToHumanOnComplaints: true,
      escalateOnComplexFeeDispute: true,
      escalateOnOptOutRequest: true,
      maxConsecutiveClarifications: 2,
      escalationMessage: 'A human counsellor will contact you shortly.',
    };
    const agent = await AiAgent.create({
      name,
      slug,
      identity: 'WeGrow Admissions Assistant',
      roleTitle: 'Admissions Counsellor AI',
      personalityStyle: 'Helpful',
      welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
      description: `${name} description`,
      primaryLanguage: lang,
      supportedLanguages: [...new Set([lang, 'ta-en'])],
      languageSwitchingMode: 'auto_detect',
      instructions,
      escalationRules,
      linkedKnowledgeVersions,
      status: 'active',
      isOperational: true,
      activeVersion: 1,
      syncStatus: 'synced',
      activatedAt: now,
      complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
      createdBy: admin._id,
      updatedBy: admin._id,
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
    const versionDoc = await AiAgentVersion.create({
      agentId: agent._id,
      version: 1,
      operationId: `op-ver-${slug}`,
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
    return { agent, versionDoc };
  };

  const { agent: agent1, versionDoc: agent1Ver } = await makeAgent(
    'report-agent-1',
    'Tamil Admissions Bot',
    'ta'
  );
  const { agent: agent2, versionDoc: agent2Ver } = await makeAgent(
    'report-agent-2',
    'English Counsellor Bot',
    'en'
  );

  const campaign1 = await Campaign.create({
    name: 'Full Stack Batch A',
    objective: 'Counsel full stack enquiries',
    language: 'en',
    startDateKey: '2026-12-01',
    endDateKey: '2026-12-31',
    assignedStaff: [staffAssigned._id],
    status: 'active',
    createdBy: admin._id,
    updatedBy: admin._id,
  });

  const campaign2 = await Campaign.create({
    name: 'Data Science Batch B',
    objective: 'Follow up data analytics leads',
    language: 'ta',
    startDateKey: '2026-12-01',
    endDateKey: '2026-12-31',
    assignedStaff: [],
    status: 'active',
    createdBy: admin._id,
    updatedBy: admin._id,
  });

  const leads = await Lead.create([
    {
      studentName: '=CMD("calc")',
      rawMobile: '+919876504321',
      normalizedMobile: '+919876504321',
      course: 'Full Stack Web',
      preferredLanguage: 'ta',
      status: 'interested',
      consentStatus: 'granted',
      consentSource: 'web_form',
      consentEvidenceRef: 'EVID-1',
    },
    {
      studentName: 'Meera Nair',
      rawMobile: '+919876504322',
      normalizedMobile: '+919876504322',
      course: 'Data Science',
      preferredLanguage: 'en',
      status: 'called',
      consentStatus: 'granted',
      consentSource: 'web_form',
      consentEvidenceRef: 'EVID-2',
    },
    {
      studentName: 'Karthik Raj',
      rawMobile: '+919876504323',
      normalizedMobile: '+919876504323',
      course: 'Full Stack Web',
      preferredLanguage: 'ta-en',
      status: 'opted_out',
      doNotCall: true,
      consentStatus: 'opted_out',
    },
    {
      studentName: 'Ananya Sen',
      rawMobile: '+919876504324',
      normalizedMobile: '+919876504324',
      course: 'Data Science',
      preferredLanguage: 'en',
      status: 'new',
      consentStatus: 'granted',
      consentSource: 'web_form',
      consentEvidenceRef: 'EVID-4',
    },
  ]);

  const campLeads = await CampaignLead.create([
    { campaignId: campaign1._id, leadId: leads[0]._id, eligibilityAtSelection: 'eligible', addedBy: admin._id },
    { campaignId: campaign1._id, leadId: leads[1]._id, eligibilityAtSelection: 'eligible', addedBy: admin._id },
    { campaignId: campaign2._id, leadId: leads[2]._id, eligibilityAtSelection: 'excluded', addedBy: admin._id },
    { campaignId: campaign2._id, leadId: leads[3]._id, eligibilityAtSelection: 'eligible', addedBy: admin._id },
  ]);

  const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const twentyDaysAgo = new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000);

  const snap1 = makeSnapshotFields(admin._id, agent1, agent1Ver, kbDoc, series._id, campaign1, '+919876504321');
  const snap2 = makeSnapshotFields(admin._id, agent2, agent2Ver, kbDoc, series._id, campaign2, '+919876504322');

  const queues = await CallQueue.create([
    // Campaign 1: q1 completed (2 retry attempts -> sessions s1 failed then s2 connected)
    {
      campaignId: campaign1._id,
      campaignLeadId: campLeads[0]._id,
      leadId: leads[0]._id,
      ...snap1,
      mobileHash: snap1.dialedMobileHash,
      idempotencyKey: 'q1-report-key-001',
      requestPayloadHash: 'b'.repeat(64),
      status: 'completed',
      attemptCount: 2,
      completedAt: twoDaysAgo,
    },
    // Campaign 1: q2 active retry_scheduled (remaining = 1)
    {
      campaignId: campaign1._id,
      campaignLeadId: campLeads[1]._id,
      leadId: leads[1]._id,
      ...snap1,
      mobileHash: snap1.dialedMobileHash,
      idempotencyKey: 'q2-report-key-002',
      requestPayloadHash: 'b'.repeat(64),
      status: 'retry_scheduled',
      attemptCount: 1,
    },
    // Campaign 2: q3 completed (opted out connected session)
    {
      campaignId: campaign2._id,
      campaignLeadId: campLeads[2]._id,
      leadId: leads[2]._id,
      ...snap2,
      mobileHash: snap2.dialedMobileHash,
      idempotencyKey: 'q3-report-key-003',
      requestPayloadHash: 'b'.repeat(64),
      status: 'completed',
      attemptCount: 1,
      completedAt: twoDaysAgo,
    },
    // Campaign 2: q4 prepared (remaining active queue)
    {
      campaignId: campaign2._id,
      campaignLeadId: campLeads[3]._id,
      leadId: leads[3]._id,
      ...snap2,
      mobileHash: snap2.dialedMobileHash,
      idempotencyKey: 'q4-report-key-004',
      requestPayloadHash: 'b'.repeat(64),
      status: 'prepared',
      attemptCount: 0,
    },
  ]);

  const baseSession = (idx, q, lead, camp, snap, overrides = {}) => ({
    callQueueId: q._id,
    campaignId: camp._id,
    campaignLeadId: campLeads[0]._id,
    leadId: lead._id,
    ...snap,
    dispatchIdempotencyKey: `dispatch-key-${idx}`,
    operationId: `op-report-${idx}`,
    fenceToken: idx,
    attemptNumber: overrides.attemptNumber || 1,
    executionMode: 'simulated_fastapi',
    isSimulated: true,
    telephonyProvider: 'simulated_local_adapter',
    ...overrides,
  });

  // Seed 7 sessions covering every metric edge case:
  // s1: no_answer, 2 days ago, campaign1, agent1, attempt 1 of q1, followUpStatus 'pending' (NOT actionable because not connected and not handover)
  // s2: completed, connected, 2 days ago, campaign1, agent1, attempt 2 of q1, duration 45s, followUpStatus 'scheduled' (+ formula-unsafe notes & PII test)
  // s3: busy, today, campaign1, agent1, followUpStatus 'pending' (NOT actionable)
  // s4: handover (also interrupted state after answer! Wait: connected takes priority over interrupted), today, campaign2, agent2, duration 30s, requiresHumanHandover: true, followUpStatus: 'pending' (ACTIONABLE!), conversationLanguage: 'ta-en', simulatedTurnCount: 1
  // s5: opted_out, 2 days ago, campaign2, agent2, duration 15s, optOutDetected: true, followUpStatus: 'not_required', simulatedTurnCount: 0 (falls back to Campaign2 language 'ta')
  // s6: compliance_dry_run (not_applicable), today, campaign1, agent1, followUpStatus: 'pending' (NOT actionable; excluded from connectionRatePct denominator, included in totalCalls!)
  // s7: failed, 20 days ago (excluded from default 7d, included in 30d/all), campaign2, agent2, durationSeconds: null, followUpStatus: 'completed'
  const sessions = await CallSession.create([
    baseSession(1, queues[0], leads[0], campaign1, snap1, {
      campaignLeadId: campLeads[0]._id,
      attemptNumber: 1,
      telephonyState: 'no_answer',
      status: 'failed',
      outcome: 'simulated_failed',
      followUpStatus: 'pending',
      createdAt: twoDaysAgo,
      startedAt: twoDaysAgo,
      endedAt: twoDaysAgo,
      durationSeconds: null,
    }),
    baseSession(2, queues[0], leads[0], campaign1, snap1, {
      campaignLeadId: campLeads[0]._id,
      attemptNumber: 2,
      telephonyState: 'completed',
      status: 'completed',
      outcome: 'simulated_completed',
      conversationLanguage: 'ta',
      simulatedTurnCount: 2,
      followUpStatus: 'scheduled',
      followUpNotes: '+Call back 9876543210 or mail foo@example.com ASAP',
      followUpUpdatedAt: now,
      answeredAt: twoDaysAgo,
      startedAt: twoDaysAgo,
      endedAt: new Date(twoDaysAgo.getTime() + 45000),
      durationSeconds: 45,
      createdAt: now,
    }),
    baseSession(3, queues[1], leads[1], campaign1, snap1, {
      campaignLeadId: campLeads[1]._id,
      attemptNumber: 1,
      telephonyState: 'busy',
      status: 'failed',
      outcome: 'simulated_failed',
      followUpStatus: 'pending',
      simulatedTurnCount: 0,
      createdAt: now,
      startedAt: now,
      endedAt: now,
      durationSeconds: null,
    }),
    baseSession(4, queues[2], leads[2], campaign2, snap2, {
      campaignLeadId: campLeads[2]._id,
      attemptNumber: 1,
      telephonyState: 'handover',
      status: 'interrupted',
      outcome: 'interrupted',
      requiresHumanHandover: true,
      handoverReason: '=Student requested human counselor at 9988776655',
      followUpStatus: 'pending',
      conversationLanguage: 'ta-en',
      simulatedTurnCount: 1,
      answeredAt: now,
      startedAt: now,
      endedAt: new Date(now.getTime() + 30000),
      durationSeconds: 30,
      createdAt: now,
    }),
    baseSession(5, queues[2], leads[2], campaign2, snap2, {
      campaignLeadId: campLeads[2]._id,
      attemptNumber: 2,
      telephonyState: 'opted_out',
      status: 'cancelled',
      outcome: 'cancelled',
      optOutDetected: true,
      followUpStatus: 'not_required',
      simulatedTurnCount: 0,
      answeredAt: twoDaysAgo,
      startedAt: twoDaysAgo,
      endedAt: new Date(twoDaysAgo.getTime() + 15000),
      durationSeconds: 15,
      createdAt: twoDaysAgo,
    }),
    baseSession(6, queues[3], leads[3], campaign1, snap1, {
      campaignLeadId: campLeads[3]._id,
      attemptNumber: 1,
      executionMode: 'compliance_dry_run',
      telephonyProvider: '',
      telephonyState: 'not_applicable',
      status: 'prepared',
      outcome: 'prepared_dry_run',
      followUpStatus: 'pending',
      simulatedTurnCount: 0,
      createdAt: now,
      startedAt: now,
      durationSeconds: null,
    }),
    baseSession(7, queues[3], leads[3], campaign2, snap2, {
      campaignLeadId: campLeads[3]._id,
      attemptNumber: 2,
      telephonyState: 'rejected',
      status: 'failed',
      outcome: 'failed',
      followUpStatus: 'completed',
      simulatedTurnCount: 0,
      createdAt: twentyDaysAgo,
      startedAt: twentyDaysAgo,
      endedAt: twentyDaysAgo,
      durationSeconds: null,
    }),
  ]);

  // Create separate CallAttempts (total 8 attempts vs 7 sessions in 'all', 7 attempts vs 6 sessions in '7d')
  const makeAttempt = (idx, session, status, createdAt) => ({
    callSessionId: session._id,
    callQueueId: session.callQueueId,
    campaignId: session.campaignId,
    campaignLeadId: session.campaignLeadId,
    leadId: session.leadId,
    ...snap1,
    agentId: session.agentId,
    attemptNumber: idx,
    attemptIdempotencyKey: `attempt-key-${idx}`,
    operationId: `attempt-op-${idx}`,
    fenceToken: idx,
    status,
    adapterMode: session.executionMode === 'compliance_dry_run' ? 'disabled' : 'simulated_fastapi',
    createdAt,
    startedAt: createdAt,
    endedAt: createdAt,
  });

  await CallAttempt.create([
    makeAttempt(1, sessions[0], 'no_answer', twoDaysAgo),
    makeAttempt(2, sessions[1], 'completed', now),
    makeAttempt(3, sessions[2], 'busy', now),
    makeAttempt(4, sessions[3], 'interrupted', now),
    makeAttempt(5, sessions[4], 'cancelled', twoDaysAgo),
    makeAttempt(6, sessions[5], 'prepared', now),
    makeAttempt(7, sessions[5], 'prepared', now), // extra attempt on same session to verify session != attempt!
    makeAttempt(8, sessions[6], 'rejected', twentyDaysAgo),
  ]);

  // Seed ConversationTurns:
  // Lead[0]: s1 had 'medium', s2 (latest!) has 'high' -> counted ONCE for Lead[0]!
  // Lead[1]: turn in s3 has language 'en' fallback check + 'high' first then 'low' latest -> NOT counted as interested!
  // Lead[2]: s4 has 'medium' AND callbackRequested: true -> counted ONCE for Lead[2]!
  // Expected distinct interestedStudents in 7d/all = 2 (Lead[0] + Lead[2]), NOT 3+!
  await ConversationTurn.create([
    {
      callSessionId: sessions[0]._id,
      campaignId: campaign1._id,
      leadId: leads[0]._id,
      agentId: agent1._id,
      agentVersion: 1,
      role: 'assistant',
      turnId: 'turn-s1-1',
      turnSequence: 1,
      language: 'ta',
      conversationStage: 'course_guidance',
      content: 'Course details shared.',
      outcomeSummary: { interestLevel: 'medium', callbackRequested: false },
      createdAt: twoDaysAgo,
    },
    {
      callSessionId: sessions[1]._id,
      campaignId: campaign1._id,
      leadId: leads[0]._id,
      agentId: agent1._id,
      agentVersion: 1,
      role: 'assistant',
      turnId: 'turn-s2-1',
      turnSequence: 1,
      language: 'ta',
      conversationStage: 'closing',
      content: 'Confirmed high interest for Full Stack batch.',
      outcomeSummary: { interestLevel: 'high', callbackRequested: true },
      createdAt: now,
    },
    {
      callSessionId: sessions[2]._id,
      campaignId: campaign1._id,
      leadId: leads[1]._id,
      agentId: agent1._id,
      agentVersion: 1,
      role: 'assistant',
      turnId: 'turn-s3-1',
      turnSequence: 1,
      language: 'en',
      conversationStage: 'course_guidance',
      content: 'Initially interested.',
      outcomeSummary: { interestLevel: 'high', callbackRequested: false },
      createdAt: new Date(now.getTime() - 10000),
    },
    {
      callSessionId: sessions[2]._id,
      campaignId: campaign1._id,
      leadId: leads[1]._id,
      agentId: agent1._id,
      agentVersion: 1,
      role: 'assistant',
      turnId: 'turn-s3-2',
      turnSequence: 2,
      language: 'en',
      conversationStage: 'closing',
      content: 'Student decided not to pursue right now.',
      outcomeSummary: { interestLevel: 'low', callbackRequested: false },
      createdAt: now,
    },
    {
      callSessionId: sessions[3]._id,
      campaignId: campaign2._id,
      leadId: leads[2]._id,
      agentId: agent2._id,
      agentVersion: 1,
      role: 'assistant',
      turnId: 'turn-s4-1',
      turnSequence: 1,
      language: 'ta-en',
      conversationStage: 'handover',
      content: 'Connecting to admissions counselor.',
      outcomeSummary: { interestLevel: 'medium', callbackRequested: true },
      createdAt: now,
    },
  ]);

  return {
    admin,
    restrictedAdmin,
    noReportAdmin,
    staffAssigned,
    staffUnassigned,
    campaign1,
    campaign2,
    agent1,
    agent2,
    leads,
    sessions,
  };
}

test('Module 9 Phase 3B Backend Reports, Exports, Permission Sync & Analytics Activation Suite', async (t) => {
  const mongod = await startIsolatedMongod();
  const app = createApp({ enableLoginRateLimit: false });

  t.after(async () => {
    try {
      await clearAllCollections();
    } finally {
      await mongod.stop();
    }
  });

  await t.test('1. Safety locks and RBAC/validation checks on /api/reports/*', async () => {
    assert.equal(LIVE_CALLING_ENABLED, false);
    assert.equal(RECORDING_ENABLED, false);

    await clearAllCollections();
    const fx = await seedAnalyticsFixture();

    const adminToken = await loginBearer(app, fx.admin.email);
    const noReportToken = await loginBearer(app, fx.noReportAdmin.email);
    const staffToken = await loginBearer(app, fx.staffAssigned.email);

    // Unauthenticated rejected 401
    const unauthRes = await request(app).get('/api/reports/overview');
    assert.equal(unauthRes.status, 401);

    // Staff rejected 403
    const staffRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffRes.status, 403);

    const staffExportRes = await request(app)
      .get('/api/reports/export?format=csv&type=calls')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffExportRes.status, 403);

    // Admin without reports:read rejected 403
    const noPermRes = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${noReportToken}`);
    assert.equal(noPermRes.status, 403);

    // Admin with reports:read but WITHOUT reports:export rejected 403 on export
    const restrictedToken = await loginBearer(app, fx.restrictedAdmin.email);
    const exportDeniedRes = await request(app)
      .get('/api/reports/export?format=csv&type=calls')
      .set('Authorization', `Bearer ${restrictedToken}`);
    assert.equal(exportDeniedRes.status, 403);

    // Invalid filters return 400
    for (const qs of [
      '?range=invalid',
      '?campaignId=not-an-objectid',
      '?agentId=bad-id',
      '?dateFrom=2026-02-30',
      '?dateFrom=2026-12-10&dateTo=2026-12-01',
      '?range=7d&dateFrom=2026-12-01',
      '?includeSimulated=maybe',
      '?unknownParam=1',
    ]) {
      const badRes = await request(app)
        .get(`/api/reports/overview${qs}`)
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(badRes.status, 400, `Expected 400 for query ${qs}`);
    }
  });

  await t.test('2. Overview metrics: session vs attempt, dry-run exclusion from rate, duration nulls, distinct interested leads, actionable follow-ups, language fallback', async () => {
    await clearAllCollections();
    const fx = await seedAnalyticsFixture();
    const adminToken = await loginBearer(app, fx.admin.email);

    // Default range (7d): sessions s1..s6 (6 sessions), attempts a1..a7 (7 attempts)
    // Connected: s2 (completed), s4 (handover+answeredAt), s5 (opted_out+answeredAt) => 3
    // Eligible telephony denominator: s1, s2, s3, s4, s5 (excludes dry_run s6!) => 5 => 60.0%
    // Duration samples: s2 (45s), s4 (30s), s5 (15s) => count=3, avg=30.0s (s6 dry_run, s1/s3 null excluded)
    // Distinct interested leads: leads[0] (latest high), leads[2] (medium), leads[1] downgraded high->low => 2!
    // Actionable pending follow-ups: s2 (scheduled) + s4 (pending & connected/handover) => 2! (excludes unreached s1/s3/s6)
    const res7d = await request(app)
      .get('/api/reports/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(res7d.status, 200);
    const b = res7d.body;

    assert.equal(b.isSimulatedOnly, true);
    assert.equal(b.filters.range, '7d');
    assert.equal(b.summary.totalCalls, 6);
    assert.equal(b.summary.totalCallAttempts, 7);
    assert.equal(b.summary.connectedCalls, 3);
    assert.equal(b.summary.eligibleTelephonySessions, 5);
    assert.equal(b.summary.connectionRatePct, 60);
    assert.equal(b.summary.dryRunCalls, 1);
    assert.equal(b.summary.noAnswerCalls, 1);
    assert.equal(b.summary.busyCalls, 1);
    assert.equal(b.summary.rejectedCalls, 0);
    assert.equal(b.summary.avgDurationSec, 30);
    assert.equal(b.summary.durationSampleCount, 3);
    assert.equal(b.summary.interestedStudents, 2);
    assert.equal(b.summary.actionablePendingFollowUps, 2);
    assert.equal(b.summary.pendingFollowUps, 2);
    assert.equal(b.handoverOptOutStats.handoverCount, 1);
    assert.equal(b.handoverOptOutStats.optOutCount, 1);
    assert.equal(b.handoverOptOutStats.callbackRequestedCount, 2);

    // Mutually exclusive outcome buckets sum to totalCalls (6), and s4 is in Connected not Interrupted!
    const bucketSum = b.outcomeBreakdown.buckets.reduce((sum, item) => sum + item.count, 0);
    assert.equal(bucketSum, 6);
    assert.equal(b.outcomeBreakdown.buckets.find((x) => x.key === 'connected').count, 3);
    assert.equal(b.outcomeBreakdown.buckets.find((x) => x.key === 'interrupted').count, 0);
    assert.equal(b.outcomeBreakdown.buckets.find((x) => x.key === 'other_not_applicable').count, 1);

    // Raw followUpBreakdown retains raw status counts separately
    const followMap = Object.fromEntries(b.followUpBreakdown.map((f) => [f.status, f.count]));
    assert.equal(followMap.pending, 4); // s1, s3, s4, s6 raw pending vs 2 actionable!
    assert.equal(followMap.scheduled, 1); // s2
    assert.equal(followMap.not_required, 1); // s5

    // Language fallback:
    // s1 (campaign1 'en', no turns=0 default 'ta-en' -> wait s1 has turn 'ta' -> 'ta')
    // s2 (turnCount=2, 'ta') -> 'ta'
    // s3 (turnCount=0, turn lang 'en' -> 'en')
    // s4 (turnCount=1, 'ta-en' -> 'ta-en')
    // s5 (turnCount=0, campaign2 'ta' -> 'ta')
    // s6 (turnCount=0, campaign1 'en' -> 'en')
    const langMap = Object.fromEntries(b.languageBreakdown.map((l) => [l.language, l.count]));
    assert.equal(langMap.ta, 3);
    assert.equal(langMap.en, 2);
    assert.equal(langMap['ta-en'], 1);

    // Range 'all' includes 20-day-old s7 (rejected) => 7 sessions, 8 attempts
    const resAll = await request(app)
      .get('/api/reports/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resAll.status, 200);
    assert.equal(resAll.body.summary.totalCalls, 7);
    assert.equal(resAll.body.summary.totalCallAttempts, 8);
    assert.equal(resAll.body.summary.rejectedCalls, 1);

    // Custom IST date filter (?dateFrom=YYYY-MM-DD&dateTo=YYYY-MM-DD) isolates today's sessions
    const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
    const resCustom = await request(app)
      .get(`/api/reports/overview?dateFrom=${todayIst}&dateTo=${todayIst}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resCustom.status, 200);
    assert.equal(resCustom.body.summary.totalCalls, 4); // s2, s3, s4, s6 created today

    // Filter by campaignId + verify campaignComparison & queue statuses without retry inflation
    const resCamp1 = await request(app)
      .get(`/api/reports/overview?range=all&campaignId=${fx.campaign1._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resCamp1.status, 200);
    assert.equal(resCamp1.body.summary.totalCalls, 4); // s1, s2, s3, s6
    assert.equal(resCamp1.body.campaignComparison.length, 1);
    assert.equal(resCamp1.body.campaignComparison[0].completedQueueCalls, 1); // q1
    assert.equal(resCamp1.body.campaignComparison[0].remainingQueueCalls, 1); // q2

    // Filter by agentId
    const resAgent2 = await request(app)
      .get(`/api/reports/overview?range=all&agentId=${fx.agent2._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resAgent2.status, 200);
    assert.equal(resAgent2.body.summary.totalCalls, 3); // s4, s5, s7
    assert.equal(resAgent2.body.agentComparison.length, 1);
    assert.equal(resAgent2.body.agentComparison[0].agentName, 'English Counsellor Bot');

    // No duration samples => avgDurationSec returns null cleanly (not 0!)
    const resNoDur = await request(app)
      .get(`/api/reports/overview?range=all&includeSimulated=false`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resNoDur.status, 200);
    assert.equal(resNoDur.body.summary.totalCalls, 0);
    assert.equal(resNoDur.body.summary.totalCallAttempts, 0);
    assert.equal(resNoDur.body.summary.avgDurationSec, null);
    assert.equal(resNoDur.body.summary.connectionRatePct, 0);
  });

  await t.test('3. CSV & XLSX export security, formula escaping, PII redaction, audit log, and 5,000-row limit boundary', async () => {
    await clearAllCollections();
    const fx = await seedAnalyticsFixture();
    const adminToken = await loginBearer(app, fx.admin.email);

    // CSV calls export
    const csvRes = await request(app)
      .get('/api/reports/export?format=csv&type=calls&range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-type'], /text\/csv/);
    assert.match(csvRes.headers['content-disposition'], /attachment; filename="wegrow-calls-report-/);
    assert.equal(csvRes.headers['cache-control'], 'no-store');
    assert.equal(csvRes.headers['x-content-type-options'], 'nosniff');

    const csvText = csvRes.text;
    // Formula injection escaped ('=CMD("calc"))
    assert.ok(csvText.includes("'=CMD"));
    // Masked mobile only; NO raw mobile, NO hash, NO transcript text
    assert.ok(csvText.includes('+91XXXXXX4321'));
    assert.equal(csvText.includes('9876504321'), false);
    assert.equal(csvText.includes('9876543210'), false);
    assert.equal(csvText.includes('Confirmed high interest'), false);

    // CSV followups export redacts PII + escapes leading +/=
    const followCsvRes = await request(app)
      .get('/api/reports/export?format=csv&type=followups&range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(followCsvRes.status, 200);
    assert.equal(followCsvRes.text.includes('9876543210'), false);
    assert.equal(followCsvRes.text.includes('9988776655'), false);
    assert.equal(followCsvRes.text.includes('foo@example.com'), false);
    assert.ok(followCsvRes.text.includes('[REDACTED_PHONE]'));
    assert.ok(followCsvRes.text.includes('[REDACTED_EMAIL]'));

    // XLSX calls export neutralizes formula injection payloads & masks phones
    const xlsxCallsRes = await request(app)
      .get('/api/reports/export?format=xlsx&type=calls&range=all')
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(xlsxCallsRes.status, 200);
    const callsWb = new ExcelJS.Workbook();
    await callsWb.xlsx.load(xlsxCallsRes.body);
    assert.equal(callsWb.worksheets.length, 1);
    const callsSheet = callsWb.worksheets[0];
    const xlsxCellTexts = [];
    callsSheet.eachRow((row) => {
      row.eachCell((cell) => {
        xlsxCellTexts.push(String(cell.value ?? ''));
      });
    });
    assert.ok(xlsxCellTexts.some((val) => val.startsWith("'=CMD")));
    assert.ok(xlsxCellTexts.some((val) => val.includes('+91XXXXXX4321')));
    assert.equal(xlsxCellTexts.some((val) => val.includes('9876504321')), false);

    // XLSX campaigns export produces valid ExcelJS workbook
    const xlsxRes = await request(app)
      .get('/api/reports/export?format=xlsx&type=campaigns&range=all')
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(xlsxRes.status, 200);
    assert.equal(
      xlsxRes.headers['content-type'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body);
    assert.equal(wb.worksheets.length, 1);
    assert.equal(wb.worksheets[0].actualRowCount, 3); // 1 header + 2 campaigns

    const successAudit = await AuditLog.find({ action: 'REPORT_EXPORTED', status: 'success' }).lean();
    assert.equal(successAudit.length, 4);

    // Boundary check: expand to exactly 5,000 sessions -> ALLOWED; 5,001 -> HTTP 400 EXPORT_LIMIT_EXCEEDED without success AuditLog
    const existingCount = await CallSession.countDocuments({});
    const toInsert5000 = 5000 - existingCount;
    const baseTemplate = await CallSession.findById(fx.sessions[0]._id).lean();
    const bulkDocs = [];
    for (let i = 0; i < toInsert5000; i += 1) {
      bulkDocs.push({
        ...baseTemplate,
        _id: new mongoose.Types.ObjectId(),
        dispatchIdempotencyKey: `bulk-limit-dispatch-${i}`,
        attemptNumber: 100 + i,
      });
    }
    await CallSession.collection.insertMany(bulkDocs, { ordered: false });

    const exactLimitRes = await request(app)
      .get('/api/reports/export?format=csv&type=calls&range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(exactLimitRes.status, 200);
    assert.equal(exactLimitRes.headers['x-report-row-count'], '5000');

    await CallSession.collection.insertOne({
      ...baseTemplate,
      _id: new mongoose.Types.ObjectId(),
      dispatchIdempotencyKey: 'bulk-limit-dispatch-5001',
      attemptNumber: 99999,
    });

    const beforeFailAuditCount = await AuditLog.countDocuments({ action: 'REPORT_EXPORTED' });
    const overLimitRes = await request(app)
      .get('/api/reports/export?format=csv&type=calls&range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(overLimitRes.status, 400);
    assert.equal(overLimitRes.body.code, 'EXPORT_LIMIT_EXCEEDED');

    const afterFailAuditCount = await AuditLog.countDocuments({ action: 'REPORT_EXPORTED' });
    assert.equal(afterFailAuditCount, beforeFailAuditCount);

    // Concurrent-insert TOCTOU overflow guard: even if countDocuments saw <= 5,000 before a 5,001st insert,
    // both CSV and XLSX cursors apply .limit(MAX_REPORT_EXPORT_ROWS + 1) and reject with 400 EXPORT_LIMIT_EXCEEDED
    const origCountDocuments = CallSession.countDocuments;
    const origQueryLimit = mongoose.Query.prototype.limit;
    const recordedLimits = [];
    try {
      CallSession.countDocuments = async () => 5000;
      mongoose.Query.prototype.limit = function trackedLimit(val) {
        recordedLimits.push(val);
        return origQueryLimit.call(this, val);
      };

      const raceCsvRes = await request(app)
        .get('/api/reports/export?format=csv&type=calls&range=all')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(raceCsvRes.status, 400);
      assert.equal(raceCsvRes.body.code, 'EXPORT_LIMIT_EXCEEDED');

      const raceXlsxRes = await request(app)
        .get('/api/reports/export?format=xlsx&type=calls&range=all')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(raceXlsxRes.status, 400);
      assert.equal(raceXlsxRes.body.code, 'EXPORT_LIMIT_EXCEEDED');

      // Also verify campaign export cursor applies .limit(5001)
      const campXlsxRes = await request(app)
        .get('/api/reports/export?format=xlsx&type=campaigns&range=all')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(campXlsxRes.status, 200);
      assert.equal(recordedLimits.filter((v) => v === 5001).length, 3);

      const afterRaceFailAuditCount = await AuditLog.countDocuments({ action: 'REPORT_EXPORTED' });
      assert.equal(afterRaceFailAuditCount, beforeFailAuditCount + 1); // Only the successful 2-row campaigns export logged
    } finally {
      CallSession.countDocuments = origCountDocuments;
      mongoose.Query.prototype.limit = origQueryLimit;
    }
  });

  await t.test('4. Standard Admin report permission synchronization & Staff/restricted isolation', async () => {
    await clearAllCollections();
    const passwordHash = await hashPassword(COMMON_PASS);

    const standardPreReportAdmin = await User.create({
      name: 'Legacy Standard Admin',
      email: 'std.admin@wegrow.local',
      passwordHash,
      role: ROLES.ADMIN,
      permissions: [...STANDARD_PRE_REPORT_ADMIN_PERMISSIONS, 'custom:future_tag'],
      createdBy: new mongoose.Types.ObjectId(),
      isActive: true,
    });

    const restrictedAdmin = await User.create({
      name: 'Custom Restricted Admin',
      email: 'custom.restricted@wegrow.local',
      passwordHash,
      role: ROLES.ADMIN,
      permissions: [PERMISSIONS.DASHBOARD_READ, PERMISSIONS.USERS_READ],
      createdBy: new mongoose.Types.ObjectId(),
      isActive: true,
    });

    const staffUser = await User.create({
      name: 'Normal Staff',
      email: 'normal.staff@wegrow.local',
      passwordHash,
      role: ROLES.STAFF,
      permissions: [...STAFF_ASSIGNABLE_PERMISSIONS],
      createdBy: new mongoose.Types.ObjectId(),
      isActive: true,
    });

    assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.REPORTS_READ), false);
    assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.REPORTS_EXPORT), false);

    const firstSync = await syncStandardAdminReportPermissions();
    assert.equal(firstSync.updatedCount, 1);

    // Repeat sync must be idempotent
    const secondSync = await syncBootstrapAdminPermissions();
    assert.equal(secondSync.updatedCount, 0);

    const updatedStd = await User.findById(standardPreReportAdmin._id).lean();
    assert.ok(updatedStd.permissions.includes(PERMISSIONS.REPORTS_READ));
    assert.ok(updatedStd.permissions.includes(PERMISSIONS.REPORTS_EXPORT));
    assert.ok(updatedStd.permissions.includes('custom:future_tag'));

    const untouchedRestricted = await User.findById(restrictedAdmin._id).lean();
    assert.deepEqual(untouchedRestricted.permissions, [
      PERMISSIONS.DASHBOARD_READ,
      PERMISSIONS.USERS_READ,
    ]);

    const untouchedStaff = await User.findById(staffUser._id).lean();
    assert.equal(untouchedStaff.permissions.includes(PERMISSIONS.REPORTS_READ), false);
    assert.equal(untouchedStaff.permissions.includes(PERMISSIONS.REPORTS_EXPORT), false);
  });

  await t.test('5. Dashboard & Campaign live activation parity, privacy, and Staff scoping', async () => {
    await clearAllCollections();
    const fx = await seedAnalyticsFixture();
    const adminToken = await loginBearer(app, fx.admin.email);
    const staffAssignedToken = await loginBearer(app, fx.staffAssigned.email);

    const [dashRes, reportRes] = await Promise.all([
      request(app).get('/api/dashboard/overview?range=7d').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/reports/overview?range=7d').set('Authorization', `Bearer ${adminToken}`),
    ]);
    assert.equal(dashRes.status, 200);
    assert.equal(reportRes.status, 200);

    const dash = dashRes.body;
    const rep = reportRes.body;

    assert.equal(dash.moduleAvailability.calls, true);
    assert.equal(dash.callAnalytics.available, true);
    assert.equal(dash.callAnalytics.isSimulatedOnly, true);
    assert.equal(dash.kpis.totalCalls.value, rep.summary.totalCalls);
    assert.equal(dash.kpis.connectedCalls.value, rep.summary.connectedCalls);
    assert.equal(dash.kpis.interestedStudents.value, rep.summary.interestedStudents);
    assert.equal(dash.kpis.pendingFollowUps.value, rep.summary.pendingFollowUps);
    assert.equal(dash.callAnalytics.avgDurationSec, rep.summary.avgDurationSec);

    // Recent call activities are privacy-safe (no raw phone, no hash, no tokens, no transcripts)
    assert.ok(Array.isArray(dash.recentActivities.calls));
    assert.equal(dash.recentActivities.calls.length, 6);
    const serialized = JSON.stringify(dash.recentActivities.calls);
    assert.equal(serialized.includes('9876504321'), false);
    assert.equal(serialized.includes('dialedMobileHash'), false);
    assert.equal(serialized.includes('pendingTurnLeaseToken'), false);
    assert.equal(serialized.includes('terminationClaimToken'), false);
    assert.equal(serialized.includes('Confirmed high interest'), false);

    // Campaign analytics live without double-counting retries & respects Staff scoping
    const adminCamp1 = await request(app)
      .get(`/api/campaigns/${fx.campaign1._id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminCamp1.status, 200);
    assert.equal(adminCamp1.body.analytics.callMetrics.available, true);
    assert.equal(adminCamp1.body.analytics.callMetrics.completedCalls, 1);
    assert.equal(adminCamp1.body.analytics.callMetrics.remainingCalls, 1);
    assert.equal(adminCamp1.body.analytics.callMetrics.totalCalls, 4);

    // Assigned Staff can view assigned campaign callMetrics; unassigned campaign is 403
    const staffCampList = await request(app)
      .get('/api/campaigns')
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffCampList.status, 200);
    assert.equal(staffCampList.body.items.length, 1);
    assert.equal(staffCampList.body.items[0].analytics.callMetrics.available, true);

    const staffUnassignedCamp = await request(app)
      .get(`/api/campaigns/${fx.campaign2._id}`)
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffUnassignedCamp.status, 403);
  });
});
