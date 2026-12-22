const mongoose = require('mongoose');
const {
  pinnedKnowledgeVersionSchema,
  consentReferenceSnapshotSchema,
  eligibilityDecisionSnapshotSchema,
  enforceImmutableComplianceInvariants,
} = require('./schemas/callingSnapshotSchema');

const CALL_ATTEMPT_STATUSES = Object.freeze([
  'prepared',
  'ringing',
  'answered',
  'busy',
  'no_answer',
  'rejected',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'blocked',
  'simulated_completed',
]);

const callAttemptSchema = new mongoose.Schema(
  {
    callSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallSession',
      required: true,
    },
    callQueueId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallQueue',
      required: true,
    },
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
    attemptNumber: {
      type: Number,
      required: true,
      min: 1,
    },
    attemptIdempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 160,
    },
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      required: true,
      min: 1,
    },
    status: {
      type: String,
      enum: CALL_ATTEMPT_STATUSES,
      default: 'prepared',
      required: true,
    },
    adapterMode: {
      type: String,
      enum: ['disabled', 'simulated_fastapi'],
      default: 'disabled',
      required: true,
    },
    correlationId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    providerCallId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    providerName: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    providerHangupCode: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    durationSeconds: {
      type: Number,
      default: null,
      min: 0,
    },
    logicalIdempotencyKey: {
      type: String,
      default: '',
      trim: true,
      maxlength: 160,
    },
    idempotentReplayFromEngine: {
      type: Boolean,
      default: false,
    },
    recordingEnabled: {
      type: Boolean,
      default: false,
      required: true,
      validate: {
        validator(v) {
          return v === false;
        },
        message: 'Call recording must remain disabled.',
      },
    },
    maskedMobile: {
      type: String,
      required: true,
      trim: true,
    },
    dialedMobileHash: {
      type: String,
      required: true,
      trim: true,
    },
    failureCode: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    failureReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    startedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
    endedAt: {
      type: Date,
      default: null,
    },
    createdBy: {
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
        delete ret.dialedMobileHash;
        return ret;
      },
    },
  }
);

callAttemptSchema.pre('validate', function enforceAttemptInvariants(next) {
  try {
    enforceImmutableComplianceInvariants(this, { allowBlocked: this.status === 'blocked' });
    return next();
  } catch (err) {
    return next(err);
  }
});

callAttemptSchema.index({ attemptIdempotencyKey: 1 }, { unique: true });
callAttemptSchema.index({ callQueueId: 1, attemptNumber: 1 }, { unique: true });
callAttemptSchema.index({ callSessionId: 1, attemptNumber: 1 }, { unique: true });
callAttemptSchema.index({ leadId: 1, createdAt: -1 });
callAttemptSchema.index({ campaignId: 1, createdAt: -1 });

const CallAttempt = mongoose.model('CallAttempt', callAttemptSchema);
CallAttempt.CALL_ATTEMPT_STATUSES = CALL_ATTEMPT_STATUSES;

module.exports = CallAttempt;
