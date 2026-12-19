const mongoose = require('mongoose');

const CANONICAL_AUDIT_OWNER_TYPES = Object.freeze([
  'ai_agent',
  'knowledge_series',
  'knowledge_base',
]);

const AUDIT_STATES = Object.freeze(['legacy', 'pending', 'authoritative', 'superseded']);

const auditLogSchema = new mongoose.Schema(
  {
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    actorEmail: {
      type: String,
      default: null,
      trim: true,
      lowercase: true,
    },
    actorRole: {
      type: String,
      default: null,
    },
    action: {
      type: String,
      required: true,
      trim: true,
    },
    resourceType: {
      type: String,
      required: true,
      trim: true,
    },
    resourceId: {
      type: String,
      default: null,
    },
    status: {
      type: String,
      enum: ['success', 'failure'],
      required: true,
    },
    ipAddress: {
      type: String,
      default: null,
    },
    userAgent: {
      type: String,
      default: null,
    },
    details: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    // Module 5 generation-scoped fencing & canonical authority fields (backward compatible with legacy Modules 1-4)
    isFenced: {
      type: Boolean,
      default: false,
    },
    canonicalOwnerType: {
      type: String,
      enum: [...CANONICAL_AUDIT_OWNER_TYPES, null],
      default: null,
    },
    canonicalOwnerId: {
      type: String,
      default: null,
      trim: true,
    },
    operationId: {
      type: String,
      default: null,
      trim: true,
    },
    fenceToken: {
      type: Number,
      default: null,
      min: 0,
    },
    payloadHash: {
      type: String,
      default: null,
      trim: true,
    },
    auditState: {
      type: String,
      enum: AUDIT_STATES,
      default: 'legacy',
    },
    auditIdempotencyKey: {
      type: String,
      default: null,
      trim: true,
    },
    supersededByFence: {
      type: Number,
      default: null,
      min: 0,
    },
    supersededAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

auditLogSchema.pre('validate', function enforceFencedAuditDefaults(next) {
  if (this.isFenced) {
    if (!this.operationId || !Number.isInteger(this.fenceToken) || this.fenceToken < 1) {
      return next(new Error('Fenced audit logs require operationId and fenceToken >= 1.'));
    }
    if (!this.canonicalOwnerType || !this.canonicalOwnerId) {
      return next(new Error('Fenced audit logs require canonicalOwnerType and canonicalOwnerId.'));
    }
    if (!this.payloadHash) {
      return next(new Error('Fenced audit logs require payloadHash.'));
    }
    if (!this.auditIdempotencyKey) {
      this.auditIdempotencyKey = `${this.operationId}:${this.action}:${this.fenceToken}`;
    }
    if (this.auditState === 'legacy') {
      this.auditState = 'pending';
    }
  }
  return next();
});

// Preserve core audit record immutability: only auditState/supersession lifecycle transitions are permitted on updates.
const IMMUTABLE_AUDIT_UPDATE_FIELDS = new Set([
  'actorId',
  'actorEmail',
  'actorRole',
  'action',
  'resourceType',
  'resourceId',
  'status',
  'ipAddress',
  'userAgent',
  'details',
  'isFenced',
  'canonicalOwnerType',
  'canonicalOwnerId',
  'operationId',
  'fenceToken',
  'payloadHash',
  'auditIdempotencyKey',
  'createdAt',
]);

function guardImmutableAuditMutation(next) {
  const update = this.getUpdate() || {};
  const setFields = { ...(update.$set || {}), ...update };
  for (const key of Object.keys(setFields)) {
    if (key.startsWith('$')) continue;
    const rootField = key.split('.')[0];
    if (IMMUTABLE_AUDIT_UPDATE_FIELDS.has(rootField)) {
      return next(new Error(`AuditLog field "${rootField}" is immutable after creation.`));
    }
  }
  return next();
}

auditLogSchema.pre('updateOne', guardImmutableAuditMutation);
auditLogSchema.pre('updateMany', guardImmutableAuditMutation);
auditLogSchema.pre('findOneAndUpdate', guardImmutableAuditMutation);

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ actorId: 1, createdAt: -1 });
auditLogSchema.index({ status: 1, createdAt: -1 });
auditLogSchema.index(
  { auditIdempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      auditIdempotencyKey: { $type: 'string', $gt: '' },
    },
  }
);
auditLogSchema.index({
  isFenced: 1,
  canonicalOwnerType: 1,
  canonicalOwnerId: 1,
  operationId: 1,
  fenceToken: 1,
});
auditLogSchema.index({ operationId: 1, action: 1, fenceToken: 1 });

const AuditLog = mongoose.model('AuditLog', auditLogSchema);
AuditLog.CANONICAL_AUDIT_OWNER_TYPES = CANONICAL_AUDIT_OWNER_TYPES;
AuditLog.AUDIT_STATES = AUDIT_STATES;

module.exports = AuditLog;
