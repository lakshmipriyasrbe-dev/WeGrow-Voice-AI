const { recordAuditLog } = require('../services/auditService');

function requireRole(...allowedRoles) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      await recordAuditLog({
        req,
        actor: req.user,
        action: 'ACCESS_DENIED',
        resourceType: 'rbac',
        status: 'failure',
        details: {
          path: req.originalUrl,
          requiredRoles: allowedRoles,
          actualRole: req.user.role,
        },
      });
      return res.status(403).json({ message: 'Forbidden: insufficient role privileges.' });
    }

    return next();
  };
}

function requirePermission(...requiredPermissions) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const userPermissions = new Set(req.user.permissions || []);
    const missing = requiredPermissions.filter((perm) => !userPermissions.has(perm));

    if (missing.length > 0) {
      await recordAuditLog({
        req,
        actor: req.user,
        action: 'ACCESS_DENIED',
        resourceType: 'rbac',
        status: 'failure',
        details: {
          path: req.originalUrl,
          missingPermissions: missing,
        },
      });
      return res.status(403).json({ message: 'Forbidden: missing required permissions.' });
    }

    return next();
  };
}

function requireAnyPermission(...allowedPermissions) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const userPermissions = new Set(req.user.permissions || []);
    const hasAny = allowedPermissions.some((perm) => userPermissions.has(perm));

    if (!hasAny) {
      await recordAuditLog({
        req,
        actor: req.user,
        action: 'ACCESS_DENIED',
        resourceType: 'rbac',
        status: 'failure',
        details: {
          path: req.originalUrl,
          requiredAnyPermission: allowedPermissions,
        },
      });
      return res.status(403).json({ message: 'Forbidden: missing required permissions.' });
    }

    return next();
  };
}

module.exports = {
  requireRole,
  requirePermission,
  requireAnyPermission,
};
