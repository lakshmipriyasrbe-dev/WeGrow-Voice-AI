const mongoose = require('mongoose');

const MAX_RECENT_COMMITTED_AUDITS = 25;

const pendingLedgerOutboxSchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    canonicalOwnerType: {
      type: String,
      enum: ['ai_agent', 'knowledge_series', 'knowledge_base'],
      required: true,
    },
    canonicalOwnerId: {
      type: String,
      required: true,
      trim: true,
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      required: true,
      min: 1,
    },
    payloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    snapshotHash: {
      type: String,
      default: null,
      trim: true,
    },
    auditIdempotencyKey: {
      type: String,
      required: true,
      trim: true,
    },
    completedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const committedAuditSummarySchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      required: true,
      min: 1,
    },
    payloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    snapshotHash: {
      type: String,
      default: null,
      trim: true,
    },
    auditIdempotencyKey: {
      type: String,
      required: true,
      trim: true,
    },
    committedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const pendingOperationSchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      required: true,
      min: 1,
    },
    ownerToken: {
      type: String,
      required: true,
      trim: true,
    },
    leaseExpiresAt: {
      type: Date,
      required: true,
    },
    startedAt: {
      type: Date,
      required: true,
    },
    expectedPayloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    expectedSnapshotHash: {
      type: String,
      default: null,
      trim: true,
    },
    checkpoint: {
      type: String,
      default: null,
      trim: true,
    },
    targetStatus: {
      type: String,
      default: null,
      trim: true,
    },
    targetVersion: {
      type: Number,
      default: null,
    },
    targetKnowledgeVersionIds: {
      type: [String],
      default: undefined,
    },
    previousKnowledgeVersionIds: {
      type: [String],
      default: undefined,
    },
    previousSnapshotState: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    rollbackReason: {
      type: String,
      default: null,
      trim: true,
    },
    intentMeta: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
  },
  { _id: false }
);

function createCanonicalFencingFields({ syncStatuses, defaultSyncStatus = 'synced' }) {
  return {
    operationFence: {
      type: Number,
      default: 0,
      min: 0,
    },
    syncStatus: {
      type: String,
      enum: syncStatuses,
      default: defaultSyncStatus,
      required: true,
    },
    pendingOperation: {
      type: pendingOperationSchema,
      default: null,
    },
    lastCompletedOperation: {
      type: committedAuditSummarySchema,
      default: null,
    },
    // Durable transactional-outbox checkpoint: blocks new operations until ledger persistence + verification complete.
    pendingLedgerOutbox: {
      type: pendingLedgerOutboxSchema,
      default: null,
    },
    // Bounded ring of compact audit authority summaries to stay well within MongoDB document limits.
    recentCommittedAudits: {
      type: [committedAuditSummarySchema],
      default: [],
      validate: {
        validator(arr) {
          return !Array.isArray(arr) || arr.length <= MAX_RECENT_COMMITTED_AUDITS;
        },
        message: `recentCommittedAudits must not exceed ${MAX_RECENT_COMMITTED_AUDITS} entries.`,
      },
    },
  };
}

module.exports = {
  MAX_RECENT_COMMITTED_AUDITS,
  pendingLedgerOutboxSchema,
  committedAuditSummarySchema,
  pendingOperationSchema,
  createCanonicalFencingFields,
};
