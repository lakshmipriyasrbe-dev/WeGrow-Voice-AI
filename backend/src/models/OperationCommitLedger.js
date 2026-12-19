const mongoose = require('mongoose');
const AuditLog = require('./AuditLog');

const operationCommitLedgerSchema = new mongoose.Schema(
  {
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    canonicalOwnerType: {
      type: String,
      enum: AuditLog.CANONICAL_AUDIT_OWNER_TYPES,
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
    recordedByRecovery: {
      type: Boolean,
      default: false,
    },
  },
  {
    // Permanent retention — intentionally NO TTL index on this ledger.
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Prevent duplicate completion records across retries or stale generations for the same operation.
operationCommitLedgerSchema.index({ operationId: 1 }, { unique: true });
operationCommitLedgerSchema.index({ auditIdempotencyKey: 1 }, { unique: true });
operationCommitLedgerSchema.index({
  canonicalOwnerType: 1,
  canonicalOwnerId: 1,
  completedAt: -1,
});
operationCommitLedgerSchema.index({
  canonicalOwnerType: 1,
  canonicalOwnerId: 1,
  operationId: 1,
  fenceToken: 1,
});

function preventLedgerMutation(next) {
  return next(new Error('OperationCommitLedger records are immutable once committed.'));
}

operationCommitLedgerSchema.pre('updateOne', preventLedgerMutation);
operationCommitLedgerSchema.pre('updateMany', preventLedgerMutation);
operationCommitLedgerSchema.pre('findOneAndUpdate', preventLedgerMutation);

const OperationCommitLedger = mongoose.model(
  'OperationCommitLedger',
  operationCommitLedgerSchema,
  'operation_commit_ledger'
);

module.exports = OperationCommitLedger;
