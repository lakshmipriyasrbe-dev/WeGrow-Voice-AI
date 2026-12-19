const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const ExcelJS = require('exceljs');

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
  normalizeIndianMobile,
  isValidNormalizedIndianMobile,
  normalizePreferredLanguage,
} = require('../src/utils/phone');
const {
  sanitizeCellForExport,
  escapeCsvField,
  validateUploadedFileContent,
} = require('../src/utils/spreadsheet');
const {
  createLeadUploadMiddleware,
  isPathInsideUploadDir,
  safeRemoveUploadFile,
  cleanupExpiredTempUploads,
} = require('../src/middleware/uploadMiddleware');
const Lead = require('../src/models/Lead');
const UploadedFile = require('../src/models/UploadedFile');
const ImportPreview = require('../src/models/ImportPreview');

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

test('Permissions preserve Module 1/2 permissions and scope Staff to leads:read and leads:opt_out only', () => {
  const staffPerms = getDefaultPermissionsForRole(ROLES.STAFF);
  const adminPerms = getDefaultPermissionsForRole(ROLES.ADMIN);

  assert.ok(staffPerms.includes(PERMISSIONS.LEADS_READ));
  assert.ok(staffPerms.includes(PERMISSIONS.LEADS_OPT_OUT));
  assert.ok(staffPerms.includes(PERMISSIONS.DASHBOARD_READ));
  assert.equal(staffPerms.includes(PERMISSIONS.LEADS_IMPORT), false);
  assert.equal(staffPerms.includes(PERMISSIONS.LEADS_CREATE), false);
  assert.equal(staffPerms.includes(PERMISSIONS.LEADS_UPDATE), false);

  assert.equal(STAFF_ASSIGNABLE_PERMISSIONS.includes(PERMISSIONS.LEADS_IMPORT), false);
  assert.ok(adminPerms.includes(PERMISSIONS.LEADS_IMPORT));
  assert.ok(adminPerms.includes(PERMISSIONS.LEADS_CREATE));
  assert.ok(adminPerms.includes(PERMISSIONS.LEADS_UPDATE));
  assert.ok(adminPerms.includes(PERMISSIONS.LEADS_OPT_OUT));
});

test('Phone normalization validates Indian mobile numbers and language values', () => {
  assert.deepEqual(normalizeIndianMobile('9876543210'), {
    valid: true,
    raw: '9876543210',
    normalized: '+919876543210',
    error: null,
  });
  assert.equal(normalizeIndianMobile('09876543210').normalized, '+919876543210');
  assert.equal(normalizeIndianMobile('91 98765-43210').normalized, '+919876543210');
  assert.equal(normalizeIndianMobile('+91 (98765) 43210').normalized, '+919876543210');
  assert.equal(normalizeIndianMobile(9876543210).normalized, '+919876543210');

  assert.equal(normalizeIndianMobile('5876543210').valid, false);
  assert.equal(normalizeIndianMobile('98765').valid, false);
  assert.equal(normalizeIndianMobile('98765abcde').valid, false);
  assert.equal(normalizeIndianMobile('').valid, false);

  assert.equal(isValidNormalizedIndianMobile('+919876543210'), true);
  assert.equal(isValidNormalizedIndianMobile('9876543210'), false);

  assert.equal(normalizePreferredLanguage('Tamil'), 'ta');
  assert.equal(normalizePreferredLanguage('ENGLISH'), 'en');
  assert.equal(normalizePreferredLanguage('Tanglish'), 'ta-en');
  assert.equal(normalizePreferredLanguage(''), 'unknown');
});

test('Spreadsheet export sanitization protects against formula injection without corrupting normal strings', () => {
  assert.equal(sanitizeCellForExport('=CMD|"/C calc"!A0'), "'=CMD|\"/C calc\"!A0");
  assert.equal(sanitizeCellForExport('+1+1'), "'+1+1");
  assert.equal(sanitizeCellForExport('-2+3'), "'-2+3");
  assert.equal(sanitizeCellForExport('@SUM(A1:A2)'), "'@SUM(A1:A2)");
  assert.equal(sanitizeCellForExport('\t=1'), "'\t=1");
  assert.equal(sanitizeCellForExport('Arun Kumar'), 'Arun Kumar');
  assert.equal(escapeCsvField('=1+1, "test"'), `"'=1+1, ""test"""`);
});

test('Content validation verifies real CSV/XLSX files, rejects disguised binaries, and enforces max rows', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-content-test-'));
  try {
    const validCsv = path.join(tempDir, 'valid.csv');
    fs.writeFileSync(validCsv, 'student_name,mobile_number,course\nKarthik,9876543210,Full Stack\n');
    const csvCheck = await validateUploadedFileContent(validCsv, 'csv', 10);
    assert.equal(csvCheck.rowCount, 1);
    assert.ok(csvCheck.sha256);

    const tooManyCsv = path.join(tempDir, 'toomany.csv');
    fs.writeFileSync(
      tooManyCsv,
      'student_name,mobile_number\nA,9876543210\nB,9876543211\nC,9876543212\n'
    );
    await assert.rejects(
      () => validateUploadedFileContent(tooManyCsv, 'csv', 2),
      /exceeds maximum allowed limit/i
    );

    const fakeExeCsv = path.join(tempDir, 'fake.csv');
    fs.writeFileSync(fakeExeCsv, Buffer.from('MZ\x90\x00not-a-csv'));
    await assert.rejects(() => validateUploadedFileContent(fakeExeCsv, 'csv', 10), /Invalid CSV/i);

    const fakeXlsx = path.join(tempDir, 'fake.xlsx');
    fs.writeFileSync(fakeXlsx, 'plain text pretending to be xlsx');
    await assert.rejects(() => validateUploadedFileContent(fakeXlsx, 'xlsx', 10), /Invalid Excel/i);

    const validXlsx = path.join(tempDir, 'valid.xlsx');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Leads');
    ws.addRow(['student_name', 'mobile_number']);
    ws.addRow(['Divya', '9876543211']);
    await wb.xlsx.writeFile(validXlsx);

    const xlsxCheck = await validateUploadedFileContent(validXlsx, 'xlsx', 10);
    assert.equal(xlsxCheck.rowCount, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Upload middleware enforces extensions, size limits, random filenames, and safe cleanup', async () => {
  const tempUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-upload-test-'));
  try {
    const app = express();
    const uploadMiddleware = createLeadUploadMiddleware({
      uploadDir: tempUploadDir,
      maxSizeMb: 1,
    });

    app.post('/test-upload', uploadMiddleware, (req, res) => {
      res.status(200).json({ file: req.file });
    });
    app.use((err, _req, res, _next) => {
      res.status(err.statusCode || 500).json({ message: err.message });
    });

    // Reject disallowed extension
    const badExt = await request(app)
      .post('/test-upload')
      .attach('file', Buffer.from('hello'), 'malware.exe');
    assert.equal(badExt.status, 400);

    // Reject oversized file (> 1 MB)
    const oversized = await request(app)
      .post('/test-upload')
      .attach('file', Buffer.alloc(1024 * 1024 + 128, 'a'), 'big.csv');
    assert.equal(oversized.status, 400);
    assert.match(oversized.body.message, /exceeds maximum allowed size/i);

    // Accept valid CSV with randomized UUID filename inside uploadDir
    const okRes = await request(app)
      .post('/test-upload')
      .attach('file', Buffer.from('student_name,mobile_number\nTest,9876543210\n'), '../evil.csv');
    assert.equal(okRes.status, 200);
    assert.notEqual(okRes.body.file.filename, 'evil.csv');
    assert.ok(okRes.body.file.filename.endsWith('.csv'));
    assert.equal(isPathInsideUploadDir(okRes.body.file.path, tempUploadDir), true);

    // Safe cleanup rejects traversal outside uploadDir and deletes file inside uploadDir
    assert.equal(await safeRemoveUploadFile(path.join(tempUploadDir, '../outside.csv'), tempUploadDir), false);
    assert.equal(await safeRemoveUploadFile(okRes.body.file.path, tempUploadDir), true);
  } finally {
    fs.rmSync(tempUploadDir, { recursive: true, force: true });
  }
});

test('Lead, UploadedFile, and ImportPreview models enforce defaults, opt-out invariants, indexes, and TTL cleanup', async () => {
  await acquireTestDbLock();
  await connectDB(process.env.MONGODB_TEST_URI);
  assert.equal(mongoose.connection.name, 'wegrow_voice_ai_test');

  const tempUploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-cleanup-db-'));

  try {
    assertTestDatabase(mongoose.connection.client.s.url || process.env.MONGODB_TEST_URI);
    await Promise.all([
      Lead.deleteMany({}),
      UploadedFile.deleteMany({}),
      ImportPreview.deleteMany({}),
    ]);

    await Promise.all([Lead.syncIndexes(), UploadedFile.syncIndexes(), ImportPreview.syncIndexes()]);

    // Verify default consentStatus = 'unknown' and raw studentName preserved without formula escaping in DB
    const lead1 = await Lead.create({
      studentName: 'Anitha Raj',
      rawMobile: '9876543210',
      normalizedMobile: '+919876543210',
      source: 'csv_upload',
    });
    assert.equal(lead1.consentStatus, 'unknown');
    assert.equal(lead1.doNotCall, false);
    assert.equal(lead1.isCallable(), true);

    // Unique normalizedMobile index prevents duplicates
    await assert.rejects(
      () =>
        Lead.create({
          studentName: 'Duplicate Anitha',
          rawMobile: '+91 9876543210',
          normalizedMobile: '+919876543210',
          source: 'manual',
        }),
      (err) => err && err.code === 11000
    );

    // Opt-out consistency invariant
    lead1.doNotCall = true;
    await lead1.save();
    assert.equal(lead1.status, 'opted_out');
    assert.equal(lead1.consentStatus, 'opted_out');
    assert.ok(lead1.optedOutAt instanceof Date);
    assert.equal(lead1.isCallable(), false);

    // Verify indexes including TTL on ImportPreview
    const [leadIndexes, uploadIndexes, previewIndexes] = await Promise.all([
      Lead.collection.indexes(),
      UploadedFile.collection.indexes(),
      ImportPreview.collection.indexes(),
    ]);

    assert.ok(leadIndexes.some((idx) => idx.key.normalizedMobile === 1 && idx.unique === true));
    assert.ok(
      uploadIndexes.some(
        (idx) => idx.key.confirmationIdempotencyKey === 1 && idx.unique === true && idx.sparse === true
      )
    );
    assert.ok(
      previewIndexes.some((idx) => idx.key.expiresAt === 1 && idx.expireAfterSeconds === 0)
    );

    // Verify expired temporary file cleanup policy
    const expiredFilePath = path.join(tempUploadDir, 'expired-upload.csv');
    fs.writeFileSync(expiredFilePath, 'student_name,mobile_number\nX,9876543210\n');
    const dummyUserId = new mongoose.Types.ObjectId();

    const uploadRec = await UploadedFile.create({
      originalName: 'leads.csv',
      storedFilename: 'expired-upload.csv',
      storagePath: expiredFilePath,
      fileType: 'csv',
      mimeType: 'text/csv',
      fileSizeBytes: 42,
      status: 'previewed',
      tempFileExpiresAt: new Date(Date.now() - 60000),
      uploadedBy: dummyUserId,
    });

    const cleanedCount = await cleanupExpiredTempUploads({ uploadDir: tempUploadDir });
    assert.equal(cleanedCount, 1);
    assert.equal(fs.existsSync(expiredFilePath), false);

    const updatedRec = await UploadedFile.findById(uploadRec._id);
    assert.equal(updatedRec.status, 'expired');
    assert.ok(updatedRec.tempFileCleanedAt instanceof Date);
  } finally {
    await Promise.all([
      Lead.deleteMany({}),
      UploadedFile.deleteMany({}),
      ImportPreview.deleteMany({}),
    ]);
    await disconnectDB();
    releaseTestDbLock();
    fs.rmSync(tempUploadDir, { recursive: true, force: true });
  }
});
