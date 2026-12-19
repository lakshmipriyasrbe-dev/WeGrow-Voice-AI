const mongoose = require('mongoose');

const IDEMPOTENCY_STATUSES = Object.freeze(['in_progress', 'completed', 'failed']);
const DEFAULT_IDEMPOTENCY_TTL_DAYS = 7;

const operationIdempotencySchema = new mongoose.Schema(
  {
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
      minlength: 8,
      maxlength: 128,
    },
    scope: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    payloadHash: {
      type: String,
      required: true,
      trim: true,
    },
    operationId: {
      type: String,
      required: true,
      trim: true,
    },
    targetResourceType: {
      type: String,
      required: true,
      trim: true,
    },
    targetResourceId: {
      type: String,
      default: null,
      trim: true,
    },
    ownerToken: {
      type: String,
      required: true,
      trim: true,
    },
    fenceToken: {
      type: Number,
      default: 1,
      min: 1,
    },
    leaseExpiresAt: {
      type: Date,
      required: true,
    },
    status: {
      type: String,
      enum: IDEMPOTENCY_STATUSES,
      default: 'in_progress',
      required: true,
    },
    responseStatusCode: {
      type: Number,
      default: null,
    },
    responseSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    errorCode: {
      type: String,
      default: null,
      trim: true,
    },
    errorMessage: {
      type: String,
      default: null,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + DEFAULT_IDEMPOTENCY_TTL_DAYS * 24 * 60 * 60 * 1000),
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

// Global uniqueness across all requests and target resources so duplicate keys cannot allocate multiple operations.
operationIdempotencySchema.index({ idempotencyKey: 1 }, { unique: true });
operationIdempotencySchema.index({ operationId: 1 }, { unique: true });
operationIdempotencySchema.index({ status: 1, leaseExpiresAt: 1 });
operationIdempotencySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const OperationIdempotency = mongoose.model('OperationIdempotency', operationIdempotencySchema);
OperationIdempotency.IDEMPOTENCY_STATUSES = IDEMPOTENCY_STATUSES;
OperationIdempotency.DEFAULT_IDEMPOTENCY_TTL_DAYS = DEFAULT_IDEMPOTENCY_TTL_DAYS;

module.exports = OperationIdempotency;
