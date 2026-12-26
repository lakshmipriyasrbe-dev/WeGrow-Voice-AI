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
const User = require('../src/models/User');
const RevokedToken = require('../src/models/RevokedToken');
const AuditLog = require('../src/models/AuditLog');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');
const CallQueue = require('../src/models/CallQueue');
const ConversationTurn = require('../src/models/ConversationTurn');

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

async function clearTestCollections() {
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  await Promise.all([
    User.deleteMany({}),
    RevokedToken.deleteMany({}),
    AuditLog.deleteMany({}),
    Campaign.deleteMany({}),
    CampaignLead.deleteMany({}),
    CallSession.deleteMany({}),
    CallAttempt.deleteMany({}),
    CallQueue.deleteMany({}),
    ConversationTurn.deleteMany({}),
  ]);
}

test('Module 2 Dashboard Backend API Suite (wegrow_voice_ai_test)', async (t) => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  const app = createApp({ enableLoginRateLimit: false });
  const adminEmail = 'dash.admin1@wegrow.local';
  const staffEmail = 'dash.staff1@wegrow.local';
  const commonPassphrase = 'green campus morning sunshine';
  let adminToken = '';
  let staffToken = '';

  t.after(async () => {
    try {
      await clearTestCollections();
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  });

  await t.test('Setup isolated users and backdated audit logs in test database', async () => {
    await clearTestCollections();
    const passwordHash = await hashPassword(commonPassphrase);

    // 2 active Admins, 2 active Staff, 1 inactive Staff (total 5 users, 4 active)
    const [admin1] = await User.create([
      {
        name: 'Dashboard Admin 1',
        email: adminEmail,
        passwordHash,
        role: ROLES.ADMIN,
        permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
        isActive: true,
      },
      {
        name: 'Dashboard Admin 2',
        email: 'dash.admin2@wegrow.local',
        passwordHash,
        role: ROLES.ADMIN,
        permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
        isActive: true,
      },
      {
        name: 'Dashboard Staff 1',
        email: staffEmail,
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: true,
      },
      {
        name: 'Dashboard Staff 2',
        email: 'dash.staff2@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: true,
      },
      {
        name: 'Inactive Staff',
        email: 'dash.inactive@wegrow.local',
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: false,
      },
    ]);

    const now = Date.now();
    await AuditLog.insertMany([
      {
        actorId: admin1._id,
        actorEmail: adminEmail,
        actorRole: ROLES.ADMIN,
        action: 'USER_CREATED',
        resourceType: 'user',
        resourceId: 'sample-1',
        status: 'success',
        ipAddress: '10.0.0.5',
        userAgent: 'TestAgent/1.0',
        details: { sensitiveInternalNote: 'should-not-leak' },
        createdAt: new Date(now), // today
      },
      {
        actorId: admin1._id,
        actorEmail: staffEmail,
        actorRole: ROLES.STAFF,
        action: 'LOGIN_FAILED',
        resourceType: 'auth',
        status: 'failure',
        ipAddress: '10.0.0.6',
        userAgent: 'TestAgent/1.0',
        details: { reason: 'invalid_password' },
        createdAt: new Date(now - 3 * 24 * 60 * 60 * 1000), // 3 days ago (within 7d)
      },
      {
        actorEmail: 'attacker@example.com',
        actorRole: ROLES.STAFF,
        action: 'ACCESS_DENIED',
        resourceType: 'rbac',
        status: 'failure',
        ipAddress: '10.0.0.7',
        createdAt: new Date(now - 15 * 24 * 60 * 60 * 1000), // 15 days ago (within 30d)
      },
      {
        actorEmail: adminEmail,
        actorRole: ROLES.ADMIN,
        action: 'LOGIN_SUCCESS',
        resourceType: 'auth',
        status: 'success',
        createdAt: new Date(now - 45 * 24 * 60 * 60 * 1000), // 45 days ago (all only)
      },
    ]);

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: adminEmail, password: commonPassphrase });
    assert.equal(adminLogin.status, 200);
    adminToken = adminLogin.body.token;

    const staffLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: staffEmail, password: commonPassphrase });
    assert.equal(staffLogin.status, 200);
    staffToken = staffLogin.body.token;
  });

  await t.test('1. Unauthenticated request returns HTTP 401', async () => {
    const res = await request(app).get('/api/dashboard/overview');
    assert.equal(res.status, 401);
  });

  await t.test('2-3. Admin gets HTTP 200 and Staff receives HTTP 403', async () => {
    const staffRes = await request(app)
      .get('/api/dashboard/overview')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffRes.status, 403);

    const adminRes = await request(app)
      .get('/api/dashboard/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminRes.status, 200);
  });

  await t.test('4-5. Invalid range returns HTTP 400 and default range is 7d', async () => {
    const invalidRes = await request(app)
      .get('/api/dashboard/overview?range=invalid_window')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(invalidRes.status, 400);

    const defaultRes = await request(app)
      .get('/api/dashboard/overview')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.body.range, '7d');
  });

  await t.test('6-10. Team summary, sanitized security events, unimplemented flags, and zero fake data', async () => {
    const res = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(res.status, 200);

    const body = res.body;

    // 6. Team summary matches actual User records in test DB
    assert.deepEqual(body.teamSummary, {
      totalUsers: 5,
      activeUsers: 4,
      activeAdmins: 2,
      activeStaff: 2,
      inactiveUsers: 1,
    });

    // 7-8. Recent security events contain real AuditLog records with only sanitized fields
    assert.ok(Array.isArray(body.recentActivities.securityEvents));
    assert.ok(body.recentActivities.securityEvents.length >= 4);

    const allowedKeys = new Set([
      '_id',
      'action',
      'status',
      'actorEmail',
      'actorRole',
      'resourceType',
      'createdAt',
    ]);
    for (const event of body.recentActivities.securityEvents) {
      for (const key of Object.keys(event)) {
        assert.ok(allowedKeys.has(key), `Unexpected field exposed in securityEvent: ${key}`);
      }
      assert.equal(event.ipAddress, undefined);
      assert.equal(event.userAgent, undefined);
      assert.equal(event.details, undefined);
      assert.equal(event.actorId, undefined);
    }

    // 9. Active modules (auth, leads, campaigns, aiAgents, calls) and live zero-state call metrics
    assert.deepEqual(body.moduleAvailability, {
      auth: true,
      leads: true,
      campaigns: true,
      aiAgents: true,
      calls: true,
    });

    assert.equal(body.kpis.totalLeads.available, true);
    assert.equal(typeof body.kpis.totalLeads.value, 'number');
    assert.equal(body.kpis.convertedAdmissions.available, true);
    assert.equal(typeof body.kpis.convertedAdmissions.value, 'number');

    for (const kpiKey of [
      'totalCalls',
      'connectedCalls',
      'interestedStudents',
      'pendingFollowUps',
    ]) {
      assert.equal(body.kpis[kpiKey].available, true);
      assert.equal(body.kpis[kpiKey].value, 0);
    }

    // 10. Real zero-state call analytics returned cleanly without fake sample records
    assert.equal(body.callAnalytics.available, true);
    assert.equal(body.callAnalytics.isSimulatedOnly, true);
    assert.deepEqual(body.callAnalytics.callsByDay, []);
    assert.deepEqual(body.callAnalytics.connectionBreakdown, {
      connected: 0,
      unansweredOrFailed: 0,
      dryRunExcluded: 0,
      eligibleTelephonySessions: 0,
      connectionRatePct: 0,
    });
    assert.ok(Array.isArray(body.callAnalytics.outcomes));
    assert.equal(body.callAnalytics.outcomes.length, 8);
    assert.equal(body.callAnalytics.avgDurationSec, null);

    assert.equal(body.leadAnalytics.available, true);
    assert.ok(Array.isArray(body.leadAnalytics.byStatus));
    assert.ok(Array.isArray(body.leadAnalytics.bySource));
    assert.ok(Array.isArray(body.leadAnalytics.byCourse));
    assert.ok(body.leadAnalytics.conversionSummary);

    assert.equal(body.campaignOverview.available, true);
    assert.deepEqual(body.campaignOverview.summary, {
      totalCampaigns: 0,
      draft: 0,
      active: 0,
      paused: 0,
      completed: 0,
      cancelled: 0,
    });
    assert.deepEqual(body.campaignOverview.items, []);

    assert.deepEqual(body.recentActivities.calls, []);
    assert.ok(Array.isArray(body.recentActivities.leads));
    assert.deepEqual(body.recentActivities.campaigns, []);
  });

  await t.test('11. Date-range filtering accurately scopes securitySummary and events', async () => {
    const [todayRes, sevenDayRes, thirtyDayRes, allRes] = await Promise.all([
      request(app).get('/api/dashboard/overview?range=today').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/dashboard/overview?range=7d').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/dashboard/overview?range=30d').set('Authorization', `Bearer ${adminToken}`),
      request(app).get('/api/dashboard/overview?range=all').set('Authorization', `Bearer ${adminToken}`),
    ]);

    assert.equal(todayRes.status, 200);
    assert.equal(sevenDayRes.status, 200);
    assert.equal(thirtyDayRes.status, 200);
    assert.equal(allRes.status, 200);

    // Today: includes 1 ACCESS_DENIED generated by Staff 403 test today, excludes 3d/15d/45d events
    assert.equal(todayRes.body.securitySummary.loginFailedCount, 0);
    assert.equal(todayRes.body.securitySummary.accessDeniedCount, 1);

    // 7d: adds 3d LOGIN_FAILED, excludes 15d ACCESS_DENIED and 45d LOGIN_SUCCESS
    assert.equal(sevenDayRes.body.securitySummary.loginFailedCount, 1);
    assert.equal(sevenDayRes.body.securitySummary.accessDeniedCount, 1);

    // 30d: adds 15d ACCESS_DENIED, excludes 45d LOGIN_SUCCESS
    assert.equal(thirtyDayRes.body.securitySummary.loginFailedCount, 1);
    assert.equal(thirtyDayRes.body.securitySummary.accessDeniedCount, 2);

    // All: includes 45d LOGIN_SUCCESS (+2 from setup admin/staff logins = 3)
    assert.ok(
      allRes.body.securitySummary.loginSuccessCount >
        thirtyDayRes.body.securitySummary.loginSuccessCount
    );
    assert.ok(
      allRes.body.securitySummary.totalEventsInRange >
        thirtyDayRes.body.securitySummary.totalEventsInRange
    );
  });

  await t.test('Admin missing dashboard:read permission is rejected with HTTP 403', async () => {
    const passwordHash = await hashPassword(commonPassphrase);
    const restrictedAdminEmail = 'dash.restricted.admin@wegrow.local';
    await User.create({
      name: 'Restricted Admin',
      email: restrictedAdminEmail,
      passwordHash,
      role: ROLES.ADMIN,
      permissions: [PERMISSIONS.USERS_READ],
      isActive: true,
    });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: restrictedAdminEmail, password: commonPassphrase });
    assert.equal(loginRes.status, 200);

    const deniedRes = await request(app)
      .get('/api/dashboard/overview')
      .set('Authorization', `Bearer ${loginRes.body.token}`);
    assert.equal(deniedRes.status, 403);
  });
});
