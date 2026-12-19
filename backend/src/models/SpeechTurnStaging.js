const mongoose = require('mongoose');

const STAGING_STATUSES = Object.freeze([
  'pending_python',
  'failed_retryable',
  'failed_terminal',
  'promoted',
  'abandoned',
]);

const UNRESOLVED_STAGING_STATUSES = Object.freeze(['pending_python', 'failed_retryable']);
const EXPIRING_STAGING_STATUSES = Object.freeze(['failed_terminal', 'abandoned']);
const DEFAULT_STAGING_RETENTION_MS = 24 * 60 * 60 * 1000;

const speechAudioMetaSchema = new mongoose.Schema(
  {
    audioFormat: { type: String, enum: ['wav', 'pcm16', 'ogg'], required: true },
    sampleRate: { type: Number, required: true },
    channels: { type: Number, required: true, min: 1, max: 2 },
    payloadBytes: { type: Number, required: true, min: 1 },
    inputAudioSha256: { type: String, required: true, minlength: 64, maxlength: 64 },
    inputDurationMs: { type: Number, default: null, min: 0 },
    durationValidated: { type: Boolean, default: false },
    outputAudioFormat: { type: String, enum: ['wav', 'pcm16', 'ogg'], default: 'wav' },
    outputSampleRate: { type: Number, default: 16000 },
    outputChannels: { type: Number, default: 1, min: 1, max: 2 },
    voiceId: { type: String, default: 'default', maxlength: 64 },
    speakingRate: { type: Number, default: 1.0, min: 0.5, max: 2.0 },
    language: { type: String, enum: ['ta', 'en', 'ta-en'], required: true },
  },
  { _id: false }
);

const speechTurnStagingSchema = new mongoose.Schema(
  {
    callSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallSession',
      required: true,
    },
    campaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Campaign',
      required: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
    },
    turnId: {
      type: String,
      required: true,
      trim: true,
      minlength: 4,
      maxlength: 120,
    },
    requestId: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 80,
    },
    correlationId: {
      type: String,
      required: true,
      trim: true,
      minlength: 4,
      maxlength: 128,
    },
    inputAudioHash: {
      type: String,
      required: true,
      minlength: 64,
      maxlength: 64,
    },
    audioMeta: {
      type: speechAudioMetaSchema,
      required: true,
    },
    leaseToken: {
      type: String,
      default: '',
      trim: true,
      maxlength: 160,
    },
    fenceToken: {
      type: Number,
      default: 0,
      min: 0,
    },
    stagingVersion: {
      type: Number,
      default: 1,
      min: 1,
    },
    status: {
      type: String,
      enum: STAGING_STATUSES,
      default: 'pending_python',
      required: true,
    },
    attemptCount: {
      type: Number,
      default: 1,
      min: 1,
    },
    lastErrorCode: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    lastErrorStatus: {
      type: Number,
      default: null,
    },
    abandonmentReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 240,
    },
    abandonedAt: {
      type: Date,
      default: null,
    },
    promotedStudentTurnId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ConversationTurn',
      default: null,
    },
    promotedAssistantTurnId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ConversationTurn',
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
    },
    createdBy: {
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
        delete ret.leaseToken;
        return ret;
      },
    },
  }
);

speechTurnStagingSchema.pre('validate', function enforceStagingTtlInvariants(next) {
  if (EXPIRING_STAGING_STATUSES.includes(this.status)) {
    if (!(this.expiresAt instanceof Date) || Number.isNaN(this.expiresAt.getTime())) {
      this.expiresAt = new Date(Date.now() + DEFAULT_STAGING_RETENTION_MS);
    }
  } else {
    this.expiresAt = null;
  }
  return next();
});

speechTurnStagingSchema.index({ callSessionId: 1, turnId: 1 }, { unique: true });
speechTurnStagingSchema.index({ status: 1, callSessionId: 1, updatedAt: 1 });
speechTurnStagingSchema.index(
  { expiresAt: 1 },
  {
    expireAfterSeconds: 0,
    partialFilterExpression: {
      status: { $in: [...EXPIRING_STAGING_STATUSES] },
      expiresAt: { $type: 'date' },
    },
  }
);

const SpeechTurnStaging = mongoose.model('SpeechTurnStaging', speechTurnStagingSchema);
SpeechTurnStaging.STAGING_STATUSES = STAGING_STATUSES;
SpeechTurnStaging.UNRESOLVED_STAGING_STATUSES = UNRESOLVED_STAGING_STATUSES;
SpeechTurnStaging.EXPIRING_STAGING_STATUSES = EXPIRING_STAGING_STATUSES;
SpeechTurnStaging.DEFAULT_STAGING_RETENTION_MS = DEFAULT_STAGING_RETENTION_MS;

module.exports = SpeechTurnStaging;
