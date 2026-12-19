const mongoose = require('mongoose');
const { redactPiiFromText } = require('../utils/callingPrivacy');

const CONVERSATION_STAGES = Object.freeze([
  'greeting',
  'qualification_discovery',
  'course_guidance',
  'faq_objection_handling',
  'closing',
  'handover',
  'opted_out',
]);

const CONVERSATION_ROLES = Object.freeze(['student', 'assistant']);
const CONVERSATION_LANGUAGES = Object.freeze(['en', 'ta', 'ta-en', 'mixed']);
const OPT_OUT_CONFIDENCES = Object.freeze(['none', 'explicit', 'ambiguous']);
const TURN_PROCESSING_STATUSES = Object.freeze(['pending_side_effects', 'completed']);

const sanitizedTokenUsageSchema = new mongoose.Schema(
  {
    inputTokens: { type: Number, default: null, min: 0 },
    cachedInputTokens: { type: Number, default: null, min: 0 },
    outputTokens: { type: Number, default: null, min: 0 },
    totalTokens: { type: Number, default: null, min: 0 },
  },
  { _id: false }
);

const sanitizedProviderMetadataSchema = new mongoose.Schema(
  {
    provider: {
      type: String,
      enum: ['node_input', 'mock', 'openai'],
      default: 'mock',
      required: true,
    },
    model: {
      type: String,
      default: '',
      trim: true,
      maxlength: 120,
    },
    latencyMs: {
      type: Number,
      default: null,
      min: 0,
    },
    usageAvailable: {
      type: Boolean,
      default: false,
    },
    tokenUsage: {
      type: sanitizedTokenUsageSchema,
      default: () => ({}),
    },
    estimatedCostUsd: {
      type: Number,
      default: null,
      min: 0,
    },
    estimatedCostInr: {
      type: Number,
      default: null,
      min: 0,
    },
  },
  { _id: false }
);

const sanitizedOutcomeSummarySchema = new mongoose.Schema(
  {
    interestLevel: {
      type: String,
      enum: ['high', 'medium', 'low', 'none', 'unknown'],
      default: 'unknown',
    },
    interestedCourseIds: {
      type: [String],
      default: [],
    },
    studentQualification: {
      type: String,
      default: null,
      maxlength: 160,
    },
    preferredBatchOrMode: {
      type: String,
      default: null,
      maxlength: 120,
    },
    callbackRequested: {
      type: Boolean,
      default: false,
    },
    optOutDetected: {
      type: Boolean,
      default: false,
    },
    ambiguousRefusal: {
      type: Boolean,
      default: false,
    },
    requiresHumanHandover: {
      type: Boolean,
      default: false,
    },
    summaryNotes: {
      type: String,
      default: '',
      maxlength: 600,
    },
  },
  { _id: false }
);

const sanitizedSpeechMetadataSchema = new mongoose.Schema(
  {
    isSpeechTurn: { type: Boolean, default: true },
    executionMode: { type: String, enum: ['offline_simulated'], default: 'offline_simulated' },
    sttProvider: { type: String, default: '', maxlength: 64 },
    sttStatus: { type: String, default: '', maxlength: 32 },
    sttDetectedLanguage: { type: String, default: '', maxlength: 16 },
    sttConfidence: { type: Number, default: null, min: 0, max: 1 },
    sttLatencyMs: { type: Number, default: null, min: 0 },
    inputAudioFormat: { type: String, default: '', maxlength: 16 },
    inputSampleRate: { type: Number, default: null },
    inputChannels: { type: Number, default: null },
    inputAudioBytes: { type: Number, default: null, min: 0 },
    inputAudioSha256: { type: String, default: '', maxlength: 64 },
    inputDurationMs: { type: Number, default: null, min: 0 },
    durationValidated: { type: Boolean, default: false },
    transcriptLength: { type: Number, default: null, min: 0 },
    ttsProvider: { type: String, default: '', maxlength: 64 },
    ttsVoiceId: { type: String, default: '', maxlength: 64 },
    ttsAudioFormat: { type: String, default: '', maxlength: 16 },
    ttsSampleRate: { type: Number, default: null },
    ttsChannels: { type: Number, default: null },
    ttsDurationMs: { type: Number, default: null, min: 0 },
    ttsLatencyMs: { type: Number, default: null, min: 0 },
    outputAudioBytes: { type: Number, default: null, min: 0 },
    outputAudioSha256: { type: String, default: '', maxlength: 64 },
    outputAudioValidated: { type: Boolean, default: false },
    ttsExecuted: { type: Boolean, default: false },
  },
  { _id: false }
);

const conversationTurnSchema = new mongoose.Schema(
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
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAgent',
      required: true,
    },
    agentVersion: {
      type: Number,
      required: true,
      min: 1,
    },
    turnId: {
      type: String,
      required: true,
      trim: true,
      minlength: 4,
      maxlength: 120,
    },
    turnSequence: {
      type: Number,
      required: true,
      min: 1,
    },
    role: {
      type: String,
      enum: CONVERSATION_ROLES,
      required: true,
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 2000,
    },
    conversationStage: {
      type: String,
      enum: CONVERSATION_STAGES,
      default: 'greeting',
      required: true,
    },
    language: {
      type: String,
      enum: CONVERSATION_LANGUAGES,
      required: true,
    },
    citedKnowledgeIds: {
      type: [String],
      default: [],
    },
    usedFallback: {
      type: Boolean,
      default: false,
    },
    requiresHumanHandover: {
      type: Boolean,
      default: false,
    },
    handoverReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 240,
    },
    optOutDetected: {
      type: Boolean,
      default: false,
    },
    optOutConfidence: {
      type: String,
      enum: OPT_OUT_CONFIDENCES,
      default: 'none',
    },
    optOutReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 240,
    },
    ambiguousRefusal: {
      type: Boolean,
      default: false,
    },
    safetyFlags: {
      type: [String],
      default: [],
    },
    outcomeSummary: {
      type: sanitizedOutcomeSummarySchema,
      default: null,
    },
    speechMetadata: {
      type: sanitizedSpeechMetadataSchema,
      default: null,
    },
    providerMetadata: {
      type: sanitizedProviderMetadataSchema,
      default: () => ({ provider: 'mock', model: '' }),
    },
    requestPayloadHash: {
      type: String,
      default: '',
      trim: true,
    },
    correlationId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    isSimulated: {
      type: Boolean,
      default: true,
      required: true,
      validate: {
        validator(v) {
          return v === true;
        },
        message: 'Conversation turns must remain explicitly marked simulated.',
      },
    },
    // [Step 5C Durable Recovery Checkpoints] Enables standalone MongoDB restart-safe side-effect resumption
    processingStatus: {
      type: String,
      enum: TURN_PROCESSING_STATUSES,
      default: 'completed',
      required: true,
    },
    leadOptOutApplied: {
      type: Boolean,
      default: false,
    },
    queueCancelled: {
      type: Boolean,
      default: false,
    },
    sessionStateUpdated: {
      type: Boolean,
      default: false,
    },
    auditRecorded: {
      type: Boolean,
      default: false,
    },
    completedAt: {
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
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        delete ret.requestPayloadHash;
        return ret;
      },
    },
  }
);

conversationTurnSchema.pre('validate', function sanitizeTurnFields(next) {
  if (this.content) {
    this.content = redactPiiFromText(this.content).trim().slice(0, 2000);
  }
  if (this.handoverReason) {
    this.handoverReason = redactPiiFromText(this.handoverReason).trim().slice(0, 240);
  }
  if (this.optOutReason) {
    this.optOutReason = redactPiiFromText(this.optOutReason).trim().slice(0, 240);
  }
  if (this.outcomeSummary && this.outcomeSummary.summaryNotes) {
    this.outcomeSummary.summaryNotes = redactPiiFromText(this.outcomeSummary.summaryNotes)
      .trim()
      .slice(0, 600);
  }
  return next();
});

conversationTurnSchema.index({ callSessionId: 1, turnSequence: 1 }, { unique: true });
conversationTurnSchema.index({ callSessionId: 1, turnId: 1, role: 1 }, { unique: true });
conversationTurnSchema.index({ leadId: 1, createdAt: -1 });
conversationTurnSchema.index({ campaignId: 1, createdAt: -1 });
conversationTurnSchema.index({ optOutDetected: 1, createdAt: -1 });

const ConversationTurn = mongoose.model('ConversationTurn', conversationTurnSchema);
ConversationTurn.CONVERSATION_STAGES = CONVERSATION_STAGES;
ConversationTurn.CONVERSATION_ROLES = CONVERSATION_ROLES;
ConversationTurn.CONVERSATION_LANGUAGES = CONVERSATION_LANGUAGES;
ConversationTurn.TURN_PROCESSING_STATUSES = TURN_PROCESSING_STATUSES;

module.exports = ConversationTurn;
