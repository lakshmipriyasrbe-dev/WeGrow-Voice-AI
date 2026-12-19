const crypto = require('crypto');
const fs = require('fs');
const ExcelJS = require('exceljs');
const csvParser = require('csv-parser');
const { env } = require('../config/env');

const FORMULA_TRIGGER_PATTERN = /^[\s\u0000-\u001f]*[=+\-@\t\r]/;
const ZIP_MAGIC_PREFIX = Buffer.from([0x50, 0x4b]); // 'PK' (OOXML .xlsx zip archive)
const DISALLOWED_BINARY_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP inside .csv
  Buffer.from('%PDF', 'ascii'),
  Buffer.from('MZ', 'ascii'), // Windows PE executable
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF binary
  Buffer.from([0x89, 0x50, 0x4e, 0x47]), // PNG
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
];

/**
 * Protects spreadsheet exports against CSV/Excel formula injection (DDE/macro formulas)
 * without mutating stored student data in MongoDB.
 */
function sanitizeCellForExport(value) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string') return String(value);
  if (FORMULA_TRIGGER_PATTERN.test(value)) {
    return `'${value}`;
  }
  return value;
}

function escapeCsvField(value) {
  const safe = sanitizeCellForExport(value);
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function readHeaderBytes(filePath, length = 4096) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

async function countCsvRowsAndValidate(filePath, maxRows) {
  return new Promise((resolve, reject) => {
    let rowCount = 0;
    let headers = [];
    let settled = false;

    const stream = fs.createReadStream(filePath, { encoding: 'utf8' });
    const parser = csvParser({
      mapHeaders: ({ header }) => String(header || '').trim(),
    });

    function fail(message, statusCode = 400) {
      if (settled) return;
      settled = true;
      stream.destroy();
      parser.destroy();
      const err = new Error(message);
      err.statusCode = statusCode;
      reject(err);
    }

    parser.on('headers', (hdrs) => {
      headers = hdrs.filter(Boolean);
      if (headers.length === 0) {
        fail('CSV file does not contain valid column headers.');
      }
    });

    parser.on('data', () => {
      rowCount += 1;
      if (rowCount > maxRows) {
        fail(`Import exceeds maximum allowed limit of ${maxRows} rows.`);
      }
    });

    parser.on('error', () => {
      fail('Unable to parse CSV file. Please upload a valid UTF-8 CSV.');
    });

    stream.on('error', () => {
      fail('Failed to read uploaded CSV file.');
    });

    parser.on('end', () => {
      if (settled) return;
      settled = true;
      if (rowCount === 0) {
        const err = new Error('CSV file contains headers only and no student rows.');
        err.statusCode = 400;
        reject(err);
        return;
      }
      resolve({ headers, rowCount });
    });

    stream.pipe(parser);
  });
}

async function validateXlsxContent(filePath, maxRows) {
  const header = readHeaderBytes(filePath, 16);
  if (header.length < 4 || !header.subarray(0, 2).equals(ZIP_MAGIC_PREFIX)) {
    const err = new Error('Invalid Excel file content. Expected a valid .xlsx workbook.');
    err.statusCode = 400;
    throw err;
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(filePath);
  } catch (_err) {
    const err = new Error('Corrupted or unreadable .xlsx workbook.');
    err.statusCode = 400;
    throw err;
  }

  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    const err = new Error('Excel workbook does not contain any worksheets.');
    err.statusCode = 400;
    throw err;
  }

  const dataRows = Math.max(0, worksheet.actualRowCount - 1);
  if (dataRows === 0) {
    const err = new Error('Excel worksheet contains no student rows.');
    err.statusCode = 400;
    throw err;
  }
  if (dataRows > maxRows) {
    const err = new Error(`Import exceeds maximum allowed limit of ${maxRows} rows.`);
    err.statusCode = 400;
    throw err;
  }

  return { rowCount: dataRows };
}

async function validateUploadedFileContent(filePath, fileType, maxRows = env.MAX_IMPORT_ROWS) {
  const stats = fs.statSync(filePath);
  if (!stats.isFile() || stats.size === 0) {
    const err = new Error('Uploaded file is empty.');
    err.statusCode = 400;
    throw err;
  }

  if (fileType === 'xlsx') {
    const result = await validateXlsxContent(filePath, maxRows);
    const sha256 = await computeFileSha256(filePath);
    return { ...result, sha256 };
  }

  if (fileType === 'csv') {
    const sample = readHeaderBytes(filePath, 4096);
    if (sample.includes(0x00)) {
      const err = new Error('Invalid CSV file content: binary null bytes detected.');
      err.statusCode = 400;
      throw err;
    }
    for (const sig of DISALLOWED_BINARY_SIGNATURES) {
      if (sample.length >= sig.length && sample.subarray(0, sig.length).equals(sig)) {
        const err = new Error('Invalid CSV file content: binary file signature detected.');
        err.statusCode = 400;
        throw err;
      }
    }
    const result = await countCsvRowsAndValidate(filePath, maxRows);
    const sha256 = await computeFileSha256(filePath);
    return { ...result, sha256 };
  }

  const err = new Error('Unsupported file type. Only .xlsx and .csv files are allowed.');
  err.statusCode = 400;
  throw err;
}

module.exports = {
  sanitizeCellForExport,
  escapeCsvField,
  computeFileSha256,
  validateUploadedFileContent,
};
