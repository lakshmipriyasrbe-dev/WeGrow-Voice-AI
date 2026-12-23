const mongoose = require('mongoose');
const {
  pinnedKnowledgeVersionSchema,
  consentReferenceSnapshotSchema,
  eligibilityDecisionSnapshotSchema,
  enforceImmutableComplianceInvariants,
} = require('./schemas/callingSnapshotSchema');

const CALL_QUEUE_STATUSES = Object.freeze([
  'pending',
  'leased',
  'dispatching',
  'retry_scheduled',
  'prepared',
  'completed',
  'cancelled',
  'failed',
]);

const ACTIVE_QUEUE_STATUSES = Object.freeze([
  'pending',
  'leased',
  'dispatching',
  'retry_scheduled',
  'prepared',
]);

const callQueueSchema = new mongoose.Schema(
  {
    campaignId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Campaign',
      required: true,
    },
    campaignLeadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CampaignLead',
      required: true,
    },
    leadId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Lead',
      required: true,
    },
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAgent',
      required: true,
    },
    agentVersionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAgentVersion',
      required: true,
    },
    agentVersion: {
      type: Number,
      required: true,
      min: 1,
    },
    agentSnapshotHash: {
      type: String,
      required: true,
      trim: true,
    },
    linkedKnowledgeVersions: {
      type: [pinnedKnowledgeVersionSchema],
      required: true,
    },
    consentSnapshot: {
      type: consentReferenceSnapshotSchema,
      required: true,
    },
    eligibilityDecision: {
      type: eligibilityDecisionSnapshotSchema,
      required: true,
    },
    maskedMobile: {
      type: String,
      required: true,
      trim: true,
    },
    mobileHash: {
      type: String,
      required: true,
      trim: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 128,
    },
    requestPayloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: CALL_QUEUE_STATUSES,
      default: 'pending',
      required: true,
    },
    attemptCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    logicalAttemptCycle: {
      type: Number,
      default: 1,
      min: 1,
    },
    pendingExecutionIdempotencyKey: {
      type: String,
      default: null,
      trim: true,
    },
    maxAttempts: {
      type: Number,
      default: 3,
      min: 1,
      max: 5,
    },
    cooldownMinutes: {
      type: Number,
      default: 60,
      min: 5,
      max: 10080,
    },
    nextAttemptAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    workerId: {
      type: String,
      default: null,
      trim: true,
    },
    operationId: {
      type: String,
      default: null,
      trim: true,
    },
    leaseToken: {
      type: String,
      default: null,
      trim: true,
    },
    fenceToken: {
      type: Number,
      default: 0,
      min: 0,
    },
    leaseExpiresAt: {
      type: Date,
      default: null,
    },
    activeSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallSession',
      default: null,
    },
    recoveryCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastFailureCode: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    lastFailureReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    cancelledReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    terminalReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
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
        delete ret.leaseToken;
        delete ret.mobileHash;
        return ret;
      },
    },
  }
);

callQueueSchema.pre('validate', function enforceQueueCompliance(next) {
  try {
    enforceImmutableComplianceInvariants(this, { allowBlocked: false });
    return next();
  } catch (err) {
    return next(err);
  }
});

callQueueSchema.index({ idempotencyKey: 1 }, { unique: true });
callQueueSchema.index(
  { campaignId: 1, leadId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ACTIVE_QUEUE_STATUSES },
    },
  }
);
callQueueSchema.index({ status: 1, nextAttemptAt: 1 });
callQueueSchema.index({ status: 1, leaseExpiresAt: 1 });
callQueueSchema.index({ leadId: 1, lastAttemptAt: -1 });
callQueueSchema.index({ campaignId: 1, status: 1, createdAt: -1 });

const CallQueue = mongoose.model('CallQueue', callQueueSchema);
CallQueue.CALL_QUEUE_STATUSES = CALL_QUEUE_STATUSES;
CallQueue.ACTIVE_QUEUE_STATUSES = ACTIVE_QUEUE_STATUSES;

module.exports = CallQueue;
