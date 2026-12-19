const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const csvParser = require('csv-parser');

const { env } = require('../config/env');
const Lead = require('../models/Lead');
const UploadedFile = require('../models/UploadedFile');
const ImportPreview = require('../models/ImportPreview');
const { normalizeIndianMobile, normalizePreferredLanguage } = require('../utils/phone');
const {
  escapeCsvField,
  sanitizeCellForExport,
  validateUploadedFileContent,
} = require('../utils/spreadsheet');
const {
  cleanupExpiredTempUploads,
  safeRemoveUploadFile,
} = require('../middleware/uploadMiddleware');
const { recordAuditLog } = require('./auditService');

const MAX_STORED_ROW_ERRORS = 200;
const PREVIEW_RESPONSE_ROW_LIMIT = 100;

const HEADER_ALIASES = {
  student_name: ['student_name', 'student name', 'name', 'full_name', 'full name', 'student'],
  mobile_number: ['mobile_number', 'mobile number', 'mobile', 'phone', 'phone_number', 'contact', 'contact_number'],
  course: ['course', 'course_name', 'course name', 'interested_course', 'program'],
  qualification: ['qualification', 'education', 'degree', 'highest_qualification'],
  language: ['language', 'preferred_language', 'preferred language', 'lang'],
  enquiry_date: ['enquiry_date', 'enquiry date', 'inquiry_date', 'date', 'created_date'],
};

function normalizeHeaderKey(header) {
  return String(header || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function suggestColumnMapping(headers) {
  const mapping = {};
  const normalizedLookup = new Map();
  for (const h of headers) {
    normalizedLookup.set(normalizeHeaderKey(h), h);
    normalizedLookup.set(String(h).trim().toLowerCase(), h);
  }

  for (const [targetField, aliases] of Object.entries(HEADER_ALIASES)) {
    for (const alias of aliases) {
      if (normalizedLookup.has(alias)) {
        mapping[targetField] = normalizedLookup.get(alias);
        break;
      }
    }
  }
  return mapping;
}

function parseOptionalDate(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return { valid: true, date: null };
  }
  if (rawValue instanceof Date) {
    return Number.isNaN(rawValue.getTime())
      ? { valid: false, date: null }
      : { valid: true, date: rawValue };
  }
  const str = String(rawValue).trim();
  if (!str) return { valid: true, date: null };
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, date: null };
  }
  return { valid: true, date: parsed };
}

function cellValueToString(val) {
  if (val === undefined || val === null) return '';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    if (val.text) return String(val.text);
    if (Array.isArray(val.richText)) return val.richText.map((part) => part.text || '').join('');
    if (val.result !== undefined) return String(val.result);
  }
  return String(val);
}

async function parseCsvFile(filePath) {
  return new Promise((resolve, reject) => {
    const rows = [];
    let headers = [];
    fs.createReadStream(filePath, { encoding: 'utf8' })
      .pipe(
        csvParser({
          mapHeaders: ({ header }) => String(header || '').trim(),
        })
      )
      .on('headers', (hdrs) => {
        headers = hdrs.filter(Boolean);
      })
      .on('data', (record) => {
        rows.push(record);
      })
      .on('end', () => resolve({ headers, rows }))
      .on('error', reject);
  });
}

async function parseXlsxFile(filePath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    return { headers: [], rows: [] };
  }

  const headerRow = worksheet.getRow(1);
  const headers = [];
  const colIndexToHeader = new Map();

  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    const label = cellValueToString(cell.value).trim();
    if (label) {
      headers.push(label);
      colIndexToHeader.set(colNumber, label);
    }
  });

  const rows = [];
  for (let rowIdx = 2; rowIdx <= worksheet.rowCount; rowIdx += 1) {
    const row = worksheet.getRow(rowIdx);
    const obj = {};
    let hasValue = false;

    for (const [colNumber, headerName] of colIndexToHeader.entries()) {
      const val = row.getCell(colNumber).value;
      const strVal = cellValueToString(val).trim();
      if (strVal !== '') hasValue = true;
      obj[headerName] = val instanceof Date ? val : strVal;
    }

    if (hasValue) {
      rows.push(obj);
    }
  }

  return { headers, rows };
}

async function generateImportTemplate({ format = 'xlsx' }) {
  const headers = [
    'student_name',
    'mobile_number',
    'course',
    'qualification',
    'language',
    'enquiry_date',
  ];
  const sampleRow = [
    'Sample Student (Replace)',
    '9876543210',
    'Full Stack Development',
    'B.E / Any Degree',
    'ta-en',
    '2026-12-10',
  ];

  if (format === 'csv') {
    const lines = [
      headers.map(escapeCsvField).join(','),
      sampleRow.map(escapeCsvField).join(','),
    ];
    return {
      filename: 'wegrow-leads-template.csv',
      contentType: 'text/csv; charset=utf-8',
      buffer: Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8'),
    };
  }

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Student Leads');
  sheet.addRow(headers.map(sanitizeCellForExport));
  sheet.addRow(sampleRow.map(sanitizeCellForExport));
  sheet.getRow(1).font = { bold: true };
  sheet.columns.forEach((col) => {
    col.width = 24;
  });

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return {
    filename: 'wegrow-leads-template.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(arrayBuffer),
  };
}

async function previewLeadImport({ file, columnMappingInput = null, actor, req }) {
  if (!file) {
    const err = new Error('Please upload an .xlsx or .csv file.');
    err.statusCode = 400;
    throw err;
  }

  // Opportunistically clean expired temp upload files on disk
  await cleanupExpiredTempUploads().catch(() => {});

  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  const fileType = ext === '.xlsx' ? 'xlsx' : 'csv';

  let contentMeta;
  try {
    contentMeta = await validateUploadedFileContent(file.path, fileType, env.MAX_IMPORT_ROWS);
  } catch (err) {
    await safeRemoveUploadFile(file.path).catch(() => {});
    throw err;
  }

  let parsed;
  try {
    parsed = fileType === 'xlsx' ? await parseXlsxFile(file.path) : await parseCsvFile(file.path);
  } catch (err) {
    await safeRemoveUploadFile(file.path).catch(() => {});
    const parseErr = new Error('Failed to parse uploaded file rows.');
    parseErr.statusCode = 400;
    throw parseErr;
  }

  const detectedHeaders = parsed.headers;
  const suggestedMapping = suggestColumnMapping(detectedHeaders);
  const columnMapping = {
    ...suggestedMapping,
    ...(columnMappingInput || {}),
  };

  if (!columnMapping.student_name || !columnMapping.mobile_number) {
    await safeRemoveUploadFile(file.path).catch(() => {});
    const err = new Error(
      'Missing required column mapping for student_name or mobile_number. Please ensure headers match or supply columnMapping.'
    );
    err.statusCode = 400;
    err.details = { detectedHeaders, suggestedMapping };
    throw err;
  }

  if (parsed.rows.length === 0) {
    await safeRemoveUploadFile(file.path).catch(() => {});
    const err = new Error('Uploaded file contains no non-empty student rows.');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.rows.length > env.MAX_IMPORT_ROWS) {
    await safeRemoveUploadFile(file.path).catch(() => {});
    const err = new Error(`Import exceeds maximum allowed limit of ${env.MAX_IMPORT_ROWS} rows.`);
    err.statusCode = 400;
    throw err;
  }

  // First pass: normalize rows and check intra-file duplicates
  const normalizedCandidates = [];
  const allNormalizedMobiles = new Set();

  for (let idx = 0; idx < parsed.rows.length; idx += 1) {
    const rawRow = parsed.rows[idx];
    const rowNumber = idx + 2; // 1-based header + row offset

    const studentName = cellValueToString(rawRow[columnMapping.student_name]).trim();
    const rawMobile = cellValueToString(rawRow[columnMapping.mobile_number]).trim();
    const course = columnMapping.course ? cellValueToString(rawRow[columnMapping.course]).trim() : '';
    const qualification = columnMapping.qualification
      ? cellValueToString(rawRow[columnMapping.qualification]).trim()
      : '';
    const rawLang = columnMapping.language ? cellValueToString(rawRow[columnMapping.language]).trim() : '';
    const rawDate = columnMapping.enquiry_date ? rawRow[columnMapping.enquiry_date] : null;

    const errors = [];
    if (!studentName) {
      errors.push('student_name is required.');
    } else if (studentName.length > 120) {
      errors.push('student_name exceeds 120 characters.');
    }

    const phoneResult = normalizeIndianMobile(rawMobile);
    if (!phoneResult.valid) {
      errors.push(phoneResult.error);
    }

    const dateResult = parseOptionalDate(rawDate);
    if (!dateResult.valid) {
      errors.push('Invalid enquiry_date format.');
    }

    if (phoneResult.valid) {
      allNormalizedMobiles.add(phoneResult.normalized);
    }

    normalizedCandidates.push({
      rowNumber,
      studentName,
      rawMobile,
      normalizedMobile: phoneResult.valid ? phoneResult.normalized : '',
      course: course.slice(0, 120),
      qualification: qualification.slice(0, 120),
      preferredLanguage: normalizePreferredLanguage(rawLang),
      enquiryDate: dateResult.valid ? dateResult.date : null,
      errors,
    });
  }

  // Query existing leads in MongoDB for duplicate detection
  const existingLeads = await Lead.find({
    normalizedMobile: { $in: Array.from(allNormalizedMobiles) },
  })
    .select('_id studentName normalizedMobile course qualification preferredLanguage status doNotCall consentStatus')
    .lean();

  const existingByMobile = new Map(existingLeads.map((lead) => [lead.normalizedMobile, lead]));
  const seenInFile = new Set();

  const stagedRows = [];
  const rowErrors = [];
  let validNewRows = 0;
  let duplicateInDbRows = 0;
  let duplicateInFileRows = 0;
  let invalidRows = 0;

  for (const candidate of normalizedCandidates) {
    if (candidate.errors.length > 0) {
      invalidRows += 1;
      stagedRows.push({
        ...candidate,
        classification: 'invalid',
        validationErrors: candidate.errors,
      });
      if (rowErrors.length < MAX_STORED_ROW_ERRORS) {
        rowErrors.push({
          rowNumber: candidate.rowNumber,
          rawMobile: candidate.rawMobile,
          field: candidate.errors[0].includes('student_name') ? 'student_name' : 'mobile_number',
          message: candidate.errors.join(' '),
        });
      }
      continue;
    }

    if (seenInFile.has(candidate.normalizedMobile)) {
      duplicateInFileRows += 1;
      stagedRows.push({
        ...candidate,
        classification: 'duplicate_file',
        validationErrors: ['Duplicate mobile number within uploaded file.'],
      });
      continue;
    }

    seenInFile.add(candidate.normalizedMobile);
    const existing = existingByMobile.get(candidate.normalizedMobile);

    if (existing) {
      duplicateInDbRows += 1;
      stagedRows.push({
        ...candidate,
        classification: 'duplicate_db',
        existingLeadId: existing._id,
        existingLeadOptedOut: Boolean(
          existing.doNotCall ||
            existing.status === 'opted_out' ||
            existing.consentStatus === 'opted_out'
        ),
        validationErrors: [],
      });
    } else {
      validNewRows += 1;
      stagedRows.push({
        ...candidate,
        classification: 'valid_new',
        validationErrors: [],
      });
    }
  }

  const now = new Date();
  const previewExpiresAt = new Date(now.getTime() + env.IMPORT_PREVIEW_TTL_MINUTES * 60 * 1000);
  const tempFileExpiresAt = new Date(now.getTime() + env.TEMP_UPLOAD_RETENTION_HOURS * 60 * 60 * 1000);

  const uploadedFile = await UploadedFile.create({
    originalName: file.originalname,
    storedFilename: file.filename,
    storagePath: file.path,
    fileType,
    mimeType: file.mimetype || (fileType === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv'),
    fileSizeBytes: file.size,
    sha256: contentMeta.sha256,
    columnMapping,
    status: 'previewed',
    tempFileExpiresAt,
    summary: {
      totalRows: stagedRows.length,
      validNewRows,
      duplicateInDbRows,
      duplicateInFileRows,
      invalidRows,
    },
    rowErrors,
    uploadedBy: actor._id,
  });

  await ImportPreview.create({
    uploadFileId: uploadedFile._id,
    uploadedBy: actor._id,
    detectedHeaders,
    suggestedMapping,
    rows: stagedRows,
    expiresAt: previewExpiresAt,
  });

  await recordAuditLog({
    req,
    actor,
    action: 'LEAD_IMPORT_PREVIEW',
    resourceType: 'uploaded_file',
    resourceId: uploadedFile._id,
    status: 'success',
    details: {
      fileType,
      totalRows: stagedRows.length,
      validNewRows,
      duplicateInDbRows,
      duplicateInFileRows,
      invalidRows,
    },
  });

  const previewRows = stagedRows.slice(0, PREVIEW_RESPONSE_ROW_LIMIT).map((row) => ({
    rowNumber: row.rowNumber,
    classification: row.classification,
    studentName: row.studentName,
    rawMobile: row.rawMobile,
    normalizedMobile: row.normalizedMobile,
    course: row.course,
    qualification: row.qualification,
    preferredLanguage: row.preferredLanguage,
    enquiryDate: row.enquiryDate,
    existingLeadOptedOut: row.existingLeadOptedOut,
    existingLead: row.existingLeadId ? existingByMobile.get(row.normalizedMobile) || null : null,
    validationErrors: row.validationErrors,
  }));

  return {
    uploadFileId: uploadedFile._id,
    originalName: uploadedFile.originalName,
    fileType: uploadedFile.fileType,
    detectedHeaders,
    suggestedMapping,
    columnMapping,
    expiresAt: previewExpiresAt,
    summary: uploadedFile.summary,
    previewRows,
    rowErrors,
  };
}

async function waitForConcurrentConfirm(uploadFileId, effectiveKey) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 40));
    const current = await UploadedFile.findById(uploadFileId);
    if (!current) {
      const err = new Error('Upload record not found.');
      err.statusCode = 404;
      throw err;
    }
    if (current.status === 'confirmed') {
      if (current.confirmationIdempotencyKey === effectiveKey) {
        return {
          idempotentReplay: true,
          uploadFile: current.toJSON(),
          summary: current.summary,
        };
      }
      const err = new Error('This upload has already been confirmed.');
      err.statusCode = 409;
      throw err;
    }
    if (current.status === 'expired') {
      const err = new Error('Import preview has expired. Please upload the file again.');
      err.statusCode = 410;
      throw err;
    }
    if (current.status !== 'confirming') {
      const err = new Error(`Upload cannot be confirmed from status "${current.status}".`);
      err.statusCode = 400;
      throw err;
    }
  }
  const err = new Error('Import confirmation is already in progress.');
  err.statusCode = 409;
  throw err;
}

function computeProgressSummary(baseSummary, rows) {
  let processedRows = 0;
  let createdRows = 0;
  let updatedRows = 0;
  let skippedRows = 0;
  let protectedOptOutRows = 0;
  let failedRows = 0;

  for (const row of rows) {
    if (row.rowStatus === 'created') {
      processedRows += 1;
      createdRows += 1;
    } else if (row.rowStatus === 'updated') {
      processedRows += 1;
      updatedRows += 1;
    } else if (row.rowStatus === 'protected_opt_out') {
      processedRows += 1;
      protectedOptOutRows += 1;
      skippedRows += 1;
    } else if (row.rowStatus === 'skipped') {
      processedRows += 1;
      skippedRows += 1;
    } else if (row.rowStatus === 'failed') {
      failedRows += 1;
    }
  }

  return {
    ...baseSummary,
    processedRows,
    createdRows,
    updatedRows,
    skippedRows,
    protectedOptOutRows,
    failedRows,
  };
}

async function confirmLeadImport({ uploadFileId, duplicatePolicy, idempotencyKey, actor, req }) {
  const effectiveKey = idempotencyKey || `confirm:${uploadFileId}`;

  // Atomically claim 'previewed' or 'failed' (retry) -> 'confirming'
  const uploadedFile = await UploadedFile.findOneAndUpdate(
    { _id: uploadFileId, status: { $in: ['previewed', 'failed'] } },
    {
      $set: {
        status: 'confirming',
        confirmationIdempotencyKey: effectiveKey,
        lastError: { message: '', failedRowNumber: null, failedAt: null },
      },
    },
    { new: true }
  );

  if (!uploadedFile) {
    const existing = await UploadedFile.findById(uploadFileId);
    if (!existing) {
      const err = new Error('Upload record not found.');
      err.statusCode = 404;
      throw err;
    }
    if (existing.status === 'confirming') {
      return waitForConcurrentConfirm(uploadFileId, effectiveKey);
    }
    if (existing.status === 'confirmed') {
      if (existing.confirmationIdempotencyKey === effectiveKey) {
        return {
          idempotentReplay: true,
          uploadFile: existing.toJSON(),
          summary: existing.summary,
        };
      }
      const err = new Error('This upload has already been confirmed.');
      err.statusCode = 409;
      throw err;
    }
    if (existing.status === 'expired') {
      const err = new Error('Import preview has expired. Please upload the file again.');
      err.statusCode = 410;
      throw err;
    }
    const err = new Error(`Upload cannot be confirmed from status "${existing.status}".`);
    err.statusCode = 400;
    throw err;
  }

  let preview = null;
  let activeRow = null;

  try {
    preview = await ImportPreview.findOne({ uploadFileId: uploadedFile._id });
    if (!preview || preview.expiresAt <= new Date()) {
      uploadedFile.status = 'expired';
      await safeRemoveUploadFile(uploadedFile.storagePath).catch(() => {});
      const cleanedAt = new Date();
      await UploadedFile.updateOne(
        { _id: uploadedFile._id },
        {
          $set: { status: 'expired', tempFileCleanedAt: cleanedAt },
          $unset: { confirmationIdempotencyKey: 1 },
        }
      );

      const err = new Error('Import preview has expired. Please upload the file again.');
      err.statusCode = 410;
      throw err;
    }

    const source = uploadedFile.fileType === 'xlsx' ? 'excel_upload' : 'csv_upload';

    for (const row of preview.rows) {
      // Skip rows already completed in an earlier partial attempt (safe row-level idempotent recovery)
      if (row.rowStatus && row.rowStatus !== 'pending' && row.rowStatus !== 'failed') {
        continue;
      }

      activeRow = row;
      row.errorMessage = '';

      if (row.classification === 'invalid' || row.classification === 'duplicate_file') {
        row.rowStatus = 'skipped';
        row.processedAt = new Date();
        continue;
      }

      if (row.classification === 'valid_new') {
        // Guard against partial-crash gap between Lead.create and preview checkpoint save
        const alreadyCreatedForThisUpload = await Lead.findOne({
          normalizedMobile: row.normalizedMobile,
          uploadFileId: uploadedFile._id,
        }).select('_id');

        if (alreadyCreatedForThisUpload) {
          row.rowStatus = 'created';
          row.processedAt = new Date();
          continue;
        }

        try {
          await Lead.create({
            studentName: row.studentName,
            rawMobile: row.rawMobile,
            normalizedMobile: row.normalizedMobile,
            course: row.course,
            qualification: row.qualification,
            preferredLanguage: row.preferredLanguage || 'unknown',
            enquiryDate: row.enquiryDate || null,
            source,
            uploadFileId: uploadedFile._id,
            status: 'new',
            doNotCall: false,
            // Mandatory rule: never assume consent from imported spreadsheet
            consentStatus: 'unknown',
            createdBy: actor._id,
            updatedBy: actor._id,
          });
          row.rowStatus = 'created';
          row.processedAt = new Date();
        } catch (err) {
          if (err && err.code === 11000) {
            row.rowStatus = 'skipped';
            row.processedAt = new Date();
          } else {
            throw err;
          }
        }
        continue;
      }

      if (row.classification === 'duplicate_db') {
        if (duplicatePolicy === 'skip') {
          row.rowStatus = 'skipped';
          row.processedAt = new Date();
          continue;
        }

        const existingLead = await Lead.findOne({ normalizedMobile: row.normalizedMobile });
        if (!existingLead) {
          try {
            await Lead.create({
              studentName: row.studentName,
              rawMobile: row.rawMobile,
              normalizedMobile: row.normalizedMobile,
              course: row.course,
              qualification: row.qualification,
              preferredLanguage: row.preferredLanguage || 'unknown',
              enquiryDate: row.enquiryDate || null,
              source,
              uploadFileId: uploadedFile._id,
              status: 'new',
              doNotCall: false,
              consentStatus: 'unknown',
              createdBy: actor._id,
              updatedBy: actor._id,
            });
            row.rowStatus = 'created';
            row.processedAt = new Date();
          } catch (err) {
            if (err && err.code === 11000) {
              row.rowStatus = 'skipped';
              row.processedAt = new Date();
            } else {
              throw err;
            }
          }
          continue;
        }

        // Mandatory rule: never reactivate or overwrite an opted-out lead via import update
        if (
          existingLead.doNotCall ||
          existingLead.status === 'opted_out' ||
          existingLead.consentStatus === 'opted_out'
        ) {
          row.rowStatus = 'protected_opt_out';
          row.processedAt = new Date();
          continue;
        }

        if (row.studentName) existingLead.studentName = row.studentName;
        if (row.course) existingLead.course = row.course;
        if (row.qualification) existingLead.qualification = row.qualification;
        if (row.preferredLanguage && row.preferredLanguage !== 'unknown') {
          existingLead.preferredLanguage = row.preferredLanguage;
        }
        if (row.enquiryDate) existingLead.enquiryDate = row.enquiryDate;
        existingLead.uploadFileId = uploadedFile._id;
        existingLead.updatedBy = actor._id;
        await existingLead.save();

        row.rowStatus = 'updated';
        row.processedAt = new Date();
      }
    }

    activeRow = null;
    const finalSummary = computeProgressSummary(uploadedFile.summary, preview.rows);

    uploadedFile.status = 'confirmed';
    uploadedFile.duplicatePolicy = duplicatePolicy;
    uploadedFile.confirmedAt = new Date();
    uploadedFile.confirmedBy = actor._id;
    uploadedFile.lastError = { message: '', failedRowNumber: null, failedAt: null };
    uploadedFile.summary = finalSummary;
    await uploadedFile.save();

    await ImportPreview.deleteOne({ _id: preview._id });

    await recordAuditLog({
      req,
      actor,
      action: 'LEAD_IMPORT_CONFIRMED',
      resourceType: 'uploaded_file',
      resourceId: uploadedFile._id,
      status: 'success',
      details: {
        duplicatePolicy,
        processedRows: finalSummary.processedRows,
        createdRows: finalSummary.createdRows,
        updatedRows: finalSummary.updatedRows,
        skippedRows: finalSummary.skippedRows,
        protectedOptOutRows: finalSummary.protectedOptOutRows,
      },
    });

    return {
      idempotentReplay: false,
      uploadFile: uploadedFile.toJSON(),
      summary: uploadedFile.summary,
    };
  } catch (err) {
    if (uploadedFile.status === 'confirming') {
      if (activeRow) {
        activeRow.rowStatus = 'failed';
        activeRow.errorMessage = err.message || 'Row processing failed.';
      }
      if (preview) {
        await preview.save().catch(() => {});
        uploadedFile.summary = computeProgressSummary(uploadedFile.summary, preview.rows);
      }

      const failedSummary = preview
        ? computeProgressSummary(uploadedFile.summary, preview.rows)
        : uploadedFile.summary;
      const lastError = {
        message: err.message || 'Import confirmation failed.',
        failedRowNumber: activeRow ? activeRow.rowNumber : null,
        failedAt: new Date(),
      };

      uploadedFile.status = 'failed';
      uploadedFile.summary = failedSummary;
      uploadedFile.lastError = lastError;

      await UploadedFile.updateOne(
        { _id: uploadedFile._id },
        {
          $set: {
            status: 'failed',
            duplicatePolicy,
            summary: failedSummary,
            lastError,
          },
          $unset: { confirmationIdempotencyKey: 1 },
        }
      ).catch(() => {});

      await recordAuditLog({
        req,
        actor,
        action: 'LEAD_IMPORT_FAILED',
        resourceType: 'uploaded_file',
        resourceId: uploadedFile._id,
        status: 'failure',
        details: {
          duplicatePolicy,
          failedRowNumber: activeRow ? activeRow.rowNumber : null,
          processedRows: failedSummary.processedRows,
          createdRows: failedSummary.createdRows,
          updatedRows: failedSummary.updatedRows,
          skippedRows: failedSummary.skippedRows,
          failedRows: failedSummary.failedRows,
          errorMessage: err.message,
        },
      });
    }
    throw err;
  }
}

async function listUploadedFiles({ page = 1, limit = 20, status }) {
  const filter = {};
  if (status) {
    filter.status = status;
  }

  const [items, total] = await Promise.all([
    UploadedFile.find(filter)
      .select('-storagePath')
      .populate('uploadedBy', 'name email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    UploadedFile.countDocuments(filter),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      pages: Math.ceil(total / limit) || 1,
    },
  };
}

module.exports = {
  suggestColumnMapping,
  generateImportTemplate,
  previewLeadImport,
  confirmLeadImport,
  listUploadedFiles,
};
