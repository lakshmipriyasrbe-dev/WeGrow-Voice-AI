const mongoose = require('mongoose');

const LEAD_LANGUAGES = Object.freeze(['ta', 'en', 'ta-en', 'unknown']);
const LEAD_SOURCES = Object.freeze(['excel_upload', 'csv_upload', 'manual', 'php_api']);
const LEAD_STATUSES = Object.freeze([
  'new',
  'queued',
  'called',
  'interested',
  'not_interested',
  'callback',
  'converted',
  'opted_out',
  'invalid',
]);
const CONSENT_STATUSES = Object.freeze(['unknown', 'granted', 'opted_out']);

const leadSchema = new mongoose.Schema(
  {
    studentName: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 120,
    },
    rawMobile: {
      type: String,
      required: true,
      trim: true,
      maxlength: 30,
    },
    normalizedMobile: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      match: [/^\+91[6-9]\d{9}$/, 'normalizedMobile must be a valid Indian E.164 mobile number (+91XXXXXXXXXX).'],
    },
    course: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    qualification: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    preferredLanguage: {
      type: String,
      enum: LEAD_LANGUAGES,
      default: 'unknown',
    },
    enquiryDate: {
      type: Date,
      default: null,
    },
    source: {
      type: String,
      enum: LEAD_SOURCES,
      required: true,
      default: 'manual',
    },
    uploadFileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'UploadedFile',
      default: null,
    },
    status: {
      type: String,
      enum: LEAD_STATUSES,
      default: 'new',
    },
    doNotCall: {
      type: Boolean,
      default: false,
    },
    consentStatus: {
      type: String,
      enum: CONSENT_STATUSES,
      default: 'unknown',
    },
    consentSource: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    consentRecordedAt: {
      type: Date,
      default: null,
    },
    consentEvidenceRef: {
      type: String,
      trim: true,
      maxlength: 255,
      default: '',
    },
    optedOutAt: {
      type: Date,
      default: null,
    },
    optOutReason: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },
    notes: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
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

// Keep opt-out flags consistent so an opted-out lead stays protected from future calling
leadSchema.pre('save', function enforceOptOutConsistency(next) {
  if (this.doNotCall || this.status === 'opted_out' || this.consentStatus === 'opted_out') {
    this.doNotCall = true;
    this.status = 'opted_out';
    this.consentStatus = 'opted_out';
    if (!this.optedOutAt) {
      this.optedOutAt = new Date();
    }
  }
  next();
});

leadSchema.methods.isCallable = function isCallable() {
  return (
    !this.doNotCall &&
    this.status !== 'opted_out' &&
    this.consentStatus !== 'opted_out' &&
    this.status !== 'invalid'
  );
};

leadSchema.index({ status: 1, createdAt: -1 });
leadSchema.index({ course: 1, status: 1 });
leadSchema.index({ preferredLanguage: 1 });
leadSchema.index({ source: 1 });
leadSchema.index({ doNotCall: 1, status: 1 });
leadSchema.index({ consentStatus: 1 });
leadSchema.index({ uploadFileId: 1 });

const Lead = mongoose.model('Lead', leadSchema);

module.exports = Lead;
module.exports.LEAD_LANGUAGES = LEAD_LANGUAGES;
module.exports.LEAD_SOURCES = LEAD_SOURCES;
module.exports.LEAD_STATUSES = LEAD_STATUSES;
module.exports.CONSENT_STATUSES = CONSENT_STATUSES;
