const mongoose = require('mongoose');
const {
  createCanonicalFencingFields,
} = require('./schemas/canonicalAuditSchema');
const {
  AGENT_LANGUAGES,
  KNOWLEDGE_TYPES,
  KNOWLEDGE_SERIES_SYNC_STATUSES,
  KNOWLEDGE_ALLOCATION_STATES,
} = require('../utils/aiAgentConstants');

const pendingAllocationSchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    idempotencyKey: {
      type: String,
      default: null,
      trim: true,
    },
    action: {
      type: String,
      enum: ['create_initial', 'allocate_revision'],
      required: true,
    },
    ownerToken: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      required: true,
      min: 1,
    },
    leaseExpiresAt: {
      type: Date,
      required: true,
    },
    reservedVersion: {
      type: Number,
      required: true,
      min: 1,
    },
    knowledgeBaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeBase',
      default: null,
    },
    expectedPayloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    startedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const knowledgeSeriesSchema = new mongoose.Schema(
  {
    slug: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      minlength: 2,
      maxlength: 160,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 160,
    },
    type: {
      type: String,
      enum: KNOWLEDGE_TYPES,
      required: true,
    },
    language: {
      type: String,
      enum: AGENT_LANGUAGES,
      required: true,
    },
    // Monotonically allocated version counter; numbers are never reused even after interrupted allocations.
    nextVersionNumber: {
      type: Number,
      required: true,
      min: 1,
      default: 1,
    },
    currentDraftVersion: {
      type: Number,
      default: null,
    },
    currentDraftId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeBase',
      default: null,
    },
    latestApprovedVersion: {
      type: Number,
      default: null,
    },
    latestApprovedId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'KnowledgeBase',
      default: null,
    },
    creationIdempotencyKey: {
      type: String,
      default: null,
      trim: true,
    },
    creationPayloadHash: {
      type: String,
      default: null,
      trim: true,
    },
    allocationState: {
      type: String,
      enum: KNOWLEDGE_ALLOCATION_STATES,
      default: 'ready',
      required: true,
    },
    pendingAllocation: {
      type: pendingAllocationSchema,
      default: null,
    },
    ...createCanonicalFencingFields({
      syncStatuses: KNOWLEDGE_SERIES_SYNC_STATUSES,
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

knowledgeSeriesSchema.index({ slug: 1 }, { unique: true });
knowledgeSeriesSchema.index(
  { creationIdempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      creationIdempotencyKey: { $type: 'string', $gt: '' },
    },
  }
);
knowledgeSeriesSchema.index({ type: 1, language: 1, allocationState: 1 });
knowledgeSeriesSchema.index({ 'pendingAllocation.leaseExpiresAt': 1 });
knowledgeSeriesSchema.index(
  { 'pendingLedgerOutbox.operationId': 1 },
  {
    partialFilterExpression: {
      'pendingLedgerOutbox.operationId': { $type: 'string', $gt: '' },
    },
  }
);

const KnowledgeSeries = mongoose.model('KnowledgeSeries', knowledgeSeriesSchema);

module.exports = KnowledgeSeries;
