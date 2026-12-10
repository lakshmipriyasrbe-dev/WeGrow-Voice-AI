const AuditLog = require('../models/AuditLog');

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
}) {
  try {
    await AuditLog.create({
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
    });
  } catch (err) {
    // Audit log failure must not crash the request path, but should be visible in server logs
    console.error('Failed to write audit log:', err.message);
  }
}

module.exports = {
  recordAuditLog,
};
