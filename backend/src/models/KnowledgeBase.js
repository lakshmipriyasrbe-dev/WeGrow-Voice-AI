const mongoose = require('mongoose');
const {
  createCanonicalFencingFields,
} = require('./schemas/canonicalAuditSchema');
const {
  AGENT_LANGUAGES,
  KNOWLEDGE_TYPES,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_POLICY_CATEGORIES,
  KNOWLEDGE_BASE_SYNC_STATUSES,
} = require('../utils/aiAgentConstants');

const pendingReservationSchema = new mongoose.Schema(
  {
    agentId: {
      type: String,
      required: true,
      trim: true,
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
    reservedAt: {
      type: Date,
      required: true,
    },
    leaseExpiresAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const activeAgentRefSchema = new mongoose.Schema(
  {
    agentId: {
      type: String,
      required: true,
      trim: true,
    },
    agentVersion: {
      type: Number,
      required: true,
      min: 1,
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
    activatedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const courseDetailsSchema = new mongoose.Schema(
  {
    courseName: { type: String, trim: true, maxlength: 160, default: '' },
    duration: { type: String, trim: true, maxlength: 120, default: '' },
    eligibility: { type: String, trim: true, maxlength: 400, default: '' },
    feesSummary: { type: String, trim: true, maxlength: 400, default: '' },
    trainingMode: { type: String, trim: true, maxlength: 120, default: '' },
    placementGuidance: { type: String, trim: true, maxlength: 500, default: '' },
    keyHighlights: {
      type: [String],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= 20;
        },
        message: 'keyHighlights cannot exceed 20 items.',
      },
    },
  },
  { _id: false }
);

const faqDetailsSchema = new mongoose.Schema(
  {
    question: { type: String, trim: true, maxlength: 400, default: '' },
    answer: { type: String, trim: true, maxlength: 2000, default: '' },
    topicTags: {
      type: [String],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= 20;
        },
        message: 'topicTags cannot exceed 20 items.',
      },
    },
  },
  { _id: false }
);

const policyDetailsSchema = new mongoose.Schema(
  {
    policyCategory: {
      type: String,
      enum: [...KNOWLEDGE_POLICY_CATEGORIES, ''],
      default: '',
    },
    rules: {
      type: [String],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= 30;
        },
        message: 'rules cannot exceed 30 items.',
      },
    },
  },
  { _id: false }
);

const IMMUTABLE_APPROVED_KNOWLEDGE_FIELDS = new Set([
  'seriesId',
  'version',
  'type',
  'title',
  'summary',
  'content',
  'language',
  'keywords',
  'courseDetails',
  'faqDetails',
  'policyDetails',
  'sourceVersion',
  'createdFromOperationId',
  'approvedAt',
  'approvedBy',
]);

const knowledgeBaseSchema = new mongoose.Schema(
  {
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
      enum: KNOWLEDGE_TYPES,
      required: true,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 160,
    },
    summary: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
    content: {
      type: String,
      required: true,
      trim: true,
      minlength: 10,
      maxlength: 10000,
    },
    language: {
      type: String,
      enum: AGENT_LANGUAGES,
      required: true,
    },
    keywords: {
      type: [String],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= 30;
        },
        message: 'keywords cannot exceed 30 items.',
      },
    },
    courseDetails: {
      type: courseDetailsSchema,
      default: undefined,
    },
    faqDetails: {
      type: faqDetailsSchema,
      default: undefined,
    },
    policyDetails: {
      type: policyDetailsSchema,
      default: undefined,
    },
    status: {
      type: String,
      enum: KNOWLEDGE_STATUSES,
      default: 'draft',
      required: true,
    },
    sourceVersion: {
      type: Number,
      default: null,
      min: 1,
    },
    createdFromOperationId: {
      type: String,
      default: null,
      trim: true,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    pendingReservations: {
      type: [pendingReservationSchema],
      default: [],
    },
    activeAgentRefs: {
      type: [activeAgentRefSchema],
      default: [],
    },
    ...createCanonicalFencingFields({
      syncStatuses: KNOWLEDGE_BASE_SYNC_STATUSES,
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

knowledgeBaseSchema.post('init', function captureLoadedStatus(doc) {
  doc.$locals.loadedStatus = doc.status;
});

knowledgeBaseSchema.pre('save', function enforceImmutableApprovedContent(next) {
  if (this.isNew) {
    return next();
  }

  const priorStatus = this.$locals.loadedStatus || this.status;
  if (priorStatus !== 'draft') {
    for (const path of this.modifiedPaths()) {
      const rootField = path.split('.')[0];
      if (IMMUTABLE_APPROVED_KNOWLEDGE_FIELDS.has(rootField)) {
        return next(
          new Error(
            `Cannot modify immutable field "${rootField}" on ${priorStatus} KnowledgeBase version.`
          )
        );
      }
    }
  }
  return next();
});

function guardImmutableKnowledgeQueryUpdate(next) {
  const queryFilter = this.getFilter() || {};
  const update = this.getUpdate() || {};
  const touchedPaths = new Set();

  for (const op of ['$set', '$unset', '$inc', '$push', '$addToSet']) {
    if (update[op] && typeof update[op] === 'object') {
      for (const k of Object.keys(update[op])) {
        touchedPaths.add(k.split('.')[0]);
      }
    }
  }
  for (const k of Object.keys(update)) {
    if (!k.startsWith('$')) {
      touchedPaths.add(k.split('.')[0]);
    }
  }

  // Note: approving (draft -> approved) sets approvedAt/approvedBy in a query guarded with { status: 'draft' }.
  const isDraftGuardedUpdate = queryFilter.status === 'draft';
  if (!isDraftGuardedUpdate) {
    for (const field of touchedPaths) {
      if (IMMUTABLE_APPROVED_KNOWLEDGE_FIELDS.has(field)) {
        return next(
          new Error(
            `Immutable KnowledgeBase field "${field}" cannot be updated outside a draft-status guard.`
          )
        );
      }
    }
  }

  return next();
}

knowledgeBaseSchema.pre('updateOne', guardImmutableKnowledgeQueryUpdate);
knowledgeBaseSchema.pre('updateMany', guardImmutableKnowledgeQueryUpdate);
knowledgeBaseSchema.pre('findOneAndUpdate', guardImmutableKnowledgeQueryUpdate);

knowledgeBaseSchema.index({ seriesId: 1, version: 1 }, { unique: true });
knowledgeBaseSchema.index(
  { seriesId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'draft' },
  }
);
knowledgeBaseSchema.index({ status: 1, type: 1, language: 1 });
knowledgeBaseSchema.index({ 'pendingReservations.agentId': 1, 'pendingReservations.operationId': 1 });
knowledgeBaseSchema.index({ 'activeAgentRefs.agentId': 1 });
knowledgeBaseSchema.index(
  { 'pendingLedgerOutbox.operationId': 1 },
  {
    partialFilterExpression: {
      'pendingLedgerOutbox.operationId': { $type: 'string', $gt: '' },
    },
  }
);

const KnowledgeBase = mongoose.model('KnowledgeBase', knowledgeBaseSchema);
KnowledgeBase.IMMUTABLE_APPROVED_KNOWLEDGE_FIELDS = IMMUTABLE_APPROVED_KNOWLEDGE_FIELDS;

module.exports = KnowledgeBase;
