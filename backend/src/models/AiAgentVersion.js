const mongoose = require('mongoose');

const SNAPSHOT_COMMIT_STATES = Object.freeze(['staged', 'committed', 'superseded']);

const historicalAuditRefSchema = new mongoose.Schema(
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
    recordedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

const aiAgentVersionSchema = new mongoose.Schema(
  {
    agentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAgent',
      required: true,
    },
    version: {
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
    commitState: {
      type: String,
      enum: SNAPSHOT_COMMIT_STATES,
      default: 'staged',
      required: true,
    },
    snapshotHash: {
      type: String,
      required: true,
      trim: true,
    },
    configSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    // Secondary traceability copy only; canonical audit authority resides strictly on AiAgent.
    historicalAuditRef: {
      type: historicalAuditRefSchema,
      default: null,
    },
    secondaryReferenceDrift: {
      type: Boolean,
      default: false,
    },
    committedAt: {
      type: Date,
      default: null,
    },
    supersededAt: {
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
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Only one committed snapshot per (agentId, version); stale staged docs never block Recovery.
aiAgentVersionSchema.index(
  { agentId: 1, version: 1 },
  {
    unique: true,
    partialFilterExpression: { commitState: 'committed' },
  }
);
// Deterministic staging key per operation generation.
aiAgentVersionSchema.index(
  { agentId: 1, version: 1, operationId: 1, fenceToken: 1 },
  { unique: true }
);
aiAgentVersionSchema.index({ agentId: 1, commitState: 1, version: -1 });
aiAgentVersionSchema.index({ operationId: 1, fenceToken: 1 });

const AiAgentVersion = mongoose.model('AiAgentVersion', aiAgentVersionSchema);
AiAgentVersion.SNAPSHOT_COMMIT_STATES = SNAPSHOT_COMMIT_STATES;

module.exports = AiAgentVersion;
