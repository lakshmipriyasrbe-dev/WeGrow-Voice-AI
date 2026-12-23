const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');

process.env.NODE_ENV = 'test';
process.env.MONGODB_TEST_URI = 'mongodb://localhost:27017/wegrow_voice_ai_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';
process.env.BCRYPT_SALT_ROUNDS = '4';
process.env.CORS_ORIGIN = 'http://localhost:5173';
process.env.MAX_UPLOAD_SIZE_MB = '1';

const { connectDB, disconnectDB, assertTestDatabase } = require('../src/config/db');
const { startIsolatedMongod } = require('./helpers/isolatedMongoReplicaSet');
const { env } = require('../src/config/env');
const { createApp } = require('../src/app');
const { hashPassword } = require('../src/utils/password');
const { getDefaultPermissionsForRole, ROLES } = require('../src/config/permissions');
const { safeRemoveUploadFile } = require('../src/middleware/uploadMiddleware');
const User = require('../src/models/User');
const RevokedToken = require('../src/models/RevokedToken');
const AuditLog = require('../src/models/AuditLog');
const Lead = require('../src/models/Lead');
const UploadedFile = require('../src/models/UploadedFile');
const ImportPreview = require('../src/models/ImportPreview');
const Campaign = require('../src/models/Campaign');
const CampaignLead = require('../src/models/CampaignLead');
const KnowledgeSeries = require('../src/models/KnowledgeSeries');
const KnowledgeBase = require('../src/models/KnowledgeBase');
const AiAgent = require('../src/models/AiAgent');
const AiAgentVersion = require('../src/models/AiAgentVersion');
const CallQueue = require('../src/models/CallQueue');
const CallSession = require('../src/models/CallSession');
const CallAttempt = require('../src/models/CallAttempt');
const { LOCKED_COMPLIANCE_GUARDRAILS } = require('../src/utils/aiAgentConstants');
const { computeAgentSnapshotHash } = require('../src/utils/operationFencing');
const { enqueueCompliantCall } = require('../src/services/callingComplianceService');
const { updateLead } = require('../src/services/leadService');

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

async function clearAllTestData() {
  assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
  const uploads = await UploadedFile.find({}).select('storagePath').lean();
  for (const item of uploads) {
    if (item.storagePath) {
      await safeRemoveUploadFile(item.storagePath).catch(() => {});
    }
  }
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
    UploadedFile.deleteMany({}),
    ImportPreview.deleteMany({}),
    User.deleteMany({}),
    RevokedToken.deleteMany({}),
    AuditLog.deleteMany({}),
  ]);
}

async function buildXlsxBuffer(rows, sheetName = 'Leads') {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  for (const row of rows) {
    ws.addRow(row);
  }
  const arr = await wb.xlsx.writeBuffer();
  return Buffer.from(arr);
}

test('Module 3 Lead Management Backend API Suite (wegrow_voice_ai_test)', async (t) => {
  await acquireTestDbLock();
  const rsHandle = await startIsolatedMongod({ replicaSet: true, rsName: 'rsLeadsTest' });
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  const app = createApp({ enableLoginRateLimit: false });
  const adminEmail = 'leads.admin@wegrow.local';
  const staffEmail = 'leads.staff@wegrow.local';
  const passphrase = 'tamil nadu banyan breeze';
  let adminToken = '';
  let staffToken = '';

  t.after(async () => {
    try {
      await clearAllTestData();
    } finally {
      await rsHandle.stop();
      releaseTestDbLock();
    }
  });

  await t.test('Setup Admin and Staff accounts in wegrow_voice_ai_test', async () => {
    await clearAllTestData();
    const passwordHash = await hashPassword(passphrase);

    await User.create([
      {
        name: 'Leads Admin',
        email: adminEmail,
        passwordHash,
        role: ROLES.ADMIN,
        permissions: getDefaultPermissionsForRole(ROLES.ADMIN),
        isActive: true,
      },
      {
        name: 'Leads Staff',
        email: staffEmail,
        passwordHash,
        role: ROLES.STAFF,
        permissions: getDefaultPermissionsForRole(ROLES.STAFF),
        isActive: true,
      },
    ]);

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: adminEmail, password: passphrase });
    assert.equal(adminLogin.status, 200);
    adminToken = adminLogin.body.token;

    const staffLogin = await request(app)
      .post('/api/auth/login')
      .set('X-Auth-Client', 'bearer')
      .send({ email: staffEmail, password: passphrase });
    assert.equal(staffLogin.status, 200);
    staffToken = staffLogin.body.token;
  });

  await t.test('1. Template downloads return valid XLSX and CSV for Admin and Staff', async () => {
    const xlsxRes = await request(app)
      .get('/api/leads/template?format=xlsx')
      .set('Authorization', `Bearer ${staffToken}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    assert.equal(xlsxRes.status, 200);
    assert.match(xlsxRes.headers['content-disposition'], /wegrow-leads-template\.xlsx/);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxRes.body);
    assert.equal(wb.worksheets[0].getRow(1).getCell(1).value, 'student_name');
    assert.equal(wb.worksheets[0].getRow(1).getCell(2).value, 'mobile_number');

    const csvRes = await request(app)
      .get('/api/leads/template?format=csv')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-disposition'], /wegrow-leads-template\.csv/);
    assert.match(csvRes.text, /^student_name,mobile_number,course,qualification,language,enquiry_date/);
  });

  await t.test('2 & 12. Security: unauthenticated, CSRF-missing browser, and Staff upload rejections write no files', async () => {
    const unauthRes = await request(app).get('/api/leads');
    assert.equal(unauthRes.status, 401);

    const beforeUploadsCount = fs.readdirSync(env.UPLOAD_DIR).length;

    // Staff cannot upload/preview
    const staffUpload = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${staffToken}`)
      .attach('file', Buffer.from('student_name,mobile_number\nTest,9876543210\n'), 'leads.csv');
    assert.equal(staffUpload.status, 403);

    // Browser cookie session without CSRF token is rejected before Multer writes file
    const agent = request.agent(app);
    const csrfRes = await agent.get('/api/auth/csrf-token').set('Origin', 'http://localhost:5173');
    const loginRes = await agent
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('X-CSRF-Token', csrfRes.body.csrfToken)
      .send({ email: adminEmail, password: passphrase });
    assert.equal(loginRes.status, 200);

    const missingCsrfUpload = await agent
      .post('/api/leads/import/preview')
      .set('Origin', 'http://localhost:5173')
      .attach('file', Buffer.from('student_name,mobile_number\nTest,9876543210\n'), 'leads.csv');
    assert.equal(missingCsrfUpload.status, 403);

    const afterUploadsCount = fs.readdirSync(env.UPLOAD_DIR).length;
    assert.equal(afterUploadsCount, beforeUploadsCount);
  });

  await t.test('2b. Invalid, oversized, and disguised file uploads are rejected and not marked confirmed', async () => {
    // Disallowed extension
    const badExt = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('bad'), 'script.exe');
    assert.equal(badExt.status, 400);

    // PE binary disguised as .csv
    const disguisedCsv = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('MZ\x90\x00binary-payload'), 'disguised.csv');
    assert.equal(disguisedCsv.status, 400);

    // Plain text disguised as .xlsx
    const disguisedXlsx = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from('not an excel workbook'), 'disguised.xlsx');
    assert.equal(disguisedXlsx.status, 400);

    // Oversized (> 1 MB in test env)
    const oversized = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.alloc(1024 * 1024 + 256, 'a'), 'huge.csv');
    assert.equal(oversized.status, 400);

    assert.equal(await UploadedFile.countDocuments({ status: 'confirmed' }), 0);
  });

  await t.test('3, 4, 5, 6, 7. XLSX Preview (no DB mutation), column mapping, confirm, and idempotency', async () => {
    const xlsxBuffer = await buildXlsxBuffer([
      ['Full Name', 'Phone', 'Program', 'Education', 'Lang', 'Date'],
      ['Karthik Raja', '9876543210', 'Full Stack Web', 'B.E', 'Tamil', '2026-12-01'],
      ['Divya Priya', '09876543211', 'UI/UX Design', 'B.Sc', 'Tanglish', '2026-12-02'],
      ['Arun Balaji', '+91 98765-43212', 'Data Analytics', 'MBA', 'English', '2026-12-03'],
      ['Karthik Duplicate', '919876543210', 'Full Stack Web', 'B.E', 'ta', '2026-12-04'], // intra-file duplicate
      ['', '9876543213', 'Python', 'BCA', 'en', '2026-12-05'], // missing name
      ['Invalid Mobile', '12345', 'Python', 'BCA', 'en', '2026-12-05'], // invalid mobile
    ]);

    const columnMapping = JSON.stringify({
      student_name: 'Full Name',
      mobile_number: 'Phone',
      course: 'Program',
      qualification: 'Education',
      language: 'Lang',
      enquiry_date: 'Date',
    });

    const previewRes = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('columnMapping', columnMapping)
      .attach('file', xlsxBuffer, 'enquiries.xlsx');

    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.summary.totalRows, 6);
    assert.equal(previewRes.body.summary.validNewRows, 3);
    assert.equal(previewRes.body.summary.duplicateInFileRows, 1);
    assert.equal(previewRes.body.summary.invalidRows, 2);
    assert.ok(previewRes.body.uploadFileId);

    // Preview must NOT create any Lead records
    assert.equal(await Lead.countDocuments({}), 0);

    const uploadFileId = previewRes.body.uploadFileId;
    const idempotencyKey = 'xlsx-confirm-key-1';

    const confirmRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId, duplicatePolicy: 'skip', idempotencyKey });

    assert.equal(confirmRes.status, 200);
    assert.equal(confirmRes.body.idempotentReplay, false);
    assert.equal(confirmRes.body.summary.createdRows, 3);
    assert.equal(confirmRes.body.summary.skippedRows, 3);

    // All imported leads default strictly to consentStatus: 'unknown'
    const leads = await Lead.find({}).lean();
    assert.equal(leads.length, 3);
    for (const lead of leads) {
      assert.equal(lead.consentStatus, 'unknown');
      assert.equal(lead.doNotCall, false);
      assert.equal(lead.source, 'excel_upload');
    }

    // Idempotent replay with same key
    const replayRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId, duplicatePolicy: 'skip', idempotencyKey });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.idempotentReplay, true);
    assert.equal(await Lead.countDocuments({}), 3);

    // Different idempotency key on already-confirmed import returns 409
    const conflictRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId, duplicatePolicy: 'skip', idempotencyKey: 'different-key' });
    assert.equal(conflictRes.status, 409);
  });

  await t.test('6b & 7b. CSV duplicate skip vs update, concurrent confirmation, and concurrent imports', async () => {
    const csvUpdateTarget = [
      'student_name,mobile_number,course,qualification,language',
      'Karthik Updated,9876543210,Cloud DevOps,M.E,ta-en',
      'Meena Devi,9876543215,Digital Marketing,BBA,en',
    ].join('\n');

    // Preview 1 -> confirm with 'skip'
    const prevSkip = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(csvUpdateTarget), 'batch-skip.csv');
    assert.equal(prevSkip.status, 200);
    assert.equal(prevSkip.body.summary.duplicateInDbRows, 1);
    assert.equal(prevSkip.body.summary.validNewRows, 1);

    // Concurrent confirmation requests with same idempotency key
    const [confA, confB] = await Promise.all([
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          uploadFileId: prevSkip.body.uploadFileId,
          duplicatePolicy: 'skip',
          idempotencyKey: 'concurrent-confirm-key',
        }),
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          uploadFileId: prevSkip.body.uploadFileId,
          duplicatePolicy: 'skip',
          idempotencyKey: 'concurrent-confirm-key',
        }),
    ]);

    assert.equal(confA.status, 200);
    assert.equal(confB.status, 200);
    assert.equal(confA.body.idempotentReplay !== confB.body.idempotentReplay, true);

    const karthikAfterSkip = await Lead.findOne({ normalizedMobile: '+919876543210' }).lean();
    assert.equal(karthikAfterSkip.studentName, 'Karthik Raja'); // unchanged by skip

    // Preview 2 -> confirm with 'update'
    const prevUpdate = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(csvUpdateTarget), 'batch-update.csv');
    assert.equal(prevUpdate.status, 200);
    assert.equal(prevUpdate.body.summary.duplicateInDbRows, 2);

    const confUpdate = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId: prevUpdate.body.uploadFileId, duplicatePolicy: 'update' });
    assert.equal(confUpdate.status, 200);
    assert.equal(confUpdate.body.summary.updatedRows, 2);

    const karthikAfterUpdate = await Lead.findOne({ normalizedMobile: '+919876543210' }).lean();
    assert.equal(karthikAfterUpdate.studentName, 'Karthik Updated');
    assert.equal(karthikAfterUpdate.course, 'Cloud DevOps');
    assert.equal(karthikAfterUpdate.consentStatus, 'unknown'); // consent never assumed

    // Concurrent imports of two separate previews with identical new mobile number
    const sharedNewCsv = 'student_name,mobile_number,course\nSurya Race,9876543299,AI Engineering\n';
    const [prevRace1, prevRace2] = await Promise.all([
      request(app)
        .post('/api/leads/import/preview')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', Buffer.from(sharedNewCsv), 'race1.csv'),
      request(app)
        .post('/api/leads/import/preview')
        .set('Authorization', `Bearer ${adminToken}`)
        .attach('file', Buffer.from(sharedNewCsv), 'race2.csv'),
    ]);

    const [raceConfirm1, raceConfirm2] = await Promise.all([
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ uploadFileId: prevRace1.body.uploadFileId, duplicatePolicy: 'skip' }),
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ uploadFileId: prevRace2.body.uploadFileId, duplicatePolicy: 'skip' }),
    ]);

    assert.equal(raceConfirm1.status, 200);
    assert.equal(raceConfirm2.status, 200);
    assert.equal(await Lead.countDocuments({ normalizedMobile: '+919876543299' }), 1);
  });

  await t.test('8. Expired or missing preview returns HTTP 410 and cleans temp file', async () => {
    const csv = 'student_name,mobile_number\nExpired Lead,9876543277\n';
    const prevRes = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(csv), 'expiring.csv');
    assert.equal(prevRes.status, 200);

    await ImportPreview.updateOne(
      { uploadFileId: prevRes.body.uploadFileId },
      { $set: { expiresAt: new Date(Date.now() - 60000) } }
    );

    const confirmExpired = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId: prevRes.body.uploadFileId, duplicatePolicy: 'skip' });
    assert.equal(confirmExpired.status, 410);

    const uploadRec = await UploadedFile.findById(prevRes.body.uploadFileId).lean();
    assert.equal(uploadRec.status, 'expired');
    assert.equal(fs.existsSync(uploadRec.storagePath), false);
    assert.equal(await Lead.countDocuments({ normalizedMobile: '+919876543277' }), 0);
  });

  await t.test('9 & 11. Opt-out protection, Staff Do-Not-Call boundary, and consent evidence enforcement', async () => {
    const targetLead = await Lead.findOne({ normalizedMobile: '+919876543211' }).lean();
    assert.ok(targetLead);

    // Staff CANNOT create or edit general lead fields
    const staffCreate = await request(app)
      .post('/api/leads')
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ studentName: 'Blocked', mobileNumber: '9876543288' });
    assert.equal(staffCreate.status, 403);

    const staffPatch = await request(app)
      .patch(`/api/leads/${targetLead._id}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ course: 'Tampered Course' });
    assert.equal(staffPatch.status, 403);

    // Staff CAN mark a lead as Do-Not-Call (opt-out)
    const staffOptOut = await request(app)
      .post(`/api/leads/${targetLead._id}/opt-out`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ reason: 'Student requested no calls' });
    assert.equal(staffOptOut.status, 200);
    assert.equal(staffOptOut.body.lead.doNotCall, true);
    assert.equal(staffOptOut.body.lead.status, 'opted_out');
    assert.equal(staffOptOut.body.lead.consentStatus, 'opted_out');

    // Admin cannot reactivate opted-out lead via PATCH
    const adminReactivate = await request(app)
      .patch(`/api/leads/${targetLead._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'interested' });
    assert.equal(adminReactivate.status, 400);

    // Admin import with duplicatePolicy: 'update' must NOT overwrite/reactivate opted-out lead
    const optOutCsv = 'student_name,mobile_number,course\nOverwrite Attempt,9876543211,New Course\n';
    const prevOptOut = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(optOutCsv), 'optout-check.csv');
    assert.equal(prevOptOut.status, 200);

    const confOptOut = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ uploadFileId: prevOptOut.body.uploadFileId, duplicatePolicy: 'update' });
    assert.equal(confOptOut.status, 200);
    assert.equal(confOptOut.body.summary.protectedOptOutRows, 1);

    const stillOptedOut = await Lead.findById(targetLead._id).lean();
    assert.equal(stillOptedOut.studentName, 'Divya Priya');
    assert.equal(stillOptedOut.doNotCall, true);
    assert.equal(stillOptedOut.status, 'opted_out');
    assert.equal(stillOptedOut.consentStatus, 'opted_out');

    // Consent granted without recorded evidence is rejected
    const missingEvidence = await request(app)
      .post('/api/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        studentName: 'No Evidence Student',
        mobileNumber: '9876543266',
        consentStatus: 'granted',
      });
    assert.equal(missingEvidence.status, 400);
  });

  await t.test('10, 13, 14. Lead CRUD, search/filters, upload history, PII-free Audit Logs, and Dashboard Lead Metrics', async () => {
    // Admin creates manual lead with recorded consent evidence
    const createRes = await request(app)
      .post('/api/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        studentName: 'Bala Murugan',
        mobileNumber: '9876543255',
        course: 'Cyber Security',
        preferredLanguage: 'ta',
        consentStatus: 'granted',
        consentSource: 'website_enquiry_form',
        consentEvidenceRef: 'WG-FORM-2026-1001',
      });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.lead.normalizedMobile, '+919876543255');
    assert.equal(createRes.body.lead.consentStatus, 'granted');
    assert.ok(createRes.body.lead.consentRecordedAt);

    const createdId = createRes.body.lead._id;

    // Duplicate mobile rejected with 409
    const dupManual = await request(app)
      .post('/api/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ studentName: 'Dup', mobileNumber: '09876543255' });
    assert.equal(dupManual.status, 409);

    // Update to converted
    const patchRes = await request(app)
      .patch(`/api/leads/${createdId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'converted', notes: 'Admission confirmed' });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.lead.status, 'converted');

    // Search & filter
    const searchRes = await request(app)
      .get('/api/leads?search=Bala&status=converted&language=ta')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.items.length, 1);
    assert.equal(searchRes.body.items[0].studentName, 'Bala Murugan');

    const getByIdRes = await request(app)
      .get(`/api/leads/${createdId}`)
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(getByIdRes.status, 200);
    assert.equal(getByIdRes.body.lead._id, createdId);

    // Upload history (Admin only, no storagePath exposed)
    const uploadsAdmin = await request(app)
      .get('/api/leads/uploads')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(uploadsAdmin.status, 200);
    assert.ok(uploadsAdmin.body.items.length >= 4);
    for (const item of uploadsAdmin.body.items) {
      assert.equal(item.storagePath, undefined);
    }

    const uploadsStaff = await request(app)
      .get('/api/leads/uploads')
      .set('Authorization', `Bearer ${staffToken}`);
    assert.equal(uploadsStaff.status, 403);

    // Audit Logs contain lead events and never expose student names or mobile numbers
    const leadAuditLogs = await AuditLog.find({
      action: {
        $in: [
          'LEAD_IMPORT_PREVIEW',
          'LEAD_IMPORT_CONFIRMED',
          'LEAD_CREATED',
          'LEAD_UPDATED',
          'LEAD_OPT_OUT',
        ],
      },
    }).lean();

    const foundActions = new Set(leadAuditLogs.map((l) => l.action));
    assert.ok(foundActions.has('LEAD_IMPORT_PREVIEW'));
    assert.ok(foundActions.has('LEAD_IMPORT_CONFIRMED'));
    assert.ok(foundActions.has('LEAD_CREATED'));
    assert.ok(foundActions.has('LEAD_UPDATED'));
    assert.ok(foundActions.has('LEAD_OPT_OUT'));

    for (const log of leadAuditLogs) {
      const serialized = JSON.stringify(log);
      assert.equal(serialized.includes('Bala Murugan'), false);
      assert.equal(serialized.includes('Divya Priya'), false);
      assert.equal(serialized.includes('9876543255'), false);
      assert.equal(serialized.includes('9876543211'), false);
    }

    // Dashboard returns live Lead KPIs and analytics
    const dashRes = await request(app)
      .get('/api/dashboard/overview?range=all')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashRes.status, 200);
    const totalInDb = await Lead.countDocuments({});
    assert.equal(dashRes.body.moduleAvailability.leads, true);
    assert.equal(dashRes.body.kpis.totalLeads.available, true);
    assert.equal(dashRes.body.kpis.totalLeads.value, totalInDb);
    assert.equal(dashRes.body.kpis.convertedAdmissions.available, true);
    assert.equal(dashRes.body.kpis.convertedAdmissions.value, 1);
    assert.equal(dashRes.body.leadAnalytics.available, true);
    assert.ok(dashRes.body.leadAnalytics.byStatus.length > 0);
    assert.ok(dashRes.body.leadAnalytics.bySource.length > 0);
    assert.ok(dashRes.body.leadAnalytics.byCourse.length > 0);
    assert.ok(dashRes.body.recentActivities.leads.length > 0);
    for (const recentLead of dashRes.body.recentActivities.leads) {
      assert.equal(recentLead.normalizedMobile, undefined);
      assert.equal(recentLead.rawMobile, undefined);
    }
  });

  await t.test('15. Partial import failure records progress, never marks confirmed, and recovers safely on retry', async (subT) => {
    const partialCsv = [
      'student_name,mobile_number,course,language',
      'Recovery One,9876540001,Python,en',
      'Recovery Two,9876540002,Java,ta',
      'Recovery Three,9876540003,React,ta-en',
      'Recovery Four,9876540004,Node,en',
      'Recovery Five,9876540005,Cloud,ta',
    ].join('\n');

    const prevRes = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(partialCsv), 'partial-failure.csv');
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.summary.validNewRows, 5);

    const uploadFileId = prevRes.body.uploadFileId;
    const originalCreate = Lead.create.bind(Lead);
    let createCallCount = 0;

    const createMock = subT.mock.method(Lead, 'create', async (...args) => {
      createCallCount += 1;
      if (createCallCount === 3) {
        throw new Error('Simulated transient MongoDB failure');
      }
      return originalCreate(...args);
    });

    // Trigger confirmation -> fails on 3rd row (CSV line 4)
    const failConfirmRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        uploadFileId,
        duplicatePolicy: 'skip',
        idempotencyKey: 'partial-retry-key-1',
      });
    assert.equal(failConfirmRes.status, 500);

    createMock.mock.restore();

    // Verify upload is marked failed (NOT confirmed) with exact partial counts & error metadata
    const failedUpload = await UploadedFile.findById(uploadFileId).lean();
    assert.equal(failedUpload.status, 'failed');
    assert.equal(failedUpload.lastError.message, 'Simulated transient MongoDB failure');
    assert.equal(failedUpload.lastError.failedRowNumber, 4);
    assert.equal(failedUpload.summary.totalRows, 5);
    assert.equal(failedUpload.summary.processedRows, 2);
    assert.equal(failedUpload.summary.createdRows, 2);
    assert.equal(failedUpload.summary.failedRows, 1);

    // Verify strictly 2 leads were inserted before failure
    assert.equal(await Lead.countDocuments({ uploadFileId }), 2);

    // Verify row-level checkpoints persisted in ImportPreview
    const stagedPreview = await ImportPreview.findOne({ uploadFileId }).lean();
    assert.ok(stagedPreview);
    assert.deepEqual(
      stagedPreview.rows.map((r) => r.rowStatus),
      ['created', 'created', 'failed', 'pending', 'pending']
    );

    // Verify LEAD_IMPORT_FAILED audit log exists and has no PII
    const failAudit = await AuditLog.findOne({
      action: 'LEAD_IMPORT_FAILED',
      resourceId: String(uploadFileId),
    }).lean();
    assert.ok(failAudit);
    assert.equal(failAudit.status, 'failure');
    assert.equal(JSON.stringify(failAudit).includes('9876540003'), false);
    assert.equal(JSON.stringify(failAudit).includes('Recovery Three'), false);

    // Retry confirmation -> resumes safely without duplicating first 2 leads
    const retryRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        uploadFileId,
        duplicatePolicy: 'skip',
        idempotencyKey: 'partial-retry-key-1',
      });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.body.idempotentReplay, false);
    assert.equal(retryRes.body.uploadFile.status, 'confirmed');
    assert.equal(retryRes.body.summary.totalRows, 5);
    assert.equal(retryRes.body.summary.processedRows, 5);
    assert.equal(retryRes.body.summary.createdRows, 5);
    assert.equal(retryRes.body.summary.failedRows, 0);
    assert.equal(retryRes.body.summary.skippedRows, 0);

    // Verify strictly 5 leads exist in DB for this upload and preview was cleaned up
    assert.equal(await Lead.countDocuments({ uploadFileId }), 5);
    assert.equal(await ImportPreview.findOne({ uploadFileId }), null);

    // Verify idempotency remains enforced after recovery
    const replayAfterRecovery = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        uploadFileId,
        duplicatePolicy: 'skip',
        idempotencyKey: 'partial-retry-key-1',
      });
    assert.equal(replayAfterRecovery.status, 200);
    assert.equal(replayAfterRecovery.body.idempotentReplay, true);

    const conflictAfterRecovery = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        uploadFileId,
        duplicatePolicy: 'skip',
        idempotencyKey: 'different-key-after-recovery',
      });
    assert.equal(conflictAfterRecovery.status, 409);
  });

  await t.test('16. Partial failure and retry under duplicatePolicy update preserves opt-out protection and counts', async (subT) => {
    const updateBatchCsv = [
      'student_name,mobile_number,course',
      'Recovery One Updated,9876540001,Advanced Python', // duplicate_db (active)
      'Opted Out Tamper,9876543211,Should Not Apply', // duplicate_db (opted-out Divya Priya)
      'Recovery Six,9876540006,Data Science', // valid_new (fails on attempt 1)
    ].join('\n');

    const prevRes = await request(app)
      .post('/api/leads/import/preview')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('file', Buffer.from(updateBatchCsv), 'partial-update-recovery.csv');
    assert.equal(prevRes.status, 200);
    const uploadFileId = prevRes.body.uploadFileId;

    const failMock = subT.mock.method(Lead, 'create', async () => {
      throw new Error('Simulated failure on new row after updates');
    });

    const failRes = await request(app)
      .post('/api/leads/import/confirm')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        uploadFileId,
        duplicatePolicy: 'update',
        idempotencyKey: 'partial-update-retry-key',
      });
    assert.equal(failRes.status, 500);
    failMock.mock.restore();

    const failedRec = await UploadedFile.findById(uploadFileId).lean();
    assert.equal(failedRec.status, 'failed');
    assert.equal(failedRec.summary.updatedRows, 1);
    assert.equal(failedRec.summary.protectedOptOutRows, 1);
    assert.equal(failedRec.summary.failedRows, 1);
    assert.equal(failedRec.summary.processedRows, 2);

    // Retry and verify concurrent confirmation on recovered upload
    const [retryA, retryB] = await Promise.all([
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          uploadFileId,
          duplicatePolicy: 'update',
          idempotencyKey: 'partial-update-retry-key',
        }),
      request(app)
        .post('/api/leads/import/confirm')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          uploadFileId,
          duplicatePolicy: 'update',
          idempotencyKey: 'partial-update-retry-key',
        }),
    ]);

    assert.equal(retryA.status, 200);
    assert.equal(retryB.status, 200);
    assert.equal(retryA.body.idempotentReplay !== retryB.body.idempotentReplay, true);

    const finalRec = await UploadedFile.findById(uploadFileId).lean();
    assert.equal(finalRec.status, 'confirmed');
    assert.equal(finalRec.summary.processedRows, 3);
    assert.equal(finalRec.summary.updatedRows, 1);
    assert.equal(finalRec.summary.protectedOptOutRows, 1);
    assert.equal(finalRec.summary.createdRows, 1);
    assert.equal(finalRec.summary.failedRows, 0);

    // Confirm opted-out lead remained completely protected and new lead was created once
    const optedOutLead = await Lead.findOne({ normalizedMobile: '+919876543211' }).lean();
    assert.equal(optedOutLead.studentName, 'Divya Priya');
    assert.equal(optedOutLead.doNotCall, true);
    assert.equal(optedOutLead.status, 'opted_out');
    assert.equal(optedOutLead.consentStatus, 'opted_out');
    assert.equal(await Lead.countDocuments({ normalizedMobile: '+919876540006' }), 1);
  });

  await t.test('H6 regression: PATCH /api/leads/:id opt-out propagates queue/session cancellation & termination flush', async () => {
    const adminUser = await User.findOne({ email: adminEmail });
    assert.ok(adminUser);
    const now = new Date();

    const series = await KnowledgeSeries.create({
      slug: `fswd-h6-${Date.now()}`,
      title: 'FSWD H6',
      type: 'course',
      category: 'Courses',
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
      title: 'Full Stack Program H6',
      type: 'course',
      category: 'Courses',
      language: 'ta-en',
      summary: '6 months program',
      content: 'Course duration is 6 months.',
      status: 'approved',
      syncStatus: 'synced',
      approvedBy: adminUser._id,
      approvedAt: now,
      createdBy: adminUser._id,
    });
    const linkedKb = [
      {
        knowledgeBaseId: kb._id,
        seriesId: series._id,
        version: 1,
        type: 'course',
        language: 'ta-en',
        title: kb.title,
      },
    ];
    const agent = await AiAgent.create({
      name: `Agent H6 ${Date.now()}`,
      slug: `agent-h6-${Date.now()}`,
      identity: 'WeGrow Admissions Assistant',
      roleTitle: 'Admissions Counsellor AI',
      personalityStyle: 'Helpful and warm',
      welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
      primaryLanguage: 'ta-en',
      supportedLanguages: ['ta', 'en', 'ta-en'],
      languageSwitchingMode: 'auto_detect',
      instructions: {
        roleAndResponsibilities: 'Answer from KB only.',
        objectives: ['Counselling'],
        introductionInstructions: 'Identify as AI.',
        enquiryHandlingInstructions: 'Use approved knowledge.',
        followUpQuestions: ['Preferred batch?'],
        closingInstructions: 'Thank student.',
        unclearOrUnrelatedInstructions: 'Escalate to human.',
      },
      escalationRules: {
        escalateToHumanOnComplaints: true,
        escalateOnComplexFeeDispute: true,
        escalateOnOptOutRequest: true,
        maxConsecutiveClarifications: 2,
        escalationMessage: 'Human will contact you.',
      },
      linkedKnowledgeVersions: linkedKb,
      status: 'active',
      isOperational: true,
      activeVersion: 1,
      syncStatus: 'synced',
      activatedAt: now,
      complianceGuardrails: { ...LOCKED_COMPLIANCE_GUARDRAILS },
      createdBy: adminUser._id,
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
    await AiAgentVersion.create({
      agentId: agent._id,
      version: 1,
      operationId: `op_h6_ver_${Date.now()}`,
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
      committedAt: now,
      createdBy: adminUser._id,
    });
    const campaign = await Campaign.create({
      name: `H6 OptOut Campaign ${Date.now()}`,
      description: 'H6 test',
      objective: 'Test lead patch opt-out',
      language: 'ta-en',
      status: 'active',
      startDate: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      endDate: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      callingWindow: {
        startTime: '00:00',
        endTime: '23:59',
        timezone: 'Asia/Kolkata',
        allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      },
      createdBy: adminUser._id,
    });

    // Case 1: HTTP PATCH /api/leads/:id with status='opted_out' preserves Staff 403 and propagates Admin opt-out
    const leadHttp = await Lead.create({
      studentName: 'H6 HTTP Student',
      rawMobile: '9876543901',
      normalizedMobile: '+919876543901',
      course: 'Full Stack Web Development',
      qualification: 'B.Sc',
      preferredLanguage: 'ta-en',
      source: 'manual',
      status: 'new',
      doNotCall: false,
      consentStatus: 'granted',
      consentSource: 'web_enquiry_form',
      consentEvidenceRef: 'H6-HTTP-1',
      consentRecordedAt: now,
      createdBy: adminUser._id,
    });
    await CampaignLead.create({
      campaignId: campaign._id,
      leadId: leadHttp._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: adminUser._id,
    });
    const enqHttp = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(leadHttp._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_h6_http_${Date.now()}`,
      },
    });

    const staffPatchDenied = await request(app)
      .patch(`/api/leads/${leadHttp._id}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ status: 'opted_out' });
    assert.equal(staffPatchDenied.status, 403);

    const adminPatchRes = await request(app)
      .patch(`/api/leads/${leadHttp._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'opted_out', notes: 'Student asked to stop via PATCH' });
    assert.equal(adminPatchRes.status, 200);
    assert.equal(adminPatchRes.body.lead.status, 'opted_out');
    assert.equal(adminPatchRes.body.lead.consentStatus, 'opted_out');
    assert.equal(adminPatchRes.body.lead.doNotCall, true);

    const qHttpAfter = await CallQueue.findById(enqHttp.queueItem._id).lean();
    assert.equal(qHttpAfter.status, 'cancelled');

    // Case 2: consentStatus='opted_out' on lead with active simulated_fastapi call cancels queue/session & flushes /terminate
    const leadActive = await Lead.create({
      studentName: 'H6 Active Student',
      rawMobile: '9876543902',
      normalizedMobile: '+919876543902',
      course: 'Full Stack Web Development',
      qualification: 'B.Sc',
      preferredLanguage: 'ta-en',
      source: 'manual',
      status: 'new',
      doNotCall: false,
      consentStatus: 'granted',
      consentSource: 'web_enquiry_form',
      consentEvidenceRef: 'H6-ACT-2',
      consentRecordedAt: now,
      createdBy: adminUser._id,
    });
    const clActive = await CampaignLead.create({
      campaignId: campaign._id,
      leadId: leadActive._id,
      selectionMode: 'individual',
      eligibilityAtSelection: 'eligible',
      addedBy: adminUser._id,
    });
    const enqActive = await enqueueCompliantCall({
      actor: adminUser,
      now,
      payload: {
        campaignId: String(campaign._id),
        leadId: String(leadActive._id),
        agentId: String(agent._id),
        idempotencyKey: `enq_h6_act_${Date.now()}`,
      },
    });
    await CallQueue.updateOne(
      { _id: enqActive.queueItem._id },
      { $set: { status: 'prepared', attemptCount: 1 } }
    );
    const activeSess = await CallSession.create({
      callQueueId: enqActive.queueItem._id,
      campaignId: campaign._id,
      campaignLeadId: clActive._id,
      leadId: leadActive._id,
      agentId: agent._id,
      agentVersionId: enqActive.queueItem.agentVersionId,
      agentVersion: 1,
      agentSnapshotHash: snapshotHash,
      linkedKnowledgeVersions: enqActive.queueItem.linkedKnowledgeVersions,
      consentSnapshot: enqActive.queueItem.consentSnapshot,
      eligibilityDecision: enqActive.queueItem.eligibilityDecision,
      dispatchIdempotencyKey: `disp_h6_${Date.now()}`,
      operationId: `op_h6_${Date.now()}`,
      fenceToken: 1,
      attemptNumber: 1,
      direction: 'outbound',
      executionMode: 'simulated_fastapi',
      isSimulated: true,
      liveCallingEnabled: false,
      telephonyProvider: 'simulated_local_adapter',
      telephonyState: 'answered',
      status: 'prepared',
      providerCallId: `sim_h6_call_${Date.now()}`,
      logicalIdempotencyKey: `exec:${enqActive.queueItem._id}:cycle:1`,
      maskedMobile: '+91XXXXXX3902',
      dialedMobileHash: 'a'.repeat(64),
      dispatchedBy: adminUser._id,
      createdBy: adminUser._id,
    });
    await CallAttempt.create({
      callSessionId: activeSess._id,
      callQueueId: enqActive.queueItem._id,
      campaignId: campaign._id,
      campaignLeadId: clActive._id,
      leadId: leadActive._id,
      agentId: agent._id,
      agentVersionId: enqActive.queueItem.agentVersionId,
      agentVersion: 1,
      linkedKnowledgeVersions: enqActive.queueItem.linkedKnowledgeVersions,
      consentSnapshot: enqActive.queueItem.consentSnapshot,
      eligibilityDecision: enqActive.queueItem.eligibilityDecision,
      attemptNumber: 1,
      attemptIdempotencyKey: `att_h6_${Date.now()}`,
      operationId: `op_h6_att_${Date.now()}`,
      fenceToken: 1,
      status: 'prepared',
      adapterMode: 'simulated_fastapi',
      providerCallId: activeSess.providerCallId,
      providerName: 'simulated_local_adapter',
      maskedMobile: '+91XXXXXX3902',
      dialedMobileHash: 'a'.repeat(64),
      createdBy: adminUser._id,
    });

    const termCalls = [];
    const updatedConsent = await updateLead({
      leadId: String(leadActive._id),
      data: { consentStatus: 'opted_out' },
      actor: adminUser,
      bridgeService: {
        async terminateSimulatedCall(callSessionId, payload) {
          termCalls.push({ callSessionId, payload });
          return { lifecycleState: 'cancelled' };
        },
      },
    });
    assert.equal(updatedConsent.status, 'opted_out');
    assert.equal(updatedConsent.consentStatus, 'opted_out');
    assert.equal(updatedConsent.doNotCall, true);
    assert.equal(termCalls.length, 1);

    const sessAfterOptOut = await CallSession.findById(activeSess._id).lean();
    const qAfterOptOut = await CallQueue.findById(enqActive.queueItem._id).lean();
    assert.equal(sessAfterOptOut.status, 'cancelled');
    assert.equal(sessAfterOptOut.telephonyState, 'opted_out');
    assert.equal(sessAfterOptOut.optOutDetected, true);
    assert.equal(sessAfterOptOut.providerTerminationStatus, 'completed');
    assert.equal(qAfterOptOut.status, 'cancelled');
  });
});
