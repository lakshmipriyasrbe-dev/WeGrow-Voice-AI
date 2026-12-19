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
const {
  DEFAULT_TIMEZONE,
  isValidIanaTimezone,
  extractCalendarDateKey,
  validateCallingWindow,
  validateCampaignSchedule,
  isFutureStartDate,
  evaluateCampaignScheduleForActivation,
} = require('../src/utils/campaignSchedule');
const {
  CAMPAIGN_STATUSES,
  canTransitionCampaignStatus,
  isEditableCampaignStatus,
  validateCampaignStatusTransition,
} = require('../src/utils/campaignLifecycle');
const {
  CAMPAIGN_MAX_BULK_SELECTION_LEADS,
  EXCLUSION_REASONS,
  evaluateLeadCampaignEligibility,
  summarizeLeadEligibilityAndConsent,
  maskMobileNumber,
  projectCampaignLeadForRole,
} = require('../src/utils/campaignEligibility');
const {
  createCampaignSchema,
  updateCampaignSchema,
  campaignLeadSelectionSchema,
} = require('../src/validators/campaignValidator');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const Lead = require('../src/models/Lead');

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
          // Ignore unlink race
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

test('Campaign permissions assign campaigns:read to Staff and restrict create/update to Admin', () => {
  const adminPerms = getDefaultPermissionsForRole(ROLES.ADMIN);
  const staffPerms = getDefaultPermissionsForRole(ROLES.STAFF);

  assert.ok(adminPerms.includes(PERMISSIONS.CAMPAIGNS_READ));
  assert.ok(adminPerms.includes(PERMISSIONS.CAMPAIGNS_CREATE));
  assert.ok(adminPerms.includes(PERMISSIONS.CAMPAIGNS_UPDATE));

  assert.ok(staffPerms.includes(PERMISSIONS.CAMPAIGNS_READ));
  assert.ok(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.CAMPAIGNS_READ));
  assert.equal(staffPerms.includes(PERMISSIONS.CAMPAIGNS_CREATE), false);
  assert.equal(staffPerms.includes(PERMISSIONS.CAMPAIGNS_UPDATE), false);
  assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.CAMPAIGNS_CREATE), false);
  assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.CAMPAIGNS_UPDATE), false);
});

test('Calendar date normalization preserves Asia/Kolkata calendar dates against UTC offset shift', () => {
  assert.equal(DEFAULT_TIMEZONE, 'Asia/Kolkata');
  assert.equal(extractCalendarDateKey('2026-12-15', 'Asia/Kolkata'), '2026-12-15');
  // 2026-12-15T00:00:00+05:30 in UTC is 2026-12-14T18:30:00.000Z — must still resolve to 2026-12-15
  assert.equal(
    extractCalendarDateKey('2026-12-15T00:00:00+05:30', 'Asia/Kolkata'),
    '2026-12-15'
  );
  assert.equal(
    extractCalendarDateKey(new Date('2026-12-14T18:30:00.000Z'), 'Asia/Kolkata'),
    '2026-12-15'
  );

  // Invalid calendar dates must be rejected
  assert.throws(() => extractCalendarDateKey('2026-02-30', 'Asia/Kolkata'), /valid calendar date/i);
  assert.throws(() => extractCalendarDateKey('15-12-2026', 'Asia/Kolkata'), /YYYY-MM-DD/i);

  const futureCheck = isFutureStartDate(
    '2026-12-20',
    'Asia/Kolkata',
    new Date('2026-12-11T10:00:00+05:30')
  );
  assert.equal(futureCheck, true);
});

test('Calling window and timezone validators reject invalid timezones, windows, and date ranges', () => {
  assert.equal(isValidIanaTimezone('Asia/Kolkata'), true);
  assert.equal(isValidIanaTimezone('UTC'), true);
  assert.equal(isValidIanaTimezone('Mars/Olympus'), false);
  assert.equal(isValidIanaTimezone('+05:30'), false);
  assert.equal(isValidIanaTimezone(''), false);

  assert.throws(
    () => validateCallingWindow({ startTime: '09:30', endTime: '19:30', timezone: 'Mars/Base' }),
    /Invalid calling window timezone/i
  );
  assert.throws(
    () => validateCallingWindow({ startTime: '18:00', endTime: '09:00', timezone: 'Asia/Kolkata' }),
    /later than/i
  );
  assert.throws(
    () => validateCallingWindow({ startTime: '25:00', endTime: '26:00' }),
    /HH:mm/i
  );
  assert.throws(
    () => validateCallingWindow({ startTime: '09:30', endTime: '18:00', allowedDays: [] }),
    /at least one calling day/i
  );

  assert.throws(
    () =>
      validateCampaignSchedule({
        startDate: '2026-12-20',
        endDate: '2026-12-15',
      }),
    /on or after startDate/i
  );
});

test('Campaign Zod validators validate inputs, forbid direct status patches, and enforce bulk bounds', () => {
  const validPayload = createCampaignSchema.parse({
    name: 'December Admissions Tamil',
    objective: 'Qualify Python & Data Science student leads',
    language: 'ta',
    startDate: '2026-12-15',
    endDate: '2026-12-30',
  });
  assert.equal(validPayload.callingWindow.timezone, 'Asia/Kolkata');

  assert.throws(() =>
    createCampaignSchema.parse({
      name: 'Invalid Window',
      objective: 'Test',
      language: 'en',
      startDate: '2026-12-15',
      endDate: '2026-12-20',
      callingWindow: { startTime: '19:00', endTime: '10:00', timezone: 'Asia/Kolkata' },
    })
  );

  // Direct status update in PATCH schema must be rejected (.strict())
  assert.throws(() => updateCampaignSchema.parse({ status: 'active' }));

  // Max individual lead IDs enforced
  const tooManyIds = Array.from({ length: 501 }, () => new mongoose.Types.ObjectId().toString());
  assert.throws(() =>
    campaignLeadSelectionSchema.parse({ mode: 'individual', leadIds: tooManyIds })
  );
  assert.equal(CAMPAIGN_MAX_BULK_SELECTION_LEADS, 10000);
});

test('Campaign lifecycle validates status transitions, pre-start date blocks, and zero-lead confirmation', () => {
  assert.deepEqual(CAMPAIGN_STATUSES, ['draft', 'active', 'paused', 'completed', 'cancelled']);

  assert.equal(canTransitionCampaignStatus('draft', 'active'), true);
  assert.equal(canTransitionCampaignStatus('draft', 'paused'), false);
  assert.equal(canTransitionCampaignStatus('active', 'paused'), true);
  assert.equal(canTransitionCampaignStatus('paused', 'active'), true);
  assert.equal(canTransitionCampaignStatus('completed', 'active'), false);
  assert.equal(canTransitionCampaignStatus('cancelled', 'active'), false);

  assert.equal(isEditableCampaignStatus('draft'), true);
  assert.equal(isEditableCampaignStatus('active'), true);
  assert.equal(isEditableCampaignStatus('paused'), true);
  assert.equal(isEditableCampaignStatus('completed'), false);
  assert.equal(isEditableCampaignStatus('cancelled'), false);

  const futureCampaign = {
    status: 'draft',
    startDateKey: '2026-12-20',
    endDateKey: '2026-12-30',
    callingWindow: { startTime: '09:30', endTime: '19:30', timezone: 'Asia/Kolkata', allowedDays: ['mon'] },
  };
  const nowBeforeStart = new Date('2026-12-11T10:00:00+05:30');
  const preStartCheck = evaluateCampaignScheduleForActivation(futureCampaign, nowBeforeStart);
  assert.equal(preStartCheck.allowed, false);
  assert.equal(preStartCheck.code, 'BEFORE_START_DATE');

  const blockedTransition = validateCampaignStatusTransition({
    campaign: futureCampaign,
    targetStatus: 'active',
    eligibleLeadsCount: 10,
    now: nowBeforeStart,
  });
  assert.equal(blockedTransition.valid, false);
  assert.equal(blockedTransition.code, 'BEFORE_START_DATE');

  // On start date with 0 eligible leads: requires explicit confirmEmpty = true
  const onStartDate = new Date('2026-12-20T00:15:00+05:30');
  const unconfirmedZero = validateCampaignStatusTransition({
    campaign: futureCampaign,
    targetStatus: 'active',
    eligibleLeadsCount: 0,
    confirmEmpty: false,
    now: onStartDate,
  });
  assert.equal(unconfirmedZero.valid, false);
  assert.equal(unconfirmedZero.code, 'CONFIRM_EMPTY_REQUIRED');

  const confirmedZero = validateCampaignStatusTransition({
    campaign: futureCampaign,
    targetStatus: 'active',
    eligibleLeadsCount: 0,
    confirmEmpty: true,
    now: onStartDate,
  });
  assert.equal(confirmedZero.valid, true);
});

test('Campaign eligibility separates eligibility from verified calling consent and masks Staff PII server-side', () => {
  const unknownConsentLead = {
    _id: new mongoose.Types.ObjectId(),
    studentName: 'Kavya',
    rawMobile: '9876543210',
    normalizedMobile: '+919876543210',
    status: 'new',
    doNotCall: false,
    consentStatus: 'unknown',
    notes: 'Confidential counselor note',
  };
  const unknownEval = evaluateLeadCampaignEligibility(unknownConsentLead);
  assert.equal(unknownEval.isCampaignEligible, true);
  assert.equal(unknownEval.consentStatus, 'unknown');
  assert.equal(unknownEval.hasVerifiedCallingConsent, false);
  assert.equal(unknownEval.isAuthorizedForFutureCalling, false);

  const grantedNoEvidenceLead = {
    ...unknownConsentLead,
    consentStatus: 'granted',
    consentSource: '',
    consentEvidenceRef: '',
  };
  const missingEvidenceEval = evaluateLeadCampaignEligibility(grantedNoEvidenceLead);
  assert.equal(missingEvidenceEval.isCampaignEligible, true);
  assert.equal(missingEvidenceEval.hasVerifiedCallingConsent, false);
  assert.equal(missingEvidenceEval.isAuthorizedForFutureCalling, false);

  const grantedWithEvidenceLead = {
    ...unknownConsentLead,
    consentStatus: 'granted',
    consentSource: 'web_enquiry_form',
    consentEvidenceRef: 'FORM-2026-101',
  };
  const verifiedEval = evaluateLeadCampaignEligibility(grantedWithEvidenceLead);
  assert.equal(verifiedEval.isCampaignEligible, true);
  assert.equal(verifiedEval.hasVerifiedCallingConsent, true);
  assert.equal(verifiedEval.isAuthorizedForFutureCalling, true);

  const dncLead = {
    ...grantedWithEvidenceLead,
    doNotCall: true,
    status: 'opted_out',
    consentStatus: 'opted_out',
  };
  const dncEval = evaluateLeadCampaignEligibility(dncLead);
  assert.equal(dncEval.isCampaignEligible, false);
  assert.ok(dncEval.exclusionReasons.includes(EXCLUSION_REASONS.DO_NOT_CALL));
  assert.ok(dncEval.exclusionReasons.includes(EXCLUSION_REASONS.OPTED_OUT));
  assert.equal(dncEval.hasVerifiedCallingConsent, false);
  assert.equal(dncEval.isAuthorizedForFutureCalling, false);

  const summary = summarizeLeadEligibilityAndConsent([
    unknownConsentLead,
    grantedNoEvidenceLead,
    grantedWithEvidenceLead,
    dncLead,
    { status: 'invalid', doNotCall: false, consentStatus: 'unknown' },
    { status: 'converted', doNotCall: false, consentStatus: 'unknown' },
  ]);
  assert.equal(summary.totalSelectedLeads, 6);
  assert.equal(summary.eligibleLeads, 3);
  assert.equal(summary.excludedLeads, 3);
  assert.equal(summary.authorizedForFutureCallingCount, 1);
  assert.equal(summary.consentBreakdown.unknown, 3);
  assert.equal(summary.consentBreakdown.grantedMissingEvidence, 1);
  assert.equal(summary.consentBreakdown.grantedWithEvidence, 1);
  assert.equal(summary.consentBreakdown.optedOut, 1);

  assert.equal(maskMobileNumber('+919876543210'), '+91XXXXXX3210');

  const staffView = projectCampaignLeadForRole({
    membership: { _id: 'mem1', campaignId: 'camp1', selectionMode: 'filter', createdAt: new Date() },
    lead: grantedWithEvidenceLead,
    viewerRole: ROLES.STAFF,
  });
  assert.equal(staffView.maskedMobile, '+91XXXXXX3210');
  assert.equal(staffView.consentStatus, 'granted');
  assert.equal(staffView.hasVerifiedCallingConsent, undefined);
  assert.equal(staffView.normalizedMobile, undefined);
  assert.equal(staffView.rawMobile, undefined);
  assert.equal(staffView.notes, undefined);
  assert.equal(staffView.consentSource, undefined);
  assert.equal(staffView.consentEvidenceRef, undefined);

  const adminView = projectCampaignLeadForRole({
    membership: { _id: 'mem1', campaignId: 'camp1', selectionMode: 'filter', createdAt: new Date() },
    lead: grantedWithEvidenceLead,
    viewerRole: ROLES.ADMIN,
  });
  assert.equal(adminView.normalizedMobile, '+919876543210');
  assert.equal(adminView.hasVerifiedCallingConsent, true);
});

test('Campaign and CampaignLead models enforce defaults, indexes, and duplicate membership protection', async () => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  try {
    assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
    await Promise.all([Campaign.deleteMany({}), CampaignLead.deleteMany({}), Lead.deleteMany({})]);
    await Promise.all([Campaign.syncIndexes(), CampaignLead.syncIndexes()]);

    const dummyAdminId = new mongoose.Types.ObjectId();
    const dummyStaffId = new mongoose.Types.ObjectId();

    const campaign = await Campaign.create({
      name: 'Tanglish January Outreach',
      objective: 'Initial course enquiry qualification',
      language: 'ta-en',
      startDate: '2026-12-15T00:00:00+05:30',
      endDate: '2026-12-25',
      assignedStaff: [dummyStaffId, dummyStaffId], // duplicate should deduplicate
      createdBy: dummyAdminId,
      updatedBy: dummyAdminId,
    });

    assert.equal(campaign.status, 'draft');
    assert.equal(campaign.callingWindow.timezone, 'Asia/Kolkata');
    assert.equal(campaign.callingWindow.startTime, '09:30');
    assert.equal(campaign.callingWindow.endTime, '19:30');
    assert.equal(campaign.startDateKey, '2026-12-15');
    assert.equal(campaign.endDateKey, '2026-12-25');
    assert.equal(campaign.assignedStaff.length, 1);

    const lead = await Lead.create({
      studentName: 'Arjun',
      rawMobile: '9876543211',
      normalizedMobile: '+919876543211',
      source: 'manual',
    });

    await CampaignLead.create({
      campaignId: campaign._id,
      leadId: lead._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: dummyAdminId,
    });

    await assert.rejects(
      () =>
        CampaignLead.create({
          campaignId: campaign._id,
          leadId: lead._id,
          selectionMode: 'filter',
          eligibilityAtSelection: 'eligible',
          addedBy: dummyAdminId,
        }),
      (err) => err && err.code === 11000
    );

    const [campaignIndexes, membershipIndexes] = await Promise.all([
      Campaign.collection.indexes(),
      CampaignLead.collection.indexes(),
    ]);

    assert.ok(campaignIndexes.some((idx) => idx.key.status === 1 && idx.key.createdAt === -1));
    assert.ok(campaignIndexes.some((idx) => idx.key.assignedStaff === 1 && idx.key.status === 1));
    assert.ok(
      membershipIndexes.some(
        (idx) => idx.key.campaignId === 1 && idx.key.leadId === 1 && idx.unique === true
      )
    );
  } finally {
    await Promise.all([Campaign.deleteMany({}), CampaignLead.deleteMany({}), Lead.deleteMany({})]);
    await disconnectDB();
    releaseTestDbLock();
  }
});
