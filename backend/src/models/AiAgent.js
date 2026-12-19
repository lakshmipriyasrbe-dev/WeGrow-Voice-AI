const mongoose = require('mongoose');
const {
  createCanonicalFencingFields,
} = require('./schemas/canonicalAuditSchema');
const {
  AGENT_LANGUAGES,
  AGENT_LANGUAGE_SWITCH_MODES,
  AGENT_STATUSES,
  AGENT_SYNC_STATUSES,
  LOCKED_COMPLIANCE_GUARDRAILS,
} = require('../utils/aiAgentConstants');

const linkedKnowledgeRefSchema = new mongoose.Schema(
  {
    knowledgeBaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeBase',
      required: true,
    },
    seriesId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeSeries',
      required: true,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    type: {
      type: String,
      required: true,
      trim: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 160,
    },
    language: {
      type: String,
      enum: AGENT_LANGUAGES,
      required: true,
    },
  },
  { _id: false }
);

const instructionsSchema = new mongoose.Schema(
  {
    roleAndResponsibilities: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 2000,
    },
    objectives: {
      type: [String],
      required: true,
      validate: {
        validator(arr) {
          return Array.isArray(arr) && arr.length >= 1 && arr.length <= 15;
        },
        message: 'Agent instructions must include between 1 and 15 conversation objectives.',
      },
    },
    introductionInstructions: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 1500,
    },
    enquiryHandlingInstructions: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 2500,
    },
    followUpQuestions: {
      type: [String],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= 15;
        },
        message: 'followUpQuestions cannot exceed 15 items.',
      },
    },
    closingInstructions: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 1500,
    },
    unclearOrUnrelatedInstructions: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 1500,
    },
  },
  { _id: false }
);

const escalationRulesSchema = new mongoose.Schema(
  {
    escalateToHumanOnComplaints: {
      type: Boolean,
      default: true,
    },
    escalateOnComplexFeeDispute: {
      type: Boolean,
      default: true,
    },
    escalateOnOptOutRequest: {
      type: Boolean,
      default: true,
    },
    maxConsecutiveClarifications: {
      type: Number,
      default: 2,
      min: 1,
      max: 5,
    },
    escalationMessage: {
      type: String,
      trim: true,
      maxlength: 500,
      default:
        'Thank you for sharing that. I will arrange for a human admissions counsellor at WeGrow to assist you further.',
    },
  },
  { _id: false }
);

function mustRemainTrue(fieldName) {
  return {
    type: Boolean,
    default: true,
    required: true,
    validate: {
      validator(val) {
        return val === true;
      },
      message: `Compliance guardrail "${fieldName}" is mandatory and cannot be disabled.`,
    },
  };
}

const complianceGuardrailsSchema = new mongoose.Schema(
  {
    enforceDoNotCall: mustRemainTrue('enforceDoNotCall'),
    requireConsentVerification: mustRemainTrue('requireConsentVerification'),
    honorOptOutImmediately: mustRemainTrue('honorOptOutImmediately'),
    forbidUnapprovedFeesOrDiscounts: mustRemainTrue('forbidUnapprovedFeesOrDiscounts'),
    forbidPlacementGuarantees: mustRemainTrue('forbidPlacementGuarantees'),
  },
  { _id: false }
);

const aiAgentSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 2,
      maxlength: 140,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    identity: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 300,
    },
    roleTitle: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 120,
    },
    personalityStyle: {
      type: String,
      required: true,
      trim: true,
      minlength: 5,
      maxlength: 500,
    },
    welcomeGreeting: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 1000,
    },
    primaryLanguage: {
      type: String,
      enum: AGENT_LANGUAGES,
      required: true,
    },
    supportedLanguages: {
      type: [String],
      enum: AGENT_LANGUAGES,
      required: true,
      validate: {
        validator(arr) {
          return Array.isArray(arr) && arr.length >= 1;
        },
        message: 'supportedLanguages must include at least one supported language.',
      },
    },
    languageSwitchingMode: {
      type: String,
      enum: AGENT_LANGUAGE_SWITCH_MODES,
      default: 'auto_detect',
      required: true,
    },
    instructions: {
      type: instructionsSchema,
      required: true,
    },
    escalationRules: {
      type: escalationRulesSchema,
      default: () => ({}),
      required: true,
    },
    complianceGuardrails: {
      type: complianceGuardrailsSchema,
      default: () => ({ ...LOCKED_COMPLIANCE_GUARDRAILS }),
      required: true,
    },
    linkedKnowledgeVersions: {
      type: [linkedKnowledgeRefSchema],
      default: [],
    },
    status: {
      type: String,
      enum: AGENT_STATUSES,
      default: 'draft',
      required: true,
    },
    isOperational: {
      type: Boolean,
      default: false,
      required: true,
    },
    activeVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
    activatedAt: {
      type: Date,
      default: null,
    },
    deactivatedAt: {
      type: Date,
      default: null,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    ...createCanonicalFencingFields({
      syncStatuses: AGENT_SYNC_STATUSES,
      defaultSyncStatus: 'synced',
    }),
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

aiAgentSchema.pre('validate', function enforceAgentInvariants(next) {
  if (
    this.primaryLanguage &&
    Array.isArray(this.supportedLanguages) &&
    !this.supportedLanguages.includes(this.primaryLanguage)
  ) {
    this.supportedLanguages = [...new Set([this.primaryLanguage, ...this.supportedLanguages])];
  }

  // Operational readiness cannot be true unless the agent is active, synced, has no pending operation, and has >=1 linked KB.
  const canBeOperational =
    this.status === 'active' &&
    this.syncStatus === 'synced' &&
    !this.pendingOperation &&
    Array.isArray(this.linkedKnowledgeVersions) &&
    this.linkedKnowledgeVersions.length >= 1;

  if (this.isOperational && !canBeOperational) {
    this.isOperational = false;
  }

  return next();
});

aiAgentSchema.index({ slug: 1 }, { unique: true });
aiAgentSchema.index({ status: 1, syncStatus: 1, isOperational: 1 });
aiAgentSchema.index({ primaryLanguage: 1, status: 1 });
aiAgentSchema.index({ 'linkedKnowledgeVersions.knowledgeBaseId': 1 });
aiAgentSchema.index({ 'pendingOperation.operationId': 1 });
aiAgentSchema.index({ 'pendingOperation.leaseExpiresAt': 1 });
aiAgentSchema.index(
  { 'pendingLedgerOutbox.operationId': 1 },
  {
    partialFilterExpression: {
      'pendingLedgerOutbox.operationId': { $type: 'string', $gt: '' },
    },
  }
);

const AiAgent = mongoose.model('AiAgent', aiAgentSchema);

module.exports = AiAgent;
