const AuditLog = require('../models/AuditLog');
const {
  stageFencedAuditLog,
  canonicalOwnerHasCommittedAudit,
  recordOperationCommitLedger,
  flushPendingLedgerOutbox,
  reconcileCanonicalCommitLedger,
  finalizeFencedAuditState,
  reconcileFencedAuditSuperseded,
  resolveAuditLogsAuthority,
  reconcileSecondaryVersionAuditRefs,
} = require('../utils/canonicalAudit');

function getClientIp(req) {
  if (!req) return null;
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || (req.socket && req.socket.remoteAddress) || null;
}

async function recordAuditLog({
  req = null,
  actor = null,
  actorEmail = null,
  actorRole = null,
  action,
  resourceType,
  resourceId = null,
  status = 'success',
  details = {},
  session = null,
}) {
  try {
    const doc = {
      actorId: actor ? actor._id || actor.id || null : null,
      actorEmail: actorEmail || (actor && actor.email) || null,
      actorRole: actorRole || (actor && actor.role) || null,
      action,
      resourceType,
      resourceId: resourceId ? String(resourceId) : null,
      status,
      ipAddress: getClientIp(req),
      userAgent: req ? req.get('user-agent') || null : null,
      details,
    };
    if (session) {
      await AuditLog.create([doc], { session });
    } else {
      await AuditLog.create(doc);
    }
  } catch (err) {
    if (session) {
      throw err;
    }
    // Audit log failure must not crash non-transactional request paths, but remains visible in logs.
    console.error('Failed to write audit log:', err.message);
  }
}

/**
 * Inserts a retry-safe audit log using AuditLog.auditIdempotencyKey unique index.
 * Inside a transaction, checks existence first so duplicate retries never issue a failing
 * insert that would abort the surrounding transaction. Outside transactions, catches 11000 cleanly.
 */
async function recordIdempotentAuditLog({
  req = null,
  actor = null,
  actorEmail = null,
  actorRole = null,
  action,
  resourceType,
  resourceId = null,
  status = 'success',
  details = {},
  auditIdempotencyKey,
  session = null,
}) {
  if (!auditIdempotencyKey) {
    throw new Error('auditIdempotencyKey is required for recordIdempotentAuditLog.');
  }

  if (session) {
    const existing = await AuditLog.findOne({ auditIdempotencyKey })
      .session(session)
      .select('_id')
      .lean();
    if (existing) {
      return { inserted: false, duplicate: true };
    }
  }

  const doc = {
    actorId: actor ? actor._id || actor.id || null : null,
    actorEmail: actorEmail || (actor && actor.email) || null,
    actorRole: actorRole || (actor && actor.role) || null,
    action,
    resourceType,
    resourceId: resourceId ? String(resourceId) : null,
    status,
    ipAddress: getClientIp(req),
    userAgent: req ? req.get('user-agent') || null : null,
    details,
    auditIdempotencyKey,
  };

  try {
    if (session) {
      await AuditLog.create([doc], { session });
    } else {
      await AuditLog.create(doc);
    }
    return { inserted: true };
  } catch (err) {
    if (!session && err && err.code === 11000) {
      return { inserted: false, duplicate: true };
    }
    throw err;
  }
}

module.exports = {
  recordAuditLog,
  recordIdempotentAuditLog,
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
