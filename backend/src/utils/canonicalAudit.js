const AuditLog = require('../models/AuditLog');
const OperationCommitLedger = require('../models/OperationCommitLedger');
const { ModuleFiveError } = require('./aiAgentConstants');

function getClientIp(req) {
  if (!req) return null;
  const forwarded = req.headers && req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || (req.socket && req.socket.remoteAddress) || null;
}

/**
 * Stages an immutable generation-scoped AuditLog record for a fenced Module 5 operation.
 * Idempotent per (operationId, action, fenceToken). Never creates cross-generation unique blocks.
 */
async function stageFencedAuditLog({
  req = null,
  actor = null,
  actorEmail = null,
  actorRole = null,
  action,
  resourceType,
  resourceId,
  status = 'success',
  details = {},
  canonicalOwnerType,
  canonicalOwnerId,
  operationId,
  fenceToken,
  payloadHash,
}) {
  const auditIdempotencyKey = `${operationId}:${action}:${fenceToken}`;

  try {
    const created = await AuditLog.create({
      actorId: actor ? actor._id || actor.id || null : null,
      actorEmail: actorEmail || (actor && actor.email) || null,
      actorRole: actorRole || (actor && actor.role) || null,
      action,
      resourceType,
      resourceId: resourceId ? String(resourceId) : null,
      status,
      ipAddress: getClientIp(req),
      userAgent: req && typeof req.get === 'function' ? req.get('user-agent') || null : null,
      details,
      isFenced: true,
      canonicalOwnerType,
      canonicalOwnerId: String(canonicalOwnerId),
      operationId,
      fenceToken,
      payloadHash,
      auditState: 'pending',
      auditIdempotencyKey,
    });
    return created;
  } catch (err) {
    if (err.code !== 11000) throw err;

    const existing = await AuditLog.findOne({ auditIdempotencyKey });
    if (!existing) throw err;
    if (existing.payloadHash !== payloadHash) {
      throw new ModuleFiveError(
        'Existing generation-scoped audit record has a conflicting payload hash.',
        { statusCode: 409, code: 'AUDIT_PAYLOAD_CONFLICT' }
      );
    }
    return existing;
  }
}

function findMatchingCanonicalCommit(canonicalOwner, { operationId, action, fenceToken, payloadHash }) {
  if (!canonicalOwner) return null;
  const matchesEntry = (entry) =>
    Boolean(
      entry &&
        entry.operationId === operationId &&
        entry.action === action &&
        entry.fenceToken === fenceToken &&
        entry.payloadHash === payloadHash
    );

  if (matchesEntry(canonicalOwner.pendingLedgerOutbox)) {
    return canonicalOwner.pendingLedgerOutbox;
  }
  if (matchesEntry(canonicalOwner.lastCompletedOperation)) {
    return canonicalOwner.lastCompletedOperation;
  }
  if (Array.isArray(canonicalOwner.recentCommittedAudits)) {
    return canonicalOwner.recentCommittedAudits.find(matchesEntry) || null;
  }
  return null;
}

function canonicalOwnerHasCommittedAudit(canonicalOwner, criteria) {
  return Boolean(findMatchingCanonicalCommit(canonicalOwner, criteria));
}

function ledgerEntryMatchesCriteria(
  entry,
  { canonicalOwnerType, canonicalOwnerId, operationId, action, fenceToken, payloadHash }
) {
  return Boolean(
    entry &&
      entry.operationId === operationId &&
      entry.canonicalOwnerType === canonicalOwnerType &&
      entry.canonicalOwnerId === String(canonicalOwnerId) &&
      entry.action === action &&
      entry.fenceToken === fenceToken &&
      entry.payloadHash === payloadHash
  );
}

/**
 * Records a permanent OperationCommitLedger entry ONLY after confirming the exact commit exists
 * on the canonical owning entity. Safe against retries and blocks stale generations.
 */
async function recordOperationCommitLedger({
  canonicalOwnerModel,
  canonicalOwnerType,
  canonicalOwnerId,
  operationId,
  action,
  fenceToken,
  payloadHash,
  snapshotHash = null,
  completedAt = null,
  recordedByRecovery = false,
  OperationCommitLedgerModel = OperationCommitLedger,
}) {
  const ownerIdStr = String(canonicalOwnerId);
  const canonicalOwner = await canonicalOwnerModel
    .findById(ownerIdStr)
    .select(
      'operationFence syncStatus pendingOperation pendingLedgerOutbox lastCompletedOperation recentCommittedAudits'
    )
    .lean();

  const matched = findMatchingCanonicalCommit(canonicalOwner, {
    operationId,
    action,
    fenceToken,
    payloadHash,
  });

  if (!matched) {
    throw new ModuleFiveError(
      'Cannot record durable commit ledger entry: operation is not committed on its canonical owner.',
      { statusCode: 409, code: 'COMMIT_NOT_CANONICALLY_AUTHORIZED' }
    );
  }

  const auditIdempotencyKey = `${operationId}:${action}:${fenceToken}`;

  try {
    const entry = await OperationCommitLedgerModel.create({
      operationId,
      canonicalOwnerType,
      canonicalOwnerId: ownerIdStr,
      action,
      fenceToken,
      payloadHash,
      snapshotHash: matched.snapshotHash ?? snapshotHash ?? null,
      auditIdempotencyKey,
      completedAt: matched.committedAt || completedAt || new Date(),
      recordedByRecovery,
    });
    return { created: true, entry };
  } catch (err) {
    if (err.code !== 11000) throw err;

    const existing = await OperationCommitLedgerModel.findOne({ operationId });
    if (!existing) throw err;

    if (
      ledgerEntryMatchesCriteria(existing, {
        canonicalOwnerType,
        canonicalOwnerId: ownerIdStr,
        operationId,
        action,
        fenceToken,
        payloadHash,
      })
    ) {
      return { created: false, entry: existing };
    }

    throw new ModuleFiveError(
      'Operation already has a conflicting durable commit ledger record.',
      { statusCode: 409, code: 'COMMIT_LEDGER_CONFLICT' }
    );
  }
}

/**
 * Persists an outstanding pendingLedgerOutbox checkpoint to OperationCommitLedger,
 * verifies all 7 exact identity/hash fields from the persisted ledger record,
 * and clears pendingLedgerOutbox ONLY after verification passes.
 */
async function flushPendingLedgerOutbox({
  canonicalOwnerModel,
  canonicalOwnerType,
  canonicalOwnerId,
  recordedByRecovery = false,
  OperationCommitLedgerModel = OperationCommitLedger,
}) {
  const ownerIdStr = String(canonicalOwnerId);
  const canonicalOwner = await canonicalOwnerModel
    .findById(ownerIdStr)
    .select('pendingLedgerOutbox lastCompletedOperation recentCommittedAudits')
    .lean();

  if (!canonicalOwner) {
    throw new ModuleFiveError('Canonical owner not found while flushing pending ledger checkpoint.', {
      statusCode: 404,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const outbox = canonicalOwner.pendingLedgerOutbox;
  if (!outbox) {
    return { status: 'already_clear', reconciledCount: 0, entry: null, canonicalOwner };
  }

  if (outbox.canonicalOwnerType !== canonicalOwnerType || outbox.canonicalOwnerId !== ownerIdStr) {
    throw new ModuleFiveError('Pending ledger checkpoint owner metadata does not match entity.', {
      statusCode: 409,
      code: 'LEDGER_VERIFICATION_FAILED',
    });
  }

  const persistResult = await recordOperationCommitLedger({
    canonicalOwnerModel,
    canonicalOwnerType,
    canonicalOwnerId: ownerIdStr,
    operationId: outbox.operationId,
    action: outbox.action,
    fenceToken: outbox.fenceToken,
    payloadHash: outbox.payloadHash,
    snapshotHash: outbox.snapshotHash ?? null,
    completedAt: outbox.completedAt,
    recordedByRecovery,
    OperationCommitLedgerModel,
  });

  // Strict verification read before clearing the durable checkpoint
  const verified = await OperationCommitLedgerModel.findOne({
    operationId: outbox.operationId,
  }).lean();

  const verificationPassed = Boolean(
    verified &&
      verified.operationId === outbox.operationId &&
      verified.canonicalOwnerType === outbox.canonicalOwnerType &&
      verified.canonicalOwnerId === outbox.canonicalOwnerId &&
      verified.action === outbox.action &&
      verified.fenceToken === outbox.fenceToken &&
      verified.payloadHash === outbox.payloadHash &&
      verified.auditIdempotencyKey === outbox.auditIdempotencyKey
  );

  if (!verificationPassed) {
    throw new ModuleFiveError(
      'Commit ledger post-write verification failed; keeping pending ledger checkpoint intact.',
      { statusCode: 409, code: 'LEDGER_VERIFICATION_FAILED' }
    );
  }

  const clearedOwner = await canonicalOwnerModel.findOneAndUpdate(
    {
      _id: ownerIdStr,
      'pendingLedgerOutbox.operationId': outbox.operationId,
      'pendingLedgerOutbox.fenceToken': outbox.fenceToken,
      'pendingLedgerOutbox.auditIdempotencyKey': outbox.auditIdempotencyKey,
    },
    {
      $set: { pendingLedgerOutbox: null },
    },
    { new: true }
  );

  return {
    status: 'flushed',
    reconciledCount: persistResult.created ? 1 : 0,
    entry: verified,
    canonicalOwner: clearedOwner,
  };
}

/**
 * Safely reconciles missing OperationCommitLedger entries after an interrupted completion.
 * Flushes any durable pendingLedgerOutbox checkpoint first and verifies persistence before clearing.
 * Uses only committed records on the canonical owner; never writes pending operations.
 */
async function reconcileCanonicalCommitLedger({
  canonicalOwnerModel,
  canonicalOwnerType,
  canonicalOwnerId,
  OperationCommitLedgerModel = OperationCommitLedger,
}) {
  const ownerIdStr = String(canonicalOwnerId);
  const outboxResult = await flushPendingLedgerOutbox({
    canonicalOwnerModel,
    canonicalOwnerType,
    canonicalOwnerId: ownerIdStr,
    recordedByRecovery: true,
    OperationCommitLedgerModel,
  });

  const canonicalOwner = await canonicalOwnerModel
    .findById(ownerIdStr)
    .select('syncStatus pendingOperation lastCompletedOperation recentCommittedAudits')
    .lean();

  if (!canonicalOwner) {
    throw new ModuleFiveError('Canonical owner not found for commit ledger reconciliation.', {
      statusCode: 404,
      code: 'ENTITY_NOT_FOUND',
    });
  }

  const pendingOpId = canonicalOwner.pendingOperation?.operationId || null;
  const committedEntries = [];
  const seenOpIds = new Set();

  const rawCommitted = [
    ...(Array.isArray(canonicalOwner.recentCommittedAudits)
      ? canonicalOwner.recentCommittedAudits
      : []),
    ...(canonicalOwner.lastCompletedOperation ? [canonicalOwner.lastCompletedOperation] : []),
  ];

  for (const item of rawCommitted) {
    if (!item || !item.operationId) continue;
    // Never reconcile an operation ID currently marked pending
    if (pendingOpId && item.operationId === pendingOpId) continue;
    if (seenOpIds.has(item.operationId)) continue;
    seenOpIds.add(item.operationId);
    committedEntries.push(item);
  }

  let reconciledCount = outboxResult.reconciledCount || 0;
  let skippedExistingCount = 0;

  for (const committed of committedEntries) {
    const result = await recordOperationCommitLedger({
      canonicalOwnerModel,
      canonicalOwnerType,
      canonicalOwnerId: ownerIdStr,
      operationId: committed.operationId,
      action: committed.action,
      fenceToken: committed.fenceToken,
      payloadHash: committed.payloadHash,
      snapshotHash: committed.snapshotHash ?? null,
      completedAt: committed.committedAt,
      recordedByRecovery: true,
      OperationCommitLedgerModel,
    });
    if (result.created) reconciledCount += 1;
    else skippedExistingCount += 1;
  }

  return {
    reconciledCount,
    skippedExistingCount,
    outboxStatus: outboxResult.status,
  };
}

/**
 * Promotes a generation-scoped AuditLog ONLY if authorized by its canonical owner or durable commit ledger.
 * Prevents stale workers from promoting older generations after losing ownership or lease expiry.
 */
async function finalizeFencedAuditState({
  canonicalOwnerModel,
  canonicalOwnerType = null,
  canonicalOwnerId,
  operationId,
  action,
  fenceToken,
  payloadHash,
  OperationCommitLedgerModel = OperationCommitLedger,
  now = new Date(),
}) {
  const ownerIdStr = String(canonicalOwnerId);
  const canonicalOwner = await canonicalOwnerModel
    .findById(ownerIdStr)
    .select('operationFence lastCompletedOperation recentCommittedAudits')
    .lean();

  let authorized = canonicalOwnerHasCommittedAudit(canonicalOwner, {
    operationId,
    action,
    fenceToken,
    payloadHash,
  });

  if (!authorized && canonicalOwnerType && OperationCommitLedgerModel) {
    const ledgerEntry = await OperationCommitLedgerModel.findOne({ operationId }).lean();
    authorized = ledgerEntryMatchesCriteria(ledgerEntry, {
      canonicalOwnerType,
      canonicalOwnerId: ownerIdStr,
      operationId,
      action,
      fenceToken,
      payloadHash,
    });
  }

  if (!authorized) {
    throw new ModuleFiveError(
      'Cannot mark AuditLog authoritative: canonical owner and commit ledger do not hold this committed reference.',
      { statusCode: 409, code: 'AUDIT_NOT_CANONICALLY_COMMITTED' }
    );
  }

  const promoted = await AuditLog.findOneAndUpdate(
    {
      auditIdempotencyKey: `${operationId}:${action}:${fenceToken}`,
      payloadHash,
      auditState: { $in: ['pending', 'authoritative'] },
    },
    {
      $set: {
        auditState: 'authoritative',
      },
    },
    { new: true }
  );

  // Best-effort supersession of prior fence generations for the same operation/action
  await AuditLog.updateMany(
    {
      operationId,
      action,
      isFenced: true,
      fenceToken: { $lt: fenceToken },
      auditState: { $ne: 'superseded' },
    },
    {
      $set: {
        auditState: 'superseded',
        supersededByFence: fenceToken,
        supersededAt: now,
      },
    }
  );

  return promoted;
}

/**
 * Marks stale/older fenced AuditLog entries as superseded based on a committed canonical generation.
 */
async function reconcileFencedAuditSuperseded({
  operationId,
  action,
  authoritativeFenceToken,
  now = new Date(),
}) {
  return AuditLog.updateMany(
    {
      operationId,
      action,
      isFenced: true,
      fenceToken: { $ne: authoritativeFenceToken },
      auditState: { $ne: 'superseded' },
    },
    {
      $set: {
        auditState: 'superseded',
        supersededByFence: authoritativeFenceToken,
        supersededAt: now,
      },
    }
  );
}

/**
 * Canonical Audit Authority Reader:
 * - Legacy (Modules 1-4 / non-fenced) logs remain directly readable as 'legacy'.
 * - Fenced Module 5 logs validate against both the canonical owner's bounded recent state AND the durable OperationCommitLedger
 *   so historical committed operations remain verifiable forever even after leaving the 25-entry bounded recent array
 *   and after 7-day OperationIdempotency TTL cleanup.
 * - Secondary documents (such as AiAgentVersion) are never consulted.
 */
async function resolveAuditLogsAuthority(
  logs,
  {
    AiAgentModel,
    KnowledgeSeriesModel,
    KnowledgeBaseModel,
    OperationCommitLedgerModel = OperationCommitLedger,
  }
) {
  const fencedLogs = (logs || []).filter((log) => Boolean(log && log.isFenced));
  const agentIds = new Set();
  const seriesIds = new Set();
  const kbIds = new Set();
  const fencedOpIds = new Set();

  for (const log of fencedLogs) {
    if (log.operationId) fencedOpIds.add(String(log.operationId));
    if (!log.canonicalOwnerId) continue;
    if (log.canonicalOwnerType === 'ai_agent') agentIds.add(String(log.canonicalOwnerId));
    else if (log.canonicalOwnerType === 'knowledge_series') seriesIds.add(String(log.canonicalOwnerId));
    else if (log.canonicalOwnerType === 'knowledge_base') kbIds.add(String(log.canonicalOwnerId));
  }

  const ownerFields = 'operationFence pendingOperation lastCompletedOperation recentCommittedAudits';
  const [agents, seriesList, kbDocs, ledgerEntries] = await Promise.all([
    agentIds.size > 0 && AiAgentModel
      ? AiAgentModel.find({ _id: { $in: [...agentIds] } }).select(ownerFields).lean()
      : [],
    seriesIds.size > 0 && KnowledgeSeriesModel
      ? KnowledgeSeriesModel.find({ _id: { $in: [...seriesIds] } }).select(ownerFields).lean()
      : [],
    kbIds.size > 0 && KnowledgeBaseModel
      ? KnowledgeBaseModel.find({ _id: { $in: [...kbIds] } }).select(ownerFields).lean()
      : [],
    fencedOpIds.size > 0 && OperationCommitLedgerModel
      ? OperationCommitLedgerModel.find({ operationId: { $in: [...fencedOpIds] } }).lean()
      : [],
  ]);

  const ownerMap = new Map();
  for (const doc of agents) ownerMap.set(`ai_agent:${String(doc._id)}`, doc);
  for (const doc of seriesList) ownerMap.set(`knowledge_series:${String(doc._id)}`, doc);
  for (const doc of kbDocs) ownerMap.set(`knowledge_base:${String(doc._id)}`, doc);

  const ledgerByOpId = new Map();
  for (const entry of ledgerEntries) {
    ledgerByOpId.set(entry.operationId, entry);
  }

  return (logs || []).map((log) => {
    if (!log.isFenced) {
      return {
        ...log,
        effectiveAuthority: 'legacy',
        isAuthoritativeVisible: true,
        authoritySource: 'legacy',
      };
    }

    const ownerKey = `${log.canonicalOwnerType}:${String(log.canonicalOwnerId)}`;
    const owner = ownerMap.get(ownerKey);
    const ledgerEntry = ledgerByOpId.get(log.operationId);

    const ledgerMatches = ledgerEntryMatchesCriteria(ledgerEntry, {
      canonicalOwnerType: log.canonicalOwnerType,
      canonicalOwnerId: log.canonicalOwnerId,
      operationId: log.operationId,
      action: log.action,
      fenceToken: log.fenceToken,
      payloadHash: log.payloadHash,
    });

    const ownerMatches = canonicalOwnerHasCommittedAudit(owner, {
      operationId: log.operationId,
      action: log.action,
      fenceToken: log.fenceToken,
      payloadHash: log.payloadHash,
    });

    // If a durable ledger entry exists for this operationId with different fence/payload/owner, reject stale generation.
    if (ledgerEntry && !ledgerMatches) {
      return {
        ...log,
        effectiveAuthority: 'superseded_or_stale',
        isAuthoritativeVisible: false,
        authoritySource: 'commit_ledger',
      };
    }

    if (ledgerMatches || ownerMatches) {
      return {
        ...log,
        effectiveAuthority: 'authoritative',
        isAuthoritativeVisible: true,
        authoritySource:
          ledgerMatches && ownerMatches
            ? 'canonical_owner_and_ledger'
            : ledgerMatches
              ? 'commit_ledger'
              : 'canonical_owner',
      };
    }

    if (!owner) {
      return {
        ...log,
        effectiveAuthority: 'superseded_or_stale',
        isAuthoritativeVisible: false,
        authoritySource: 'missing_owner',
      };
    }

    const recentCommits = [
      ...(owner.lastCompletedOperation ? [owner.lastCompletedOperation] : []),
      ...(Array.isArray(owner.recentCommittedAudits) ? owner.recentCommittedAudits : []),
    ];
    const hasDifferentCommitForOp = recentCommits.some(
      (c) => c && c.operationId === log.operationId && c.action === log.action
    );
    if (hasDifferentCommitForOp) {
      return {
        ...log,
        effectiveAuthority: 'superseded_or_stale',
        isAuthoritativeVisible: false,
        authoritySource: 'canonical_owner',
      };
    }

    if (
      owner.pendingOperation &&
      owner.pendingOperation.operationId === log.operationId &&
      owner.pendingOperation.fenceToken === log.fenceToken
    ) {
      return {
        ...log,
        effectiveAuthority: 'pending',
        isAuthoritativeVisible: false,
        authoritySource: 'canonical_owner',
      };
    }

    return {
      ...log,
      effectiveAuthority: 'superseded_or_stale',
      isAuthoritativeVisible: false,
      authoritySource: 'none',
    };
  });
}

/**
 * Reconciles missing or contradictory secondary historicalAuditRef fields on AiAgentVersion
 * strictly from the canonical AiAgent record or durable OperationCommitLedger without modifying canonical authority.
 */
async function reconcileSecondaryVersionAuditRefs({
  AiAgentModel,
  AiAgentVersionModel,
  OperationCommitLedgerModel = OperationCommitLedger,
  agentId,
}) {
  const agent = await AiAgentModel.findById(agentId)
    .select('lastCompletedOperation recentCommittedAudits')
    .lean();
  if (!agent) {
    throw new ModuleFiveError('Agent not found for secondary audit reconciliation.', {
      statusCode: 404,
      code: 'AGENT_NOT_FOUND',
    });
  }

  const canonicalByOp = new Map();
  const entries = [
    ...(Array.isArray(agent.recentCommittedAudits) ? agent.recentCommittedAudits : []),
    ...(agent.lastCompletedOperation ? [agent.lastCompletedOperation] : []),
  ];
  for (const item of entries) {
    if (item && item.operationId) {
      canonicalByOp.set(item.operationId, item);
    }
  }

  const committedVersions = await AiAgentVersionModel.find({
    agentId,
    commitState: 'committed',
  });

  const missingOpIds = committedVersions
    .map((v) => v.operationId)
    .filter((opId) => opId && !canonicalByOp.has(opId));

  if (missingOpIds.length > 0 && OperationCommitLedgerModel) {
    const ledgerRows = await OperationCommitLedgerModel.find({
      canonicalOwnerType: 'ai_agent',
      canonicalOwnerId: String(agentId),
      operationId: { $in: missingOpIds },
    }).lean();
    for (const row of ledgerRows) {
      canonicalByOp.set(row.operationId, {
        operationId: row.operationId,
        action: row.action,
        fenceToken: row.fenceToken,
        payloadHash: row.payloadHash,
        committedAt: row.completedAt,
      });
    }
  }

  let repairedCount = 0;
  let flaggedDriftCount = 0;

  for (const ver of committedVersions) {
    const canonical = canonicalByOp.get(ver.operationId);
    if (!canonical) {
      if (
        ver.historicalAuditRef &&
        (ver.historicalAuditRef.fenceToken !== ver.fenceToken ||
          ver.historicalAuditRef.operationId !== ver.operationId)
      ) {
        ver.secondaryReferenceDrift = true;
        await ver.save();
        flaggedDriftCount += 1;
      }
      continue;
    }

    const refMatches =
      ver.historicalAuditRef &&
      ver.historicalAuditRef.operationId === canonical.operationId &&
      ver.historicalAuditRef.action === canonical.action &&
      ver.historicalAuditRef.fenceToken === canonical.fenceToken &&
      ver.historicalAuditRef.payloadHash === canonical.payloadHash;

    if (!refMatches || ver.secondaryReferenceDrift) {
      ver.historicalAuditRef = {
        operationId: canonical.operationId,
        action: canonical.action,
        fenceToken: canonical.fenceToken,
        payloadHash: canonical.payloadHash,
        recordedAt: canonical.committedAt,
      };
      ver.secondaryReferenceDrift = false;
      await ver.save();
      repairedCount += 1;
    }
  }

  return { repairedCount, flaggedDriftCount };
}

module.exports = {
  stageFencedAuditLog,
  canonicalOwnerHasCommittedAudit,
  recordOperationCommitLedger,
  flushPendingLedgerOutbox,
  reconcileCanonicalCommitLedger,
  finalizeFencedAuditState,
  reconcileFencedAuditSuperseded,
  resolveAuditLogsAuthority,
  reconcileSecondaryVersionAuditRefs,
};
