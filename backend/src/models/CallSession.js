const mongoose = require('mongoose');
const {
  pinnedKnowledgeVersionSchema,
  consentReferenceSnapshotSchema,
  eligibilityDecisionSnapshotSchema,
  enforceImmutableComplianceInvariants,
} = require('./schemas/callingSnapshotSchema');

const CALL_SESSION_STATUSES = Object.freeze([
  'prepared',
  'blocked',
  'interrupted',
  'completed',
  'cancelled',
  'failed',
]);

const ACTIVE_SESSION_STATUSES = Object.freeze(['prepared']);

const callSessionSchema = new mongoose.Schema(
  {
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
    dispatchIdempotencyKey: {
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
    attemptNumber: {
      type: Number,
      required: true,
      min: 1,
    },
    direction: {
      type: String,
      enum: ['outbound'],
      default: 'outbound',
      required: true,
    },
    executionMode: {
      type: String,
      enum: ['compliance_dry_run', 'simulated_fastapi'],
      default: 'compliance_dry_run',
      required: true,
    },
    isSimulated: {
      type: Boolean,
      default: true,
      required: true,
      validate: {
        validator(v) {
          return v === true;
        },
        message: 'Call sessions in Step 2-4 must remain explicitly marked simulated.',
      },
    },
    placeholderConversation: {
      type: Boolean,
      default: true,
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
    simulatedLifecycleState: {
      type: String,
      default: '',
      trim: true,
      maxlength: 64,
    },
    simulatedTurnCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // [Proposed - Step 5C] Durable simulated conversation state managed by Node.js control plane
    conversationStage: {
      type: String,
      enum: [
        'greeting',
        'qualification_discovery',
        'course_guidance',
        'faq_objection_handling',
        'closing',
        'handover',
        'opted_out',
      ],
      default: 'greeting',
    },
    conversationLanguage: {
      type: String,
      enum: ['en', 'ta', 'ta-en', 'mixed'],
      default: 'ta-en',
    },
    requiresHumanHandover: {
      type: Boolean,
      default: false,
    },
    handoverReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    handoverFlaggedAt: {
      type: Date,
      default: null,
    },
    optOutDetected: {
      type: Boolean,
      default: false,
    },
    ambiguousRefusalDetected: {
      type: Boolean,
      default: false,
    },
    lastTurnId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    pendingTurnId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    pendingTurnLeaseToken: {
      type: String,
      default: '',
      trim: true,
      maxlength: 160,
    },
    pendingTurnFenceToken: {
      type: Number,
      default: 0,
      min: 0,
    },
    pendingTurnLeaseExpiresAt: {
      type: Date,
      default: null,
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
    liveCallingEnabled: {
      type: Boolean,
      default: false,
      required: true,
      validate: {
        validator(v) {
          return v === false;
        },
        message: 'Live calling execution is disabled in Module 6 Step 2.',
      },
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
    status: {
      type: String,
      enum: CALL_SESSION_STATUSES,
      default: 'prepared',
      required: true,
    },
    outcome: {
      type: String,
      enum: [
        'pending',
        'prepared_dry_run',
        'blocked_compliance',
        'interrupted',
        'cancelled',
        'failed',
        'simulated_completed',
        'simulated_failed',
      ],
      default: 'prepared_dry_run',
      required: true,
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
    dispatchedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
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
    heartbeatAt: {
      type: Date,
      required: true,
      default: () => new Date(),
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

callSessionSchema.pre('validate', function enforceSessionInvariants(next) {
  try {
    enforceImmutableComplianceInvariants(this, { allowBlocked: this.status === 'blocked' });
    return next();
  } catch (err) {
    return next(err);
  }
});

callSessionSchema.index({ dispatchIdempotencyKey: 1 }, { unique: true });
callSessionSchema.index({ callQueueId: 1, attemptNumber: 1 }, { unique: true });
callSessionSchema.index(
  { callQueueId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: { $in: ACTIVE_SESSION_STATUSES },
    },
  }
);
callSessionSchema.index({ leadId: 1, createdAt: -1 });
callSessionSchema.index({ campaignId: 1, createdAt: -1 });
callSessionSchema.index({ status: 1, heartbeatAt: 1 });

const CallSession = mongoose.model('CallSession', callSessionSchema);
CallSession.CALL_SESSION_STATUSES = CALL_SESSION_STATUSES;
CallSession.ACTIVE_SESSION_STATUSES = ACTIVE_SESSION_STATUSES;

module.exports = CallSession;
