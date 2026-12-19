const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { env } = require('../config/env');
const UploadedFile = require('../models/UploadedFile');

const ALLOWED_EXTENSIONS = new Set(['.xlsx', '.csv']);
const ALLOWED_MIME_TYPES = new Set([
  'text/csv',
  'application/csv',
  'text/plain',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
]);

function ensureUploadDirExists(uploadDir = env.UPLOAD_DIR) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

function isPathInsideUploadDir(targetPath, uploadDir = env.UPLOAD_DIR) {
  const resolvedDir = path.resolve(uploadDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedDir, resolvedTarget);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function createLeadUploadMiddleware({
  uploadDir = env.UPLOAD_DIR,
  maxSizeMb = env.MAX_UPLOAD_SIZE_MB,
} = {}) {
  ensureUploadDirExists(uploadDir);

  const storage = multer.diskStorage({
    destination(_req, _file, cb) {
      ensureUploadDirExists(uploadDir);
      cb(null, uploadDir);
    },
    filename(_req, file, cb) {
      const ext = path.extname(String(file.originalname || '')).toLowerCase();
      const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : '';
      cb(null, `${crypto.randomUUID()}${safeExt}`);
    },
  });

  const upload = multer({
    storage,
    limits: {
      fileSize: maxSizeMb * 1024 * 1024,
      files: 1,
    },
    fileFilter(_req, file, cb) {
      const ext = path.extname(String(file.originalname || '')).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        const err = new Error('Only .xlsx and .csv files are permitted.');
        err.statusCode = 400;
        return cb(err);
      }

      const mime = String(file.mimetype || '').toLowerCase();
      if (mime && !ALLOWED_MIME_TYPES.has(mime)) {
        const err = new Error(`Unsupported file MIME type: ${mime}`);
        err.statusCode = 400;
        return cb(err);
      }

      return cb(null, true);
    },
  });

  return function handleSingleLeadFileUpload(req, res, next) {
    upload.single('file')(req, res, (err) => {
      if (!err) {
        return next();
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          const sizeErr = new Error(`Uploaded file exceeds maximum allowed size of ${maxSizeMb} MB.`);
          sizeErr.statusCode = 400;
          return next(sizeErr);
        }
        const multerErr = new Error(`File upload error: ${err.message}`);
        multerErr.statusCode = 400;
        return next(multerErr);
      }
      return next(err);
    });
  };
}

async function safeRemoveUploadFile(filePath, uploadDir = env.UPLOAD_DIR) {
  if (!filePath || !isPathInsideUploadDir(filePath, uploadDir)) {
    return false;
  }
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function cleanupExpiredTempUploads({ now = new Date(), uploadDir = env.UPLOAD_DIR } = {}) {
  const expiredRecords = await UploadedFile.find({
    status: { $in: ['previewed', 'cancelled', 'failed', 'expired'] },
    tempFileCleanedAt: null,
    tempFileExpiresAt: { $lte: now },
  });

  let cleanedCount = 0;
  for (const record of expiredRecords) {
    await safeRemoveUploadFile(record.storagePath, uploadDir);
    record.tempFileCleanedAt = now;
    if (record.status === 'previewed') {
      record.status = 'expired';
    }
    await record.save();
    cleanedCount += 1;
  }
  return cleanedCount;
}

module.exports = {
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  ensureUploadDirExists,
  isPathInsideUploadDir,
  createLeadUploadMiddleware,
  safeRemoveUploadFile,
  cleanupExpiredTempUploads,
};
