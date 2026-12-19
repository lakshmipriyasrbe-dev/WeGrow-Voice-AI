const mongoose = require('mongoose');

const UPLOAD_STATUSES = Object.freeze([
  'previewed',
  'confirming',
  'confirmed',
  'cancelled',
  'expired',
  'failed',
]);

const DUPLICATE_POLICIES = Object.freeze(['skip', 'update']);

const rowErrorSchema = new mongoose.Schema(
  {
    rowNumber: { type: Number, required: true },
    rawMobile: { type: String, default: '' },
    field: { type: String, default: '' },
    message: { type: String, required: true },
  },
  { _id: false }
);

const uploadedFileSchema = new mongoose.Schema(
  {
    originalName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    storedFilename: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    storagePath: {
      type: String,
      required: true,
      trim: true,
    },
    fileType: {
      type: String,
      enum: ['xlsx', 'csv'],
      required: true,
    },
    mimeType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 150,
    },
    fileSizeBytes: {
      type: Number,
      required: true,
      min: 0,
    },
    sha256: {
      type: String,
      trim: true,
      default: '',
    },
    columnMapping: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    status: {
      type: String,
      enum: UPLOAD_STATUSES,
      default: 'previewed',
    },
    duplicatePolicy: {
      type: String,
      enum: DUPLICATE_POLICIES,
      default: null,
    },
    confirmationIdempotencyKey: {
      type: String,
      trim: true,
      default: undefined,
    },
    confirmedAt: {
      type: Date,
      default: null,
    },
    confirmedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    tempFileExpiresAt: {
      type: Date,
      required: true,
    },
    tempFileCleanedAt: {
      type: Date,
      default: null,
    },
    summary: {
      totalRows: { type: Number, default: 0 },
      validNewRows: { type: Number, default: 0 },
      duplicateInDbRows: { type: Number, default: 0 },
      duplicateInFileRows: { type: Number, default: 0 },
      invalidRows: { type: Number, default: 0 },
      processedRows: { type: Number, default: 0 },
      createdRows: { type: Number, default: 0 },
      updatedRows: { type: Number, default: 0 },
      skippedRows: { type: Number, default: 0 },
      protectedOptOutRows: { type: Number, default: 0 },
      failedRows: { type: Number, default: 0 },
    },
    lastError: {
      message: { type: String, default: '' },
      failedRowNumber: { type: Number, default: null },
      failedAt: { type: Date, default: null },
    },
    rowErrors: {
      type: [rowErrorSchema],
      default: [],
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

uploadedFileSchema.index({ uploadedBy: 1, createdAt: -1 });
uploadedFileSchema.index({ status: 1, createdAt: -1 });
uploadedFileSchema.index({ tempFileExpiresAt: 1, tempFileCleanedAt: 1 });
uploadedFileSchema.index({ confirmationIdempotencyKey: 1 }, { unique: true, sparse: true });

const UploadedFile = mongoose.model('UploadedFile', uploadedFileSchema);

module.exports = UploadedFile;
module.exports.UPLOAD_STATUSES = UPLOAD_STATUSES;
module.exports.DUPLICATE_POLICIES = DUPLICATE_POLICIES;
