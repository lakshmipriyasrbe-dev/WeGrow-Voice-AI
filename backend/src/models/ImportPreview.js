const mongoose = require('mongoose');

const PREVIEW_ROW_CLASSIFICATIONS = Object.freeze([
  'valid_new',
  'duplicate_db',
  'duplicate_file',
  'invalid',
]);

const ROW_PROCESSING_STATUSES = Object.freeze([
  'pending',
  'created',
  'updated',
  'skipped',
  'protected_opt_out',
  'failed',
]);

const stagedRowSchema = new mongoose.Schema(
  {
    rowNumber: { type: Number, required: true },
    classification: {
      type: String,
      enum: PREVIEW_ROW_CLASSIFICATIONS,
      required: true,
    },
    studentName: { type: String, trim: true, default: '' },
    rawMobile: { type: String, trim: true, default: '' },
    normalizedMobile: { type: String, trim: true, default: '' },
    course: { type: String, trim: true, default: '' },
    qualification: { type: String, trim: true, default: '' },
    preferredLanguage: { type: String, trim: true, default: 'unknown' },
    enquiryDate: { type: Date, default: null },
    existingLeadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      default: null,
    },
    existingLeadOptedOut: { type: Boolean, default: false },
    validationErrors: { type: [String], default: [] },
    rowStatus: {
      type: String,
      enum: ROW_PROCESSING_STATUSES,
      default: 'pending',
    },
    processedAt: { type: Date, default: null },
    errorMessage: { type: String, default: '' },
  },
  { _id: false }
);

const importPreviewSchema = new mongoose.Schema(
  {
    uploadFileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'UploadedFile',
      required: true,
      unique: true,
    },
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    detectedHeaders: {
      type: [String],
      default: [],
    },
    suggestedMapping: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    rows: {
      type: [stagedRowSchema],
      default: [],
    },
    expiresAt: {
      type: Date,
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

importPreviewSchema.index({ uploadedBy: 1 });
importPreviewSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const ImportPreview = mongoose.model('ImportPreview', importPreviewSchema);

module.exports = ImportPreview;
module.exports.PREVIEW_ROW_CLASSIFICATIONS = PREVIEW_ROW_CLASSIFICATIONS;
module.exports.ROW_PROCESSING_STATUSES = ROW_PROCESSING_STATUSES;
