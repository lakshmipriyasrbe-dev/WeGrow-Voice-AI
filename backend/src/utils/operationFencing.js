const crypto = require('crypto');
const { MAX_RECENT_COMMITTED_AUDITS } = require('../models/schemas/canonicalAuditSchema');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { ModuleFiveError } = require('./aiAgentConstants');
const { flushPendingLedgerOutbox } = require('./canonicalAudit');

const MODEL_TO_CANONICAL_OWNER_TYPE = Object.freeze({
  AiAgent: 'ai_agent',
  KnowledgeSeries: 'knowledge_series',
  KnowledgeBase: 'knowledge_base',
});

const DEFAULT_OPERATION_LEASE_MS = 30 * 1000;

function stableSortValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if (typeof value.toHexString === 'function') {
      return value.toHexString();
    }
    const plain =
      typeof value.toObject === 'function' ? value.toObject({ depopulate: true }) : value;
    if (Array.isArray(plain)) {
      return plain.map((item) => stableSortValue(item, seen));
    }
    if (plain && typeof plain === 'object') {
      if (seen.has(plain)) {
        return '[Circular]';
      }
      seen.add(plain);
      const sorted = {};
      for (const key of Object.keys(plain).sort()) {
        if (plain[key] !== undefined) {
          sorted[key] = stableSortValue(plain[key], seen);
        }
      }
      seen.delete(plain);
      return sorted;
    }
    return plain;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(stableSortValue(value));
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function computePayloadHash(payload) {
  return sha256Hex(stableStringify(payload || {}));
}

function computeAgentSnapshotHash({
  agentId,
  version,
  status,
  name,
  identity,
  roleTitle,
  personalityStyle,
  welcomeGreeting,
  primaryLanguage,
  supportedLanguages,
  languageSwitchingMode,
  instructions,
  escalationRules,
  complianceGuardrails,
  linkedKnowledgeVersions,
}) {
  return sha256Hex(
    stableStringify({
      agentId: String(agentId),
      version: Number(version),
      status,
      name,
      identity,
      roleTitle,
      personalityStyle,
      welcomeGreeting,
      primaryLanguage,
      supportedLanguages: [...(supportedLanguages || [])].sort(),
      languageSwitchingMode,
      instructions,
      escalationRules,
      complianceGuardrails,
      linkedKnowledgeVersions: [...(linkedKnowledgeVersions || [])]
        .map((ref) => ({
          knowledgeBaseId: String(ref.knowledgeBaseId),
          seriesId: String(ref.seriesId),
          version: Number(ref.version),
          type: ref.type,
          title: ref.title,
          language: ref.language,
        }))
        .sort((a, b) => a.knowledgeBaseId.localeCompare(b.knowledgeBaseId)),
    })
  );
}

function createOperationId(prefix = 'op') {
  return `${prefix}_${crypto.randomUUID()}`;
}

function createOwnerToken() {
  return `own_${crypto.randomBytes(16).toString('hex')}`;
}

function computeLeaseExpiry(now = new Date(), leaseMs = DEFAULT_OPERATION_LEASE_MS) {
  return new Date(now.getTime() + leaseMs);
}

/**
 * Atomically acquires fenced operation ownership on a canonical entity (AiAgent, KnowledgeSeries, or KnowledgeBase).
 * Rejects concurrent starts when an operation is already pending or entity is not synced.
 */
async function acquireEntityOperationOwnership({
  Model,
  entityId,
  expectedStatuses = null,
  action,
  operationId = createOperationId(),
  ownerToken = createOwnerToken(),
  leaseMs = DEFAULT_OPERATION_LEASE_MS,
  expectedPayloadHash,
  expectedSnapshotHash = null,
  initialCheckpoint = 'pending_operation',
  targetStatus = null,
  targetVersion = null,
  targetKnowledgeVersionIds = undefined,
  previousKnowledgeVersionIds = undefined,
  previousSnapshotState = null,
  intentMeta = null,
  now = new Date(),
}) {
  const leaseExpiresAt = computeLeaseExpiry(now, leaseMs);
  const current = await Model.findById(entityId)
    .select('operationFence status syncStatus pendingOperation pendingLedgerOutbox')
    .lean();
  if (!current) {
    throw new ModuleFiveError('Target entity not found.', {
      statusCode: 404,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  if (current.pendingLedgerOutbox) {
    throw new ModuleFiveError(
      'Cannot start a new operation until the outstanding commit ledger checkpoint is recovered and verified.',
      { statusCode: 409, code: 'PENDING_LEDGER_CHECKPOINT_EXISTS' }
    );
  }

  if (Array.isArray(expectedStatuses) && !expectedStatuses.includes(current.status)) {
    throw new ModuleFiveError(
      `Invalid entity status "${current.status}" for action "${action}".`,
      { statusCode: 409, code: 'INVALID_ENTITY_STATUS' }
    );
  }

  if (current.syncStatus !== 'synced' || current.pendingOperation) {
    throw new ModuleFiveError(
      'Another operation is already in progress or requires recovery on this resource.',
      { statusCode: 409, code: 'OPERATION_IN_PROGRESS' }
    );
  }

  const expectedFence = current.operationFence || 0;
  const nextFence = expectedFence + 1;

  const filter = {
    _id: entityId,
    operationFence: expectedFence,
    syncStatus: 'synced',
    pendingOperation: null,
    pendingLedgerOutbox: null,
  };
  if (Array.isArray(expectedStatuses)) {
    filter.status = { $in: expectedStatuses };
  }

  const pendingOperation = {
    operationId,
    action,
    fenceToken: nextFence,
    ownerToken,
    leaseExpiresAt,
    startedAt: now,
    expectedPayloadHash,
    expectedSnapshotHash,
    checkpoint: initialCheckpoint,
    targetStatus,
    targetVersion,
    targetKnowledgeVersionIds,
    previousKnowledgeVersionIds,
    previousSnapshotState,
    rollbackReason: null,
    intentMeta,
  };

  const updated = await Model.findOneAndUpdate(
    filter,
    {
      $set: {
        operationFence: nextFence,
        syncStatus: initialCheckpoint,
        pendingOperation,
        ...(Object.prototype.hasOwnProperty.call(current, 'isOperational')
          ? { isOperational: false }
          : {}),
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ModuleFiveError(
      'Concurrent operation acquired ownership first; retry or recover pending operation.',
      { statusCode: 409, code: 'OPERATION_CONFLICT' }
    );
  }

  return updated;
}

/**
 * Heartbeat renewal for long-running fenced operations. Fails if lease already expired or ownership moved.
 */
async function renewEntityOperationLease({
  Model,
  entityId,
  operationId,
  fenceToken,
  ownerToken,
  leaseMs = DEFAULT_OPERATION_LEASE_MS,
  now = new Date(),
}) {
  const newLeaseExpiresAt = computeLeaseExpiry(now, leaseMs);
  const updated = await Model.findOneAndUpdate(
    {
      _id: entityId,
      operationFence: fenceToken,
      syncStatus: { $ne: 'synced' },
      'pendingOperation.operationId': operationId,
      'pendingOperation.ownerToken': ownerToken,
      'pendingOperation.leaseExpiresAt': { $gt: now },
    },
    {
      $set: {
        'pendingOperation.leaseExpiresAt': newLeaseExpiresAt,
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ModuleFiveError(
      'Cannot renew lease: operation lease has expired or ownership was transferred.',
      { statusCode: 409, code: 'OPERATION_FENCED_OUT' }
    );
  }

  return updated;
}

/**
 * Advances an in-progress fenced checkpoint while validating fence, operationId, ownerToken, and unexpired lease.
 */
async function advanceEntityCheckpoint({
  Model,
  entityId,
  fenceToken,
  operationId,
  ownerToken,
  fromCheckpoint,
  toCheckpoint,
  setFields = {},
  now = new Date(),
}) {
  const updated = await Model.findOneAndUpdate(
    {
      _id: entityId,
      operationFence: fenceToken,
      syncStatus: fromCheckpoint,
      'pendingOperation.operationId': operationId,
      'pendingOperation.ownerToken': ownerToken,
      'pendingOperation.leaseExpiresAt': { $gt: now },
    },
    {
      $set: {
        syncStatus: toCheckpoint,
        'pendingOperation.checkpoint': toCheckpoint,
        ...setFields,
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ModuleFiveError(
      'Fenced checkpoint rejected: stale fence, invalid checkpoint state, or expired lease.',
      { statusCode: 409, code: 'OPERATION_FENCED_OUT' }
    );
  }

  return updated;
}

/**
 * Atomically transfers ownership to a Recovery worker ONLY when an existing pending lease has strictly expired.
 * Valid unexpired leases can never be preempted.
 */
async function takeoverExpiredOperation({
  Model,
  entityId,
  operationId = null,
  newOwnerToken = createOwnerToken(),
  leaseMs = DEFAULT_OPERATION_LEASE_MS,
  recoveryCheckpoint = null,
  rollbackReason = null,
  now = new Date(),
}) {
  const current = await Model.findById(entityId).lean();
  if (!current) {
    throw new ModuleFiveError('Target entity not found for recovery.', {
      statusCode: 404,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  if (!current.pendingOperation || current.syncStatus === 'synced') {
    throw new ModuleFiveError('No pending operation requires recovery on this resource.', {
      statusCode: 409,
      code: 'NO_PENDING_OPERATION',
    });
  }

  if (operationId && current.pendingOperation.operationId !== operationId) {
    throw new ModuleFiveError('Target operationId does not match the current pending operation.', {
      statusCode: 409,
      code: 'OPERATION_ID_MISMATCH',
    });
  }

  if (new Date(current.pendingOperation.leaseExpiresAt).getTime() > now.getTime()) {
    throw new ModuleFiveError('Cannot preempt an active operation whose lease has not expired.', {
      statusCode: 409,
      code: 'LEASE_STILL_ACTIVE',
    });
  }

  const expectedFence = current.operationFence;
  const recoveryFence = expectedFence + 1;
  const newLeaseExpiresAt = computeLeaseExpiry(now, leaseMs);
  const nextCheckpoint = recoveryCheckpoint || current.syncStatus;

  const filter = {
    _id: entityId,
    operationFence: expectedFence,
    syncStatus: { $ne: 'synced' },
    'pendingOperation.operationId': current.pendingOperation.operationId,
    'pendingOperation.leaseExpiresAt': { $lte: now },
  };

  const setUpdate = {
    operationFence: recoveryFence,
    syncStatus: nextCheckpoint,
    'pendingOperation.fenceToken': recoveryFence,
    'pendingOperation.ownerToken': newOwnerToken,
    'pendingOperation.leaseExpiresAt': newLeaseExpiresAt,
    'pendingOperation.checkpoint': nextCheckpoint,
  };
  if (rollbackReason !== null) {
    setUpdate['pendingOperation.rollbackReason'] = rollbackReason;
  }

  const recovered = await Model.findOneAndUpdate(filter, { $set: setUpdate }, { new: true });
  if (!recovered) {
    throw new ModuleFiveError(
      'Recovery takeover lost race against concurrent worker or lease renewal.',
      { statusCode: 409, code: 'RECOVERY_TAKEOVER_CONFLICT' }
    );
  }

  return recovered;
}

/**
 * Final atomic completion transition on the canonical owning entity.
 * Validates operationFence, operationId, ownerToken, unexpired lease (leaseExpiresAt > now),
 * expected checkpoint syncStatus, and expectedPayloadHash/expectedSnapshotHash in a single write.
 */
async function finalizeCanonicalCompletion({
  Model,
  entityId,
  fenceToken,
  operationId,
  ownerToken,
  expectedCheckpoint,
  expectedPayloadHash,
  expectedSnapshotHash = undefined,
  action,
  setFields = {},
  canonicalOwnerType = null,
  skipCommitLedger = false,
  OperationCommitLedgerModel = OperationCommitLedger,
  now = new Date(),
}) {
  const resolvedOwnerType =
    canonicalOwnerType || MODEL_TO_CANONICAL_OWNER_TYPE[Model && Model.modelName] || null;

  const filter = {
    _id: entityId,
    operationFence: fenceToken,
    syncStatus: expectedCheckpoint,
    'pendingOperation.operationId': operationId,
    'pendingOperation.ownerToken': ownerToken,
    'pendingOperation.leaseExpiresAt': { $gt: now },
    'pendingOperation.expectedPayloadHash': expectedPayloadHash,
    pendingLedgerOutbox: null,
  };

  if (expectedSnapshotHash !== undefined && expectedSnapshotHash !== null) {
    filter['pendingOperation.expectedSnapshotHash'] = expectedSnapshotHash;
  }

  const auditIdempotencyKey = `${operationId}:${action}:${fenceToken}`;
  const auditSummary = {
    operationId,
    action,
    fenceToken,
    payloadHash: expectedPayloadHash,
    snapshotHash: expectedSnapshotHash ?? null,
    auditIdempotencyKey,
    committedAt: now,
  };

  const pendingLedgerOutbox = resolvedOwnerType
    ? {
        operationId,
        canonicalOwnerType: resolvedOwnerType,
        canonicalOwnerId: String(entityId),
        action,
        fenceToken,
        payloadHash: expectedPayloadHash,
        snapshotHash: expectedSnapshotHash ?? null,
        auditIdempotencyKey,
        completedAt: now,
      }
    : null;

  const updated = await Model.findOneAndUpdate(
    filter,
    {
      $set: {
        syncStatus: 'synced',
        pendingOperation: null,
        lastCompletedOperation: auditSummary,
        ...(pendingLedgerOutbox ? { pendingLedgerOutbox } : {}),
        ...setFields,
      },
      $push: {
        recentCommittedAudits: {
          $each: [auditSummary],
          $slice: -MAX_RECENT_COMMITTED_AUDITS,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ModuleFiveError(
      'Final atomic completion rejected: expired lease, stale fence/owner, invalid checkpoint, pending outbox, or hash mismatch.',
      { statusCode: 409, code: 'FINAL_COMPLETION_REJECTED' }
    );
  }

  if (!skipCommitLedger && resolvedOwnerType && OperationCommitLedgerModel) {
    const flushed = await flushPendingLedgerOutbox({
      canonicalOwnerModel: Model,
      canonicalOwnerType: resolvedOwnerType,
      canonicalOwnerId: entityId,
      recordedByRecovery: false,
      OperationCommitLedgerModel,
    });
    if (flushed && flushed.canonicalOwner) {
      return flushed.canonicalOwner;
    }
  }

  return updated;
}

module.exports = {
  DEFAULT_OPERATION_LEASE_MS,
  stableStringify,
  sha256Hex,
  computePayloadHash,
  computeAgentSnapshotHash,
  createOperationId,
  createOwnerToken,
  computeLeaseExpiry,
  acquireEntityOperationOwnership,
  renewEntityOperationLease,
  advanceEntityCheckpoint,
  takeoverExpiredOperation,
  finalizeCanonicalCompletion,
};
