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
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/utils/password');
const { getDefaultPermissionsForRole, ROLES, PERMISSIONS } = require('../src/config/permissions');
const { getTodayCalendarDateKey, DEFAULT_TIMEZONE } = require('../src/utils/campaignSchedule');
const User = require('../src/models/User');
const RevokedToken = require('../src/models/RevokedToken');
const AuditLog = require('../src/models/AuditLog');
const Lead = require('../src/models/Lead');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');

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

function shiftCalendarDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

async function clearAllTestCollections() {
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  await Promise.all([
    CampaignLead.deleteMany({}),
    Campaign.deleteMany({}),
    Lead.deleteMany({}),
    User.deleteMany({}),
    RevokedToken.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
}

test('Module 4 Campaign Management Backend API Suite (wegrow_voice_ai_test)', async (t) => {
  await acquireTestDbLock();
  let rsHandle;
  try {
    rsHandle = await startIsolatedMongod({ replicaSet: true, rsName: 'rsCampaignsTest' });
  } catch (err) {
    releaseTestDbLock();
    throw err;
  }

  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  const app = createApp({ enableLoginRateLimit: false });
  const todayIst = getTodayCalendarDateKey(DEFAULT_TIMEZONE);
  const yesterdayIst = shiftCalendarDateKey(todayIst, -1);
  const threeDaysAgoIst = shiftCalendarDateKey(todayIst, -3);
  const tomorrowIst = shiftCalendarDateKey(todayIst, 1);
  const nextWeekIst = shiftCalendarDateKey(todayIst, 7);

  const passphrase = 'tamil nadu sunrise campus';
  let adminUser;
  let staffAssigned;
  let staffUnassigned;
  let staffInactive;
  let staffNoLeadsRead;
  let adminToken = '';
  let staffAssignedToken = '';
  let staffUnassignedToken = '';
  let staffNoLeadsReadToken = '';

  let activeWindowCampaignId = '';
  let futureCampaignId = '';
  let sampleLeadNewId = '';
  let sampleLeadOptOutId = '';

  t.after(async () => {
    try {
      await clearAllTestCollections();
    } finally {
      await rsHandle.stop();
      releaseTestDbLock();
    }
  });

  await t.test('Setup Admin, Staff variants, and sample Leads in test database', async () => {
    await clearAllTestCollections();
    await Promise.all([Campaign.syncIndexes(), CampaignLead.syncIndexes(), Lead.syncIndexes()]);
    const passwordHash = await hashPassword(passphrase);

    [adminUser, staffAssigned, staffUnassigned, staffInactive, staffNoLeadsRead] = await User.create([
      {
        name: 'Campaign Admin',
        email: 'camp.admin@wegrow.local',
        passwordHash,
        role: ROLES.ADMIN,
        permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
        isActive: true,
      },
      {
        name: 'Assigned Staff',
        email: 'camp.staff1@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: true,
      },
      {
        name: 'Unassigned Staff',
        email: 'camp.staff2@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: true,
      },
      {
        name: 'Inactive Staff',
        email: 'camp.inactive@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: false,
      },
      {
        name: 'No Leads Read Staff',
        email: 'camp.noleads@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: [PERMISSIONS.CAMPAIGNS_READ, PERMISSIONS.DASHBOARD_READ],
        isActive: true,
      },
    ]);

    const login = async (email) => {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Auth-Client', 'bearer')
        .send({ email, password: passphrase });
      assert.equal(res.status, 200);
      return res.body.token;
    };

    adminToken = await login(adminUser.email);
    staffAssignedToken = await login(staffAssigned.email);
    staffUnassignedToken = await login(staffUnassigned.email);
    staffNoLeadsReadToken = await login(staffNoLeadsRead.email);

    const createdLeads = await Lead.create([
      {
        studentName: 'Arun Prakash',
        rawMobile: '9876543210',
        normalizedMobile: '+919876543210',
        course: 'Full Stack Web',
        qualification: 'B.E CSE',
        preferredLanguage: 'ta',
        source: 'excel_upload',
        status: 'new',
        consentStatus: 'unknown',
        notes: 'Sensitive admission counselor note',
        createdBy: adminUser._id,
      },
      {
        studentName: 'Meena Sundaram',
        rawMobile: '9876543211',
        normalizedMobile: '+919876543211',
        course: 'Data Science',
        qualification: 'B.Sc Maths',
        preferredLanguage: 'en',
        source: 'csv_upload',
        status: 'new',
        consentStatus: 'granted',
        consentSource: 'web_form',
        consentEvidenceRef: 'WEB-REF-0091',
        consentRecordedAt: new Date(),
        createdBy: adminUser._id,
      },
      {
        studentName: 'Kavin OptedOut',
        rawMobile: '9876543212',
        normalizedMobile: '+919876543212',
        course: 'Full Stack Web',
        preferredLanguage: 'ta-en',
        source: 'manual',
        status: 'opted_out',
        doNotCall: true,
        consentStatus: 'opted_out',
        optOutReason: 'Student requested DNC',
        createdBy: adminUser._id,
      },
      {
        studentName: 'Nithya Converted',
        rawMobile: '9876543213',
        normalizedMobile: '+919876543213',
        course: 'Full Stack Web',
        preferredLanguage: 'ta',
        source: 'manual',
        status: 'converted',
        consentStatus: 'unknown',
        createdBy: adminUser._id,
      },
      {
        studentName: 'Deepak Invalid',
        rawMobile: '9876543214',
        normalizedMobile: '+919876543214',
        course: 'Cloud Computing',
        preferredLanguage: 'en',
        source: 'manual',
        status: 'invalid',
        consentStatus: 'unknown',
        createdBy: adminUser._id,
      },
      {
        studentName: 'Surya UnverifiedConsent',
        rawMobile: '9876543215',
        normalizedMobile: '+919876543215',
        course: 'Full Stack Web',
        preferredLanguage: 'ta',
        source: 'csv_upload',
        status: 'new',
        consentStatus: 'unknown',
        createdBy: adminUser._id,
      },
    ]);

    sampleLeadNewId = String(createdLeads[0]._id);
    sampleLeadOptOutId = String(createdLeads[2]._id);
  });

  await t.test('1. CRUD, Staff options, validation, pagination, filtering, and RBAC scoping', async () => {
    // Unauthenticated & missing CSRF checks
    const unauthRes = await request(app).get('/api/campaigns');
    assert.equal(unauthRes.status, 401);

    // Browser cookie session without CSRF token must be blocked
    const cookieAgent = request.agent(app);
    const csrfTokenRes = await cookieAgent
      .get('/api/auth/csrf-token')
      .set('Origin', 'http://localhost:5173');
    const loginCookieRes = await cookieAgent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfTokenRes.body.csrfToken)
      .send({ email: adminUser.email, password: passphrase });
    assert.equal(loginCookieRes.status, 200);

    const missingCsrfCreate = await cookieAgent
      .post('/api/campaigns')
      .set('Origin', 'http://localhost:5173')
      .send({
        name: 'No CSRF Campaign',
        objective: 'Should fail CSRF',
        language: 'ta',
        startDate: todayIst,
        endDate: nextWeekIst,
      });
    assert.equal(missingCsrfCreate.status, 403);

    // Staff options endpoint returns only active staff with campaigns:read
    const staffOptsRes = await request(app)
      .get('/api/campaigns/staff-options')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(staffOptsRes.status, 200);
    const optIds = staffOptsRes.body.items.map((u) => String(u._id));
    assert.ok(optIds.includes(String(staffAssigned._id)));
    assert.ok(optIds.includes(String(staffUnassigned._id)));
    assert.equal(optIds.includes(String(staffInactive._id)), false);

    // Staff blocked from staff-options and campaign creation
    const staffOptsDenied = await request(app)
      .get('/api/campaigns/staff-options')
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffOptsDenied.status, 403);

    const staffCreateDenied = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${staffAssignedToken}`)
      .send({
        name: 'Staff Attempt',
        objective: 'Denied',
        language: 'ta',
        startDate: todayIst,
        endDate: nextWeekIst,
      });
    assert.equal(staffCreateDenied.status, 403);

    // Reject inactive staff or Admin user in assignedStaff
    const inactiveAssignRes = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bad Staff Assign',
        objective: 'Check inactive staff block',
        language: 'en',
        startDate: todayIst,
        endDate: nextWeekIst,
        assignedStaff: [String(staffInactive._id)],
      });
    assert.equal(inactiveAssignRes.status, 400);

    const adminAsStaffRes = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bad Role Assign',
        objective: 'Check non-staff block',
        language: 'en',
        startDate: todayIst,
        endDate: nextWeekIst,
        assignedStaff: [String(adminUser._id)],
      });
    assert.equal(adminAsStaffRes.status, 400);

    // Invalid dates/windows/timezones rejected
    const badScheduleRes = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bad Timezone',
        objective: 'Check invalid tz',
        language: 'ta',
        startDate: todayIst,
        endDate: nextWeekIst,
        callingWindow: { startTime: '09:30', endTime: '19:30', timezone: 'Mars/Base' },
      });
    assert.equal(badScheduleRes.status, 400);

    // Admin creates Campaign 1 (today -> nextWeek, assigned to staffAssigned & staffNoLeadsRead)
    const createRes1 = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Tamil Full Stack Drive',
        description: 'Active window batch outreach',
        objective: 'Qualify Full Stack leads in Tamil',
        language: 'ta',
        startDate: todayIst,
        endDate: nextWeekIst,
        assignedStaff: [String(staffAssigned._id), String(staffNoLeadsRead._id)],
      });
    assert.equal(createRes1.status, 201);
    activeWindowCampaignId = createRes1.body.campaign._id;
    assert.equal(createRes1.body.campaign.status, 'draft');
    assert.equal(createRes1.body.campaign.startDateKey, todayIst);
    assert.equal(createRes1.body.campaign.callingWindow.timezone, 'Asia/Kolkata');

    // Admin creates Campaign 2 (future start date, assigned to nobody)
    const createRes2 = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'English Cloud Upcoming',
        objective: 'Future cloud batch',
        language: 'en',
        startDate: tomorrowIst,
        endDate: nextWeekIst,
        assignedStaff: [],
      });
    assert.equal(createRes2.status, 201);
    futureCampaignId = createRes2.body.campaign._id;
    assert.equal(createRes2.body.campaign.status, 'draft');

    // Admin sees both; filtering & pagination work
    const adminListRes = await request(app)
      .get('/api/campaigns?page=1&limit=1&language=ta&search=Full')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminListRes.status, 200);
    assert.equal(adminListRes.body.items.length, 1);
    assert.equal(adminListRes.body.pagination.total, 1);

    // Assigned Staff sees only Campaign 1; Unassigned Staff sees 0 and receives 403 on direct ID access
    const staff1List = await request(app)
      .get('/api/campaigns')
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staff1List.status, 200);
    assert.equal(staff1List.body.items.length, 1);
    assert.equal(staff1List.body.items[0]._id, activeWindowCampaignId);

    const staff2List = await request(app)
      .get('/api/campaigns')
      .set('Authorization', `Bearer ${staffUnassignedToken}`);
    assert.equal(staff2List.status, 200);
    assert.equal(staff2List.body.items.length, 0);

    const staff2DirectGet = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}`)
      .set('Authorization', `Bearer ${staffUnassignedToken}`);
    assert.equal(staff2DirectGet.status, 403);

    // Direct status change via PATCH must be rejected
    const directStatusPatch = await request(app)
      .patch(`/api/campaigns/${activeWindowCampaignId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'active' });
    assert.equal(directStatusPatch.status, 400);

    // Valid PATCH updates metadata and records audit without altering status
    const validPatch = await request(app)
      .patch(`/api/campaigns/${activeWindowCampaignId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ description: 'Updated batch description' });
    assert.equal(validPatch.status, 200);
    assert.equal(validPatch.body.campaign.description, 'Updated batch description');
  });

  await t.test('2. Lead selection preview, duplicate/opt-out safety, and consent separation', async () => {
    // Preview by filter matches Full Stack Web leads (Arun new/unknown, Kavin opted_out, Nithya converted, Surya new/unknown)
    const previewRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/leads/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        mode: 'filter',
        filters: { course: 'Full Stack Web' },
      });
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.matchedCount, 4);
    assert.equal(previewRes.body.eligibleCount, 2); // Arun + Surya
    assert.equal(previewRes.body.excludedCount, 2); // Kavin opted_out + Nithya converted
    assert.equal(previewRes.body.authorizedForFutureCallingCount, 0); // Neither has verified consent!
    assert.equal(previewRes.body.consentBreakdown.unknown, 3); // Arun + Surya + Nithya (converted)
    assert.equal(previewRes.body.consentBreakdown.optedOut, 1);
    assert.match(previewRes.body.callingConsentNotice, /does not authorize outbound calling/i);

    // Confirm preview made zero DB writes to CampaignLead and left Lead untouched
    const memCountAfterPreview = await CampaignLead.countDocuments({ campaignId: activeWindowCampaignId });
    assert.equal(memCountAfterPreview, 0);
    const arunBefore = await Lead.findById(sampleLeadNewId).lean();
    assert.equal(arunBefore.consentStatus, 'unknown');

    // Commit filter selection (excludes Kavin opted_out and Nithya converted by default)
    const commitRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/leads`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        mode: 'filter',
        filters: { course: 'Full Stack Web' },
      });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.body.summary.matchedCount, 4);
    assert.equal(commitRes.body.summary.addedCount, 2);
    assert.equal(commitRes.body.summary.eligibleAddedCount, 2);
    assert.equal(commitRes.body.summary.excludedSkippedCount, 2);
    assert.equal(commitRes.body.analytics.eligibleLeads, 2);
    assert.equal(commitRes.body.analytics.consentBreakdown.unknown, 2);
    assert.equal(commitRes.body.analytics.authorizedForFutureCallingCount, 0);

    // Individual selection adding Meena (granted + evidence) and concurrent duplicate add of Arun + Meena
    const meenaLead = await Lead.findOne({ normalizedMobile: '+919876543211' }).lean();
    const [concurrentA, concurrentB] = await Promise.all([
      request(app)
        .post(`/api/campaigns/${activeWindowCampaignId}/leads`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ mode: 'individual', leadIds: [sampleLeadNewId, String(meenaLead._id)] }),
      request(app)
        .post(`/api/campaigns/${activeWindowCampaignId}/leads`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ mode: 'individual', leadIds: [sampleLeadNewId, String(meenaLead._id)] }),
    ]);
    assert.equal(concurrentA.status, 200);
    assert.equal(concurrentB.status, 200);
    assert.equal(
      concurrentA.body.summary.addedCount + concurrentB.body.summary.addedCount,
      1
    );

    const totalMembersNow = await CampaignLead.countDocuments({ campaignId: activeWindowCampaignId });
    assert.equal(totalMembersNow, 3); // Arun, Surya, Meena

    // Verify Lead records were NOT modified (Arun still unknown consent, Kavin still opted_out)
    const [arunAfter, kavinAfter] = await Promise.all([
      Lead.findById(sampleLeadNewId).lean(),
      Lead.findById(sampleLeadOptOutId).lean(),
    ]);
    assert.equal(arunAfter.consentStatus, 'unknown');
    assert.equal(kavinAfter.doNotCall, true);
    assert.equal(kavinAfter.status, 'opted_out');
  });

  await t.test('3. Staff campaign lead access, permission parity, and server-side PII masking', async () => {
    // Staff without leads:read receives 403 on campaign leads even if assigned
    const missingLeadsPermRes = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads`)
      .set('Authorization', `Bearer ${staffNoLeadsReadToken}`);
    assert.equal(missingLeadsPermRes.status, 403);

    // Unassigned Staff with both permissions still gets 403
    const unassignedRes = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads`)
      .set('Authorization', `Bearer ${staffUnassignedToken}`);
    assert.equal(unassignedRes.status, 403);

    // Assigned Staff with campaigns:read + leads:read gets masked PII projection only
    const staffLeadsRes = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads?eligibility=eligible&page=1&limit=10`)
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffLeadsRes.status, 200);
    assert.equal(staffLeadsRes.body.items.length, 3);

    for (const row of staffLeadsRes.body.items) {
      assert.match(row.maskedMobile, /^\+91XXXXXX\d{4}$/);
      assert.ok(['unknown', 'granted', 'opted_out'].includes(row.consentStatus));
      assert.equal(row.hasVerifiedCallingConsent, undefined);
      assert.equal(row.rawMobile, undefined);
      assert.equal(row.normalizedMobile, undefined);
      assert.equal(row.notes, undefined);
      assert.equal(row.consentSource, undefined);
      assert.equal(row.consentEvidenceRef, undefined);
      assert.equal(row.consentRecordedAt, undefined);
      assert.equal(row.optOutReason, undefined);
      assert.equal(row.uploadFileId, undefined);
    }

    // Staff mobile search cannot probe hidden phone numbers
    const staffMobileProbe = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads?search=9876543210`)
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffMobileProbe.status, 200);
    assert.equal(staffMobileProbe.body.items.length, 0);

    // Admin sees full normalizedMobile and hasVerifiedCallingConsent on the same endpoint
    const adminLeadsRes = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads?page=1&limit=10`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminLeadsRes.status, 200);
    const adminArun = adminLeadsRes.body.items.find((r) => r.studentName === 'Arun Prakash');
    const adminMeena = adminLeadsRes.body.items.find((r) => r.studentName === 'Meena Sundaram');
    assert.ok(adminArun);
    assert.equal(adminArun.normalizedMobile, '+919876543210');
    assert.equal(adminArun.hasVerifiedCallingConsent, false);
    assert.ok(adminMeena);
    assert.equal(adminMeena.normalizedMobile, '+919876543211');
    assert.equal(adminMeena.hasVerifiedCallingConsent, true);

    // Live Module 3 opt-out immediately marks Arun as Excluded in Campaign analytics without modifying CampaignLead manually
    const optOutRes = await request(app)
      .post(`/api/leads/${sampleLeadNewId}/opt-out`)
      .set('Authorization', `Bearer ${staffAssignedToken}`)
      .send({ reason: 'Student asked not to call' });
    assert.equal(optOutRes.status, 200);

    const detailAfterOptOut = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(detailAfterOptOut.status, 200);
    assert.equal(detailAfterOptOut.body.analytics.totalSelectedLeads, 3);
    assert.equal(detailAfterOptOut.body.analytics.eligibleLeads, 2); // Surya + Meena
    assert.equal(detailAfterOptOut.body.analytics.excludedLeads, 1); // Arun opted out

    const excludedListRes = await request(app)
      .get(`/api/campaigns/${activeWindowCampaignId}/leads?eligibility=excluded`)
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(excludedListRes.status, 200);
    assert.equal(excludedListRes.body.items.length, 1);
    assert.equal(excludedListRes.body.items[0].studentName, 'Arun Prakash');
    assert.ok(excludedListRes.body.items[0].exclusionReasons.includes('do_not_call'));
  });

  await t.test('4. Selection bounds (>500 individual, >10000 bulk), batch processing, partial failure & retry', async (tSub) => {
    const boundCampaignRes = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Bulk Scale Test Campaign',
        objective: 'Verify bounded batch selection',
        language: 'ta-en',
        startDate: todayIst,
        endDate: nextWeekIst,
      });
    assert.equal(boundCampaignRes.status, 201);
    const bulkCampId = boundCampaignRes.body.campaign._id;

    // Individual > 500 IDs rejected
    const over500Ids = Array.from({ length: 501 }, () => new mongoose.Types.ObjectId().toString());
    const overIndRes = await request(app)
      .post(`/api/campaigns/${bulkCampId}/leads`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'individual', leadIds: over500Ids });
    assert.equal(overIndRes.status, 400);

    // Bulk insert 1,100 leads directly into test DB to test >500 multi-batch cursor & partial failure
    const bulkLeadDocs = [];
    for (let i = 0; i < 1100; i += 1) {
      const mobileDigits = String(7000000000 + i);
      bulkLeadDocs.push({
        studentName: `Bulk Student ${i}`,
        rawMobile: mobileDigits,
        normalizedMobile: `+91${mobileDigits}`,
        course: 'BatchScaleCourse',
        preferredLanguage: 'ta',
        source: 'csv_upload',
        status: 'new',
        doNotCall: false,
        consentStatus: 'unknown',
      });
    }
    await Lead.collection.insertMany(bulkLeadDocs);

    // Simulate transient DB failure on the 2nd CampaignLead.insertMany batch
    const origInsertMany = CampaignLead.insertMany.bind(CampaignLead);
    let callCount = 0;
    tSub.mock.method(CampaignLead, 'insertMany', async (docs, opts) => {
      callCount += 1;
      if (callCount === 2) {
        const transientErr = new Error('Simulated batch 2 failure');
        throw transientErr;
      }
      return origInsertMany(docs, opts);
    });

    const partialFailRes = await request(app)
      .post(`/api/campaigns/${bulkCampId}/leads`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'filter', filters: { course: 'BatchScaleCourse' } });

    assert.equal(partialFailRes.status, 500);
    assert.equal(partialFailRes.body.partialFailure, true);
    assert.equal(partialFailRes.body.summary.addedCount, 500);
    assert.equal(partialFailRes.body.summary.failedCount, 500);
    assert.equal(partialFailRes.body.summary.batchesProcessed, 1);

    // Restore mock and retry cleanly — first 500 skipped as alreadyInCampaign, remaining 600 added across batches 2 & 3
    tSub.mock.restoreAll();

    const retryRes = await request(app)
      .post(`/api/campaigns/${bulkCampId}/leads`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'filter', filters: { course: 'BatchScaleCourse' } });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.summary.matchedCount, 1100);
    assert.equal(retryRes.body.summary.alreadyInCampaignCount, 500);
    assert.equal(retryRes.body.summary.addedCount, 600);
    assert.equal(retryRes.body.summary.batchesProcessed, 3);
    assert.equal(retryRes.body.analytics.totalSelectedLeads, 1100);

    // Insert 9,000 more leads (total > 10,000) to verify 10,000 bulk limit rejection in preview & add
    const extraDocs = [];
    for (let i = 1100; i < 10105; i += 1) {
      const mobileDigits = String(7000000000 + i);
      extraDocs.push({
        studentName: `Overflow Student ${i}`,
        rawMobile: mobileDigits,
        normalizedMobile: `+91${mobileDigits}`,
        course: 'BatchScaleCourse',
        preferredLanguage: 'ta',
        source: 'csv_upload',
        status: 'new',
        doNotCall: false,
        consentStatus: 'unknown',
      });
    }
    await Lead.collection.insertMany(extraDocs);

    const overLimitPreview = await request(app)
      .post(`/api/campaigns/${bulkCampId}/leads/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'filter', filters: { course: 'BatchScaleCourse' } });
    assert.equal(overLimitPreview.status, 400);
    assert.match(overLimitPreview.body.message, /10000/);

    const overLimitAdd = await request(app)
      .post(`/api/campaigns/${bulkCampId}/leads`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ mode: 'filter', filters: { course: 'BatchScaleCourse' } });
    assert.equal(overLimitAdd.status, 400);
    assert.match(overLimitAdd.body.message, /10000/);
  });

  await t.test('5. Lifecycle transitions, schedule guards, zero-lead confirm, concurrency, and removal', async () => {
    // Future-start campaign cannot be activated before its startDateKey
    const preStartRes = await request(app)
      .post(`/api/campaigns/${futureCampaignId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmEmpty: true });
    assert.equal(preStartRes.status, 400);
    assert.equal(preStartRes.body.code, 'BEFORE_START_DATE');

    // Empty campaign (0 eligible leads) cannot be activated without confirmEmpty: true
    const emptyCampRes = await request(app)
      .post('/api/campaigns')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Empty Eligible Campaign',
        objective: 'Test zero lead confirm',
        language: 'en',
        startDate: todayIst,
        endDate: nextWeekIst,
      });
    assert.equal(emptyCampRes.status, 201);
    const emptyCampId = emptyCampRes.body.campaign._id;

    // Even if client tries to spoof eligibleLeads in body, server computes 0 and blocks
    const unconfirmedEmpty = await request(app)
      .post(`/api/campaigns/${emptyCampId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ eligibleLeads: 999 });
    assert.equal(unconfirmedEmpty.status, 400);
    assert.equal(unconfirmedEmpty.body.code, 'CONFIRM_EMPTY_REQUIRED');

    // With explicit confirmEmpty: true, activation succeeds
    const confirmedEmpty = await request(app)
      .post(`/api/campaigns/${emptyCampId}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmEmpty: true });
    assert.equal(confirmedEmpty.status, 200);
    assert.equal(confirmedEmpty.body.campaign.status, 'active');

    // Staff cannot activate/pause/resume/cancel
    const staffPauseDenied = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/pause`)
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffPauseDenied.status, 403);

    // Concurrent activation on activeWindowCampaignId: only one succeeds, racing request returns 409
    const [actA, actB] = await Promise.all([
      request(app)
        .post(`/api/campaigns/${activeWindowCampaignId}/activate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
      request(app)
        .post(`/api/campaigns/${activeWindowCampaignId}/activate`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({}),
    ]);
    const actStatuses = [actA.status, actB.status].sort();
    assert.deepEqual(actStatuses, [200, 409]);

    // Pause -> Resume -> Complete
    const pauseRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/pause`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.body.campaign.status, 'paused');

    const resumeRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/resume`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resumeRes.status, 200);
    assert.equal(resumeRes.body.campaign.status, 'active');

    // Past end-date checks for activate and resume
    const expiredDraft = await Campaign.create({
      name: 'Expired Draft',
      objective: 'Test after endDate block',
      language: 'ta',
      startDate: threeDaysAgoIst,
      endDate: yesterdayIst,
      status: 'draft',
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    });
    const afterEndActivate = await request(app)
      .post(`/api/campaigns/${expiredDraft._id}/activate`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ confirmEmpty: true });
    assert.equal(afterEndActivate.status, 400);
    assert.equal(afterEndActivate.body.code, 'AFTER_END_DATE');

    const expiredPaused = await Campaign.create({
      name: 'Expired Paused',
      objective: 'Test resume after endDate block',
      language: 'ta',
      startDate: threeDaysAgoIst,
      endDate: yesterdayIst,
      status: 'paused',
      createdBy: adminUser._id,
      updatedBy: adminUser._id,
    });
    const afterEndResume = await request(app)
      .post(`/api/campaigns/${expiredPaused._id}/resume`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});
    assert.equal(afterEndResume.status, 400);
    assert.equal(afterEndResume.body.code, 'AFTER_END_DATE');

    // Lead removal removes membership only and keeps Lead document intact
    const removeLeadRes = await request(app)
      .delete(`/api/campaigns/${activeWindowCampaignId}/leads/${sampleLeadNewId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(removeLeadRes.status, 200);
    assert.equal(removeLeadRes.body.analytics.totalSelectedLeads, 2);
    const leadStillExists = await Lead.findById(sampleLeadNewId).lean();
    assert.ok(leadStillExists);

    const missingMemberDelete = await request(app)
      .delete(`/api/campaigns/${activeWindowCampaignId}/leads/${sampleLeadNewId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(missingMemberDelete.status, 404);

    // Complete activeWindowCampaignId and verify terminal state locks edits/adds/transitions
    const completeRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/complete`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.body.campaign.status, 'completed');

    const editCompletedRes = await request(app)
      .patch(`/api/campaigns/${activeWindowCampaignId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ description: 'Should fail terminal lock' });
    assert.equal(editCompletedRes.status, 409);

    const pauseCompletedRes = await request(app)
      .post(`/api/campaigns/${activeWindowCampaignId}/pause`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(pauseCompletedRes.status, 409);

    // Cancel future campaign and verify terminal state
    const cancelRes = await request(app)
      .post(`/api/campaigns/${futureCampaignId}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Course batch postponed' });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.campaign.status, 'cancelled');
    assert.equal(cancelRes.body.campaign.cancellationReason, 'Course batch postponed');

    const resumeCancelledRes = await request(app)
      .post(`/api/campaigns/${futureCampaignId}/resume`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(resumeCancelledRes.status, 409);
  });

  await t.test('6. PII-free campaign Audit Logs and live Dashboard overview integration', async () => {
    const campaignAudits = await AuditLog.find({ resourceType: 'campaign' }).lean();
    const actions = new Set(campaignAudits.map((log) => log.action));

    for (const expectedAction of [
      'CAMPAIGN_CREATED',
      'CAMPAIGN_UPDATED',
      'CAMPAIGN_STAFF_ASSIGNED',
      'CAMPAIGN_LEADS_ADDED',
      'CAMPAIGN_LEAD_REMOVED',
      'CAMPAIGN_ACTIVATED',
      'CAMPAIGN_PAUSED',
      'CAMPAIGN_RESUMED',
      'CAMPAIGN_COMPLETED',
      'CAMPAIGN_CANCELLED',
    ]) {
      assert.ok(actions.has(expectedAction), `Missing audit action: ${expectedAction}`);
    }

    for (const log of campaignAudits) {
      const serialized = JSON.stringify(log.details || {});
      assert.equal(serialized.includes('9876543210'), false);
      assert.equal(serialized.includes('Arun Prakash'), false);
      assert.equal(serialized.includes('WEB-REF-0091'), false);
      assert.equal(serialized.includes('Sensitive admission counselor note'), false);
    }

    // Staff cannot access Admin dashboard
    const staffDash = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${staffAssignedToken}`);
    assert.equal(staffDash.status, 403);

    // Admin dashboard shows real campaign summary, items, recent campaign activities, and null call metrics
    const dashRes = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashRes.status, 200);

    const body = dashRes.body;
    assert.equal(body.moduleAvailability.campaigns, true);
    assert.equal(body.moduleAvailability.calls, true);
    assert.equal(body.moduleAvailability.aiAgents, true);
    assert.equal(body.campaignOverview.available, true);
    assert.ok(body.campaignOverview.summary.totalCampaigns >= 5);
    assert.equal(body.campaignOverview.summary.completed, 1);
    assert.equal(body.campaignOverview.summary.cancelled, 1);
    assert.ok(body.campaignOverview.summary.active >= 1);
    assert.ok(Array.isArray(body.campaignOverview.items));
    assert.ok(body.campaignOverview.items.length >= 5);

    for (const item of body.campaignOverview.items) {
      assert.equal(typeof item.completedCalls, 'number');
      assert.equal(typeof item.remainingCalls, 'number');
      assert.equal(item.callStatsAvailable, true);
    }

    assert.ok(Array.isArray(body.recentActivities.campaigns));
    assert.ok(body.recentActivities.campaigns.length >= 1);
    for (const evt of body.recentActivities.campaigns) {
      assert.equal(evt.details, undefined);
      assert.equal(evt.ipAddress, undefined);
    }

    // Lead and call metrics invariants
    assert.equal(body.kpis.totalLeads.available, true);
    assert.equal(body.kpis.totalCalls.available, true);
    assert.equal(typeof body.kpis.totalCalls.value, 'number');
  });
});
