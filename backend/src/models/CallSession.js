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

const TELEPHONY_STATES = Object.freeze([
  'not_applicable',
  'initiating',
  'initiated',
  'ringing',
  'answered',
  'in_progress',
  'handover',
  'opted_out',
  'completed',
  'busy',
  'no_answer',
  'rejected',
  'failed',
  'cancelled',
  'interrupted',
]);

const FOLLOW_UP_STATUSES = Object.freeze([
  'pending',
  'scheduled',
  'completed',
  'not_required',
]);

const PROVIDER_TERMINATION_STATUSES = Object.freeze([
  'none',
  'pending',
  'failed',
  'completed',
  'lost_on_restart',
]);

const ACTIVE_SESSION_STATUSES = Object.freeze(['prepared']);
const { redactPiiFromText } = require('../utils/callingPrivacy');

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
    telephonyProvider: {
      type: String,
      default: '',
      trim: true,
      maxlength: 80,
    },
    telephonyState: {
      type: String,
      enum: TELEPHONY_STATES,
      default: 'not_applicable',
      required: true,
    },
    engineProcessInstanceId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    engineStartedAt: {
      type: Date,
      default: null,
    },
    lastWebhookSequence: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastWebhookAt: {
      type: Date,
      default: null,
    },
    ringingAt: {
      type: Date,
      default: null,
    },
    answeredAt: {
      type: Date,
      default: null,
    },
    durationSeconds: {
      type: Number,
      default: null,
      min: 0,
    },
    hangupCause: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    followUpStatus: {
      type: String,
      enum: FOLLOW_UP_STATUSES,
      default: 'pending',
    },
    followUpNotes: {
      type: String,
      default: '',
      trim: true,
      maxlength: 600,
    },
    followUpUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    followUpUpdatedAt: {
      type: Date,
      default: null,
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
    dispatchRequestHash: {
      type: String,
      default: '',
      trim: true,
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
    terminalReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    pendingProviderTermination: {
      type: Boolean,
      default: false,
    },
    providerTerminationStatus: {
      type: String,
      enum: PROVIDER_TERMINATION_STATUSES,
      default: 'none',
    },
    providerTerminationReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    providerTerminationRequestedAt: {
      type: Date,
      default: null,
    },
    providerTerminationCompletedAt: {
      type: Date,
      default: null,
    },
    providerTerminationAttempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    providerTerminationLastError: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    terminationClaimToken: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    terminationClaimedUntil: {
      type: Date,
      default: null,
    },
    terminationClaimedBy: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    terminationNextRetryAt: {
      type: Date,
      default: null,
    },
    terminationRetryExhausted: {
      type: Boolean,
      default: false,
    },
    providerRestartDetectedAt: {
      type: Date,
      default: null,
    },
    providerLostEngineInstanceId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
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
        delete ret.dispatchRequestHash;
        delete ret.pendingTurnLeaseToken;
        delete ret.terminationClaimToken;
        if (ret.handoverReason) {
          ret.handoverReason = redactPiiFromText(ret.handoverReason).trim();
        }
        if (ret.followUpNotes) {
          ret.followUpNotes = redactPiiFromText(ret.followUpNotes).trim();
        }
        return ret;
      },
    },
  }
);

callSessionSchema.pre('validate', function enforceSessionInvariants(next) {
  try {
    if (this.followUpNotes) {
      this.followUpNotes = redactPiiFromText(this.followUpNotes).trim().slice(0, 600);
    }
    if (this.handoverReason) {
      this.handoverReason = redactPiiFromText(this.handoverReason).trim().slice(0, 300);
    }
    if (this.terminalReason) {
      this.terminalReason = redactPiiFromText(this.terminalReason).trim().slice(0, 300);
    }
    if (this.providerTerminationReason) {
      this.providerTerminationReason = redactPiiFromText(this.providerTerminationReason)
        .trim()
        .slice(0, 300);
    }
    if (this.providerTerminationLastError) {
      this.providerTerminationLastError = redactPiiFromText(this.providerTerminationLastError)
        .trim()
        .slice(0, 300);
    }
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
callSessionSchema.index({ providerCallId: 1 }, { sparse: true });
callSessionSchema.index({ leadId: 1, createdAt: -1 });
callSessionSchema.index({ campaignId: 1, createdAt: -1 });
callSessionSchema.index({ agentId: 1, createdAt: -1 });
callSessionSchema.index({ status: 1, heartbeatAt: 1 });
callSessionSchema.index({ createdAt: -1 });
callSessionSchema.index({ followUpStatus: 1, createdAt: -1 });
callSessionSchema.index({ telephonyState: 1, createdAt: -1 });
callSessionSchema.index(
  {
    pendingProviderTermination: 1,
    providerTerminationStatus: 1,
    terminationRetryExhausted: 1,
    terminationNextRetryAt: 1,
    terminationClaimedUntil: 1,
  },
  { partialFilterExpression: { pendingProviderTermination: true } }
);

const CallSession = mongoose.model('CallSession', callSessionSchema);
CallSession.CALL_SESSION_STATUSES = CALL_SESSION_STATUSES;
CallSession.ACTIVE_SESSION_STATUSES = ACTIVE_SESSION_STATUSES;
CallSession.TELEPHONY_STATES = TELEPHONY_STATES;
CallSession.FOLLOW_UP_STATUSES = FOLLOW_UP_STATUSES;
CallSession.PROVIDER_TERMINATION_STATUSES = PROVIDER_TERMINATION_STATUSES;

module.exports = CallSession;
