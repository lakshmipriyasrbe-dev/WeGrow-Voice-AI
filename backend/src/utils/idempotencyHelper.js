const { ModuleFiveError } = require('./aiAgentConstants');
const {
  DEFAULT_OPERATION_LEASE_MS,
  createOperationId,
  createOwnerToken,
  computeLeaseExpiry,
} = require('./operationFencing');

/**
 * Global operation idempotency across scopes and resource targets.
 * Guarantees concurrent requests with the same idempotencyKey cannot allocate multiple operations.
 */
async function acquireGlobalOperationIdempotency({
  OperationIdempotencyModel,
  idempotencyKey,
  scope,
  payloadHash,
  operationId = createOperationId(),
  ownerToken = createOwnerToken(),
  fenceToken = 1,
  targetResourceType,
  targetResourceId = null,
  leaseMs = DEFAULT_OPERATION_LEASE_MS,
  createdBy = null,
  now = new Date(),
}) {
  if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 8) {
    throw new ModuleFiveError('A valid idempotencyKey (minimum 8 characters) is required.', {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }

  const normalizedKey = idempotencyKey.trim();
  const leaseExpiresAt = computeLeaseExpiry(now, leaseMs);

  try {
    const created = await OperationIdempotencyModel.create({
      idempotencyKey: normalizedKey,
      scope,
      payloadHash,
      operationId,
      targetResourceType,
      targetResourceId: targetResourceId ? String(targetResourceId) : null,
      ownerToken,
      fenceToken,
      leaseExpiresAt,
      status: 'in_progress',
      createdBy,
    });
    return { mode: 'acquired', record: created };
  } catch (err) {
    if (err.code !== 11000) throw err;

    const existing = await OperationIdempotencyModel.findOne({
      idempotencyKey: normalizedKey,
    });
    if (!existing) {
      throw new ModuleFiveError('Idempotency key contention occurred; please retry.', {
        statusCode: 409,
        code: 'IDEMPOTENCY_CONTENTION',
      });
    }

    if (existing.payloadHash !== payloadHash || existing.scope !== scope) {
      throw new ModuleFiveError(
        'Idempotency key was already used with a different operation or payload.',
        { statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT' }
      );
    }

    if (existing.status === 'completed') {
      return { mode: 'replay', record: existing };
    }

    if (existing.status === 'failed') {
      const retried = await OperationIdempotencyModel.findOneAndUpdate(
        {
          _id: existing._id,
          status: 'failed',
          fenceToken: existing.fenceToken,
        },
        {
          $set: {
            status: 'in_progress',
            ownerToken,
            fenceToken: existing.fenceToken + 1,
            leaseExpiresAt,
            errorCode: null,
            errorMessage: null,
          },
        },
        { new: true }
      );
      if (!retried) {
        throw new ModuleFiveError('Operation retry contended with another request.', {
          statusCode: 409,
          code: 'OPERATION_IN_PROGRESS',
        });
      }
      return { mode: 'recover', record: retried };
    }

    if (new Date(existing.leaseExpiresAt).getTime() > now.getTime()) {
      throw new ModuleFiveError('An operation with this idempotency key is currently in progress.', {
        statusCode: 409,
        code: 'OPERATION_IN_PROGRESS',
        details: { operationId: existing.operationId },
      });
    }

    const recovered = await OperationIdempotencyModel.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'in_progress',
        fenceToken: existing.fenceToken,
        leaseExpiresAt: { $lte: now },
      },
      {
        $set: {
          ownerToken,
          fenceToken: existing.fenceToken + 1,
          leaseExpiresAt,
        },
      },
      { new: true }
    );

    if (!recovered) {
      throw new ModuleFiveError('Operation takeover lost race against active worker.', {
        statusCode: 409,
        code: 'OPERATION_IN_PROGRESS',
      });
    }

    return { mode: 'recover', record: recovered };
  }
}

async function completeIdempotencyRecord({
  OperationIdempotencyModel,
  idempotencyKey,
  ownerToken,
  fenceToken,
  responseStatusCode = 200,
  responseSnapshot = null,
}) {
  return OperationIdempotencyModel.findOneAndUpdate(
    {
      idempotencyKey: idempotencyKey.trim(),
      ownerToken,
      fenceToken,
      status: 'in_progress',
    },
    {
      $set: {
        status: 'completed',
        responseStatusCode,
        responseSnapshot,
      },
    },
    { new: true }
  );
}

async function failIdempotencyRecord({
  OperationIdempotencyModel,
  idempotencyKey,
  ownerToken,
  fenceToken,
  errorCode = 'OPERATION_FAILED',
  errorMessage = 'Operation failed.',
}) {
  return OperationIdempotencyModel.findOneAndUpdate(
    {
      idempotencyKey: idempotencyKey.trim(),
      ownerToken,
      fenceToken,
      status: 'in_progress',
    },
    {
      $set: {
        status: 'failed',
        errorCode,
        errorMessage,
      },
    },
    { new: true }
  );
}

/**
 * Atomically allocates a monotonic draft version on KnowledgeSeries (never reuses numbers on crash).
 */
async function allocateSeriesRevisionVersion({
  KnowledgeSeriesModel,
  seriesId,
  operationId = createOperationId('rev'),
  idempotencyKey = null,
  ownerToken = createOwnerToken(),
  expectedPayloadHash,
  leaseMs = DEFAULT_OPERATION_LEASE_MS,
  updatedBy = null,
  now = new Date(),
}) {
  const series = await KnowledgeSeriesModel.findById(seriesId).lean();
  if (!series) {
    throw new ModuleFiveError('Knowledge series not found.', {
      statusCode: 404,
      code: 'KNOWLEDGE_SERIES_NOT_FOUND',
    });
  }

  if (series.pendingLedgerOutbox) {
    throw new ModuleFiveError(
      'Cannot revise knowledge series until outstanding commit ledger checkpoint is recovered.',
      { statusCode: 409, code: 'PENDING_LEDGER_CHECKPOINT_EXISTS' }
    );
  }

  if (series.currentDraftId || series.currentDraftVersion) {
    throw new ModuleFiveError(
      'This knowledge series already has an active draft version. Update or approve it before creating another revision.',
      { statusCode: 409, code: 'DRAFT_ALREADY_EXISTS' }
    );
  }

  if (series.allocationState !== 'ready' || series.pendingAllocation || series.pendingOperation) {
    throw new ModuleFiveError(
      'Knowledge series has an in-progress or recoverable allocation.',
      { statusCode: 409, code: 'ALLOCATION_PENDING_OR_RECOVERABLE' }
    );
  }

  const allocatedVersion = series.nextVersionNumber;
  const nextFence = (series.operationFence || 0) + 1;
  const leaseExpiresAt = computeLeaseExpiry(now, leaseMs);

  const updated = await KnowledgeSeriesModel.findOneAndUpdate(
    {
      _id: seriesId,
      allocationState: 'ready',
      syncStatus: 'synced',
      currentDraftId: null,
      currentDraftVersion: null,
      pendingAllocation: null,
      pendingOperation: null,
      pendingLedgerOutbox: null,
      operationFence: series.operationFence || 0,
      nextVersionNumber: allocatedVersion,
    },
    {
      $inc: { nextVersionNumber: 1, operationFence: 1 },
      $set: {
        allocationState: 'allocating_revision',
        syncStatus: 'pending_operation',
        updatedBy,
        pendingOperation: {
          operationId,
          action: 'KNOWLEDGE_REVISED',
          fenceToken: nextFence,
          ownerToken,
          leaseExpiresAt,
          startedAt: now,
          expectedPayloadHash,
          expectedSnapshotHash: null,
          checkpoint: 'pending_operation',
          targetStatus: 'ready',
          targetVersion: allocatedVersion,
        },
        pendingAllocation: {
          operationId,
          idempotencyKey,
          action: 'allocate_revision',
          ownerToken,
          fenceToken: nextFence,
          leaseExpiresAt,
          reservedVersion: allocatedVersion,
          knowledgeBaseId: null,
          expectedPayloadHash,
          startedAt: now,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw new ModuleFiveError(
      'Concurrent revision request modified this knowledge series first.',
      { statusCode: 409, code: 'REVISION_CONFLICT' }
    );
  }

  return {
    series: updated,
    allocatedVersion,
    fenceToken: nextFence,
    operationId,
    ownerToken,
    leaseExpiresAt,
  };
}

/**
 * Recovers a crashed/expired KnowledgeSeries allocation without reusing allocated version numbers
 * and without permanently blocking subsequent revisions.
 */
async function recoverInterruptedSeriesAllocation({
  KnowledgeSeriesModel,
  KnowledgeBaseModel,
  seriesId,
  newOwnerToken = createOwnerToken(),
  now = new Date(),
}) {
  const series = await KnowledgeSeriesModel.findById(seriesId).lean();
  if (!series || !series.pendingAllocation) {
    throw new ModuleFiveError('No interrupted allocation found on knowledge series.', {
      statusCode: 409,
      code: 'NO_PENDING_ALLOCATION',
    });
  }

  if (new Date(series.pendingAllocation.leaseExpiresAt).getTime() > now.getTime()) {
    throw new ModuleFiveError('Cannot recover an allocation whose lease is still active.', {
      statusCode: 409,
      code: 'LEASE_STILL_ACTIVE',
    });
  }

  const reservedVersion = series.pendingAllocation.reservedVersion;
  const nextFence = (series.operationFence || 0) + 1;
  const existingDraft = await KnowledgeBaseModel.findOne({
    seriesId,
    version: reservedVersion,
  }).lean();

  if (existingDraft && existingDraft.status === 'draft') {
    const finalized = await KnowledgeSeriesModel.findOneAndUpdate(
      {
        _id: seriesId,
        operationFence: series.operationFence,
        'pendingAllocation.operationId': series.pendingAllocation.operationId,
        'pendingAllocation.leaseExpiresAt': { $lte: now },
      },
      {
        $set: {
          allocationState: 'ready',
          syncStatus: 'synced',
          currentDraftVersion: existingDraft.version,
          currentDraftId: existingDraft._id,
          pendingAllocation: null,
          pendingOperation: null,
          operationFence: nextFence,
        },
      },
      { new: true }
    );
    return { outcome: 'linked_existing_draft', series: finalized, draft: existingDraft, newOwnerToken };
  }

  // Draft insert never succeeded before crash: clear the stale pending slot cleanly.
  // nextVersionNumber is NOT rolled back, preventing version reuse.
  const cleared = await KnowledgeSeriesModel.findOneAndUpdate(
    {
      _id: seriesId,
      operationFence: series.operationFence,
      'pendingAllocation.operationId': series.pendingAllocation.operationId,
      'pendingAllocation.leaseExpiresAt': { $lte: now },
    },
    {
      $set: {
        allocationState: 'ready',
        syncStatus: 'synced',
        currentDraftVersion: null,
        currentDraftId: null,
        pendingAllocation: null,
        pendingOperation: null,
        operationFence: nextFence,
      },
    },
    { new: true }
  );

  if (!cleared) {
    throw new ModuleFiveError('Series allocation recovery lost race against concurrent worker.', {
      statusCode: 409,
      code: 'ALLOCATION_RECOVERY_CONFLICT',
    });
  }

  return { outcome: 'cleared_orphan_slot', series: cleared, skippedVersion: reservedVersion };
}

module.exports = {
  acquireGlobalOperationIdempotency,
  completeIdempotencyRecord,
  failIdempotencyRecord,
  allocateSeriesRevisionVersion,
  recoverInterruptedSeriesAllocation,
};
