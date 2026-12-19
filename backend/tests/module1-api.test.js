const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4'; // Fast hashing in tests only
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.LOGIN_RATE_LIMIT_WINDOW_MS = '60000';
process.env.LOGIN_RATE_LIMIT_MAX = '3';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { createApp } = require('../src/app');
const { seedInitialAdmin, syncBootstrapAdminPermissions } = require('../src/utils/seedAdmin');
const User = require('../src/models/User');
const RevokedToken = require('../src/models/RevokedToken');
const AuditLog = require('../src/models/AuditLog');
const { PERMISSIONS, ROLES } = require('../src/config/permissions');

const ADMIN_EMAIL = 'admin@wegrow.local';
const ADMIN_PASS = 'tamil nadu sunrise campus';
const STAFF_EMAIL = 'staff1@wegrow.local';
const STAFF_PASS = 'blue ocean lotus garden';

async function clearTestCollections() {
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  await Promise.all([
    User.deleteMany({}),
    RevokedToken.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
}

async function getCsrfContext(agent, origin = 'http://localhost:5173') {
  const res = await agent.get('/api/auth/csrf-token').set('Origin', origin);
  assert.equal(res.status, 200);
  assert.ok(res.body.csrfToken);
  return res.body.csrfToken;
}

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

test('Module 1 Backend Integration Suite (wegrow_voice_ai_test)', async (t) => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  t.after(async () => {
    try {
      await clearTestCollections();
      await disconnectDB();
    } finally {
      releaseTestDbLock();
    }
  });

  await t.test('Seed script creates initial Admin once and rejects duplicate seeding', async () => {
    await clearTestCollections();

    const first = await seedInitialAdmin({
      name: 'Primary Admin',
      email: ADMIN_EMAIL,
      password: ADMIN_PASS,
    });
    assert.equal(first.created, true);

    const second = await seedInitialAdmin({
      name: 'Duplicate Admin',
      email: 'other@wegrow.local',
      password: ADMIN_PASS,
    });
    assert.equal(second.created, false);
    assert.equal(second.reason, 'admin_already_exists');

    const adminInDb = await User.findOne({ email: ADMIN_EMAIL }).select('+passwordHash');
    assert.ok(adminInDb);
    assert.notEqual(adminInDb.passwordHash, ADMIN_PASS);
    assert.equal(adminInDb.role, ROLES.ADMIN);

    const seedAudit = await AuditLog.findOne({ action: 'INITIAL_ADMIN_CREATED' });
    assert.ok(seedAudit);
    assert.equal(seedAudit.status, 'success');

    // Legacy bootstrap Admin missing new module permissions gets synced without altering custom/staff accounts
    await User.updateOne(
      { email: ADMIN_EMAIL },
      { $set: { permissions: [PERMISSIONS.USERS_READ, PERMISSIONS.DASHBOARD_READ] } }
    );
    await User.create({
      name: 'Restricted Admin',
      email: 'restricted.admin@wegrow.local',
      passwordHash: adminInDb.passwordHash,
      role: ROLES.ADMIN,
      permissions: [PERMISSIONS.USERS_READ],
      createdBy: adminInDb._id,
      isActive: true,
    });

    const syncRes = await syncBootstrapAdminPermissions();
    assert.equal(syncRes.updatedCount, 1);

    const syncedBootstrap = await User.findOne({ email: ADMIN_EMAIL }).lean();
    assert.ok(syncedBootstrap.permissions.includes(PERMISSIONS.LEADS_IMPORT));
    assert.ok(syncedBootstrap.permissions.includes(PERMISSIONS.LEADS_CREATE));

    const restrictedAdmin = await User.findOne({ email: 'restricted.admin@wegrow.local' }).lean();
    assert.deepEqual(restrictedAdmin.permissions, [PERMISSIONS.USERS_READ]);

    const syncAudit = await AuditLog.findOne({ action: 'ADMIN_PERMISSIONS_SYNCED' });
    assert.ok(syncAudit);
    await User.deleteOne({ email: 'restricted.admin@wegrow.local' });
  });

  await t.test('Origin validation and signed session-bound CSRF protect browser login and mutations', async () => {
    const app = createApp({ enableLoginRateLimit: false });
    const agent = request.agent(app);

    // 1. Disallowed Origin blocked on login
    const badOriginRes = await agent
      .post('/api/auth/login')
      .set('Origin', 'https://evil-attacker.example')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(badOriginRes.status, 403);

    // 2. Missing CSRF token blocked on browser login
    const missingCsrfRes = await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(missingCsrfRes.status, 403);

    // 3. Valid CSRF token allows login and sets HttpOnly SameSite=Lax cookie
    const preLoginCsrf = await getCsrfContext(agent);
    const loginRes = await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', preLoginCsrf)
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });

    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.user.email, ADMIN_EMAIL);
    assert.equal(loginRes.body.user.passwordHash, undefined);
    assert.ok(loginRes.body.csrfToken);

    const setCookies = loginRes.headers['set-cookie'] || [];
    const authCookieHeader = setCookies.find((c) => c.startsWith('wg_auth='));
    assert.ok(authCookieHeader);
    assert.match(authCookieHeader, /HttpOnly/i);
    assert.match(authCookieHeader, /SameSite=Lax/i);

    // 4. Pre-login CSRF token must NOT work after login (session-binding rotated)
    const oldCsrfMutation = await agent
      .post('/api/users')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', preLoginCsrf)
      .send({ name: 'Test', email: 'x@wegrow.local', password: STAFF_PASS, role: 'staff' });
    assert.equal(oldCsrfMutation.status, 403);

    // 5. Session-bound CSRF token works for /api/auth/me and user creation
    const meRes = await agent.get('/api/auth/me');
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.user.email, ADMIN_EMAIL);

    const postLoginCsrf = loginRes.body.csrfToken;
    const createStaffRes = await agent
      .post('/api/users')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', postLoginCsrf)
      .send({
        name: 'Staff Member',
        email: STAFF_EMAIL,
        password: STAFF_PASS,
        role: 'staff',
      });
    assert.equal(createStaffRes.status, 201);
    assert.equal(createStaffRes.body.user.role, 'staff');

    // 6. Logout revokes token so old cookie can no longer access /api/auth/me
    const savedCookie = authCookieHeader.split(';')[0];
    const logoutRes = await agent
      .post('/api/auth/logout')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', postLoginCsrf);
    assert.equal(logoutRes.status, 200);

    const replayAfterLogout = await request(app)
      .get('/api/auth/me')
      .set('Cookie', savedCookie);
    assert.equal(replayAfterLogout.status, 401);
  });

  await t.test('Bearer token support, RBAC enforcement, Staff self-escalation block, and tokenVersion invalidation', async () => {
    const app = createApp({ enableLoginRateLimit: false });

    // Login Admin via Bearer mode (for Postman/API clients)
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(adminLogin.status, 200);
    assert.ok(adminLogin.body.token);
    const adminToken = adminLogin.body.token;

    // Login Staff via Bearer mode
    const staffLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: STAFF_EMAIL, password: STAFF_PASS });
    assert.equal(staffLogin.status, 200);
    const staffToken = staffLogin.body.token;
    const staffId = staffLogin.body.user._id;

    // Staff cannot list users, create Admin, modify own permissions, or view audit logs
    const staffListUsers = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffListUsers.status, 403);

    const staffCreateAdmin = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ name: 'Rogue Admin', email: 'rogue@wegrow.local', password: STAFF_PASS, role: 'admin' });
    assert.equal(staffCreateAdmin.status, 403);

    const staffSelfEscalate = await request(app)
      .patch(`/api/users/${staffId}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ role: 'admin', permissions: [PERMISSIONS.USERS_CREATE] });
    assert.equal(staffSelfEscalate.status, 403);

    const staffAuditLogs = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(staffAuditLogs.status, 403);

    // Admin cannot grant users:create permission to a Staff role account
    const badStaffPerm = await request(app)
      .patch(`/api/users/${staffId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ permissions: [PERMISSIONS.USERS_CREATE] });
    assert.equal(badStaffPerm.status, 403);

    // Admin updates Staff permissions -> must invalidate Staff's previous token immediately
    const updatePermRes = await request(app)
      .patch(`/api/users/${staffId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ permissions: [PERMISSIONS.DASHBOARD_READ, PERMISSIONS.LEADS_READ] });
    assert.equal(updatePermRes.status, 200);
    assert.equal(updatePermRes.body.user.tokenVersion, 1);

    const oldStaffTokenCheck = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(oldStaffTokenCheck.status, 401);

    // Staff logs in again, then Admin deactivates Staff -> new token also invalidated
    const staffRelogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: STAFF_EMAIL, password: STAFF_PASS });
    assert.equal(staffRelogin.status, 200);
    const staffToken2 = staffRelogin.body.token;

    const deactivateRes = await request(app)
      .patch(`/api/users/${staffId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false });
    assert.equal(deactivateRes.status, 200);
    assert.equal(deactivateRes.body.user.isActive, false);

    const deactivatedMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${staffToken2}`);
    assert.equal(deactivatedMe.status, 403);

    // Deactivated staff cannot log in
    const deactivatedLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: STAFF_EMAIL, password: STAFF_PASS });
    assert.equal(deactivatedLogin.status, 403);

    // Admin cannot deactivate or demote the last active Admin
    const adminId = adminLogin.body.user._id;
    const lastAdminDeactivate = await request(app)
      .patch(`/api/users/${adminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false });
    assert.equal(lastAdminDeactivate.status, 400);

    const lastAdminDemote = await request(app)
      .patch(`/api/users/${adminId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ role: ROLES.STAFF });
    assert.equal(lastAdminDemote.status, 400);

    // Admin can query audit logs and see recorded security events
    const logsRes = await request(app)
      .get('/api/audit-logs?limit=50')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(logsRes.status, 200);
    const actions = new Set(logsRes.body.items.map((item) => item.action));
    assert.ok(actions.has('LOGIN_SUCCESS'));
    assert.ok(actions.has('USER_CREATED'));
    assert.ok(actions.has('USER_UPDATED'));
    assert.ok(actions.has('USER_DEACTIVATED'));
    assert.ok(actions.has('ACCESS_DENIED'));
    assert.ok(actions.has('LOGOUT'));
  });

  await t.test('Expired JWT is rejected with HTTP 401', async () => {
    const app = createApp({ enableLoginRateLimit: false });
    const admin = await User.findOne({ email: ADMIN_EMAIL });
    assert.ok(admin);

    const expiredToken = jwt.sign(
      {
        sub: String(admin._id),
        role: admin.role,
        tokenVersion: admin.tokenVersion,
        jti: 'expired-test-jti-1',
      },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '-10s' }
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${expiredToken}`);
    assert.equal(res.status, 401);
  });

  await t.test('Failed logins create LOGIN_FAILED audit logs and never expose passwords', async () => {
    const app = createApp({ enableLoginRateLimit: false });
    const unknownEmail = 'nonexistent.user@wegrow.local';
    const attemptedWrongPass = 'unique wrong secret phrase 99';

    const unknownRes = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: unknownEmail, password: attemptedWrongPass });
    assert.equal(unknownRes.status, 401);

    const wrongPassRes = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: ADMIN_EMAIL, password: attemptedWrongPass });
    assert.equal(wrongPassRes.status, 401);

    const failedLogs = await AuditLog.find({ action: 'LOGIN_FAILED' }).sort({ createdAt: -1 }).lean();
    assert.ok(failedLogs.length >= 2);

    const unknownLog = failedLogs.find((l) => l.actorEmail === unknownEmail);
    const wrongPassLog = failedLogs.find(
      (l) => l.actorEmail === ADMIN_EMAIL && l.details && l.details.reason === 'invalid_password'
    );
    assert.ok(unknownLog);
    assert.equal(unknownLog.status, 'failure');
    assert.equal(unknownLog.details.reason, 'user_not_found');
    assert.ok(wrongPassLog);
    assert.equal(wrongPassLog.status, 'failure');

    for (const log of failedLogs) {
      const serialized = JSON.stringify(log);
      assert.equal(serialized.includes(attemptedWrongPass), false);
      assert.equal(serialized.includes(ADMIN_PASS), false);
      assert.equal(serialized.includes('passwordHash'), false);
    }
  });

  await t.test('Admin user listing pagination/search and audit log filters work properly', async () => {
    const app = createApp({ enableLoginRateLimit: false });
    const adminLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    // Create an extra staff user to test pagination & search
    const createExtra = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Kaveri Admissions',
        email: 'kaveri.admissions@wegrow.local',
        password: 'kaveri river morning breeze',
        role: 'staff',
      });
    assert.equal(createExtra.status, 201);

    const page1 = await request(app)
      .get('/api/users?page=1&limit=2')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(page1.status, 200);
    assert.equal(page1.body.items.length, 2);
    assert.ok(page1.body.pagination.total >= 3);
    assert.ok(page1.body.pagination.pages >= 2);

    const searchRes = await request(app)
      .get('/api/users?search=kaveri')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.items.length, 1);
    assert.equal(searchRes.body.items[0].email, 'kaveri.admissions@wegrow.local');

    const auditFiltered = await request(app)
      .get(`/api/audit-logs?action=LOGIN_FAILED&status=failure&actorEmail=${encodeURIComponent(ADMIN_EMAIL)}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(auditFiltered.status, 200);
    assert.ok(auditFiltered.body.items.length >= 1);
    for (const entry of auditFiltered.body.items) {
      assert.equal(entry.action, 'LOGIN_FAILED');
      assert.equal(entry.status, 'failure');
      assert.equal(entry.actorEmail, ADMIN_EMAIL);
    }
  });

  await t.test('Staff reactivation restores login while previous tokens remain invalid', async () => {
    const app = createApp({ enableLoginRateLimit: false });

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;

    const kaveriLogin1 = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: 'kaveri.admissions@wegrow.local', password: 'kaveri river morning breeze' });
    assert.equal(kaveriLogin1.status, 200);
    const oldTokenBeforeDeactivate = kaveriLogin1.body.token;
    const kaveriId = kaveriLogin1.body.user._id;

    // Deactivate
    const deactRes = await request(app)
      .patch(`/api/users/${kaveriId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: false });
    assert.equal(deactRes.status, 200);
    assert.equal(deactRes.body.user.isActive, false);

    // Reactivate
    const reactRes = await request(app)
      .patch(`/api/users/${kaveriId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ isActive: true });
    assert.equal(reactRes.status, 200);
    assert.equal(reactRes.body.user.isActive, true);

    // Previous token issued before deactivation/reactivation must still fail (tokenVersion bumped)
    const oldTokenCheck = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${oldTokenBeforeDeactivate}`);
    assert.equal(oldTokenCheck.status, 401);

    // Can log in again after reactivation
    const kaveriLogin2 = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: 'kaveri.admissions@wegrow.local', password: 'kaveri river morning breeze' });
    assert.equal(kaveriLogin2.status, 200);
    assert.ok(kaveriLogin2.body.token);

    // Bearer-mode logout revokes the Bearer token immediately
    const bearerLogout = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${kaveriLogin2.body.token}`);
    assert.equal(bearerLogout.status, 200);

    const replayRevokedBearer = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${kaveriLogin2.body.token}`);
    assert.equal(replayRevokedBearer.status, 401);
  });

  await t.test('Login rate limiter enforces limit and logs LOGIN_RATE_LIMITED', async () => {
    const app = createApp({ enableLoginRateLimit: true });

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Auth-Client', 'bearer')
        .send({ email: ADMIN_EMAIL, password: 'wrong passphrase attempt' });
      assert.equal(res.status, 401);
    }

    const blocked = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASS });
    assert.equal(blocked.status, 429);

    const rateLog = await AuditLog.findOne({ action: 'LOGIN_RATE_LIMITED' });
    assert.ok(rateLog);
    assert.equal(rateLog.status, 'failure');
  });
});
