const { env } = require('../config/env');
const { verifyCsrfToken } = require('../utils/csrf');
const { recordAuditLog } = require('../services/auditService');

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function extractRequestOrigin(req) {
  if (req.headers.origin) {
    return String(req.headers.origin).trim();
  }
  if (req.headers.referer) {
    try {
      return new URL(req.headers.referer).origin;
    } catch (_err) {
      return '__invalid__';
    }
  }
  return null;
}

function validateOrigin(req, res, next) {
  if (!STATE_CHANGING_METHODS.has(req.method)) {
    return next();
  }

  const origin = extractRequestOrigin(req);
  if (origin !== null && !env.CORS_ORIGINS.includes(origin)) {
    recordAuditLog({
      req,
      actor: req.user || null,
      action: 'CSRF_ORIGIN_BLOCKED',
      resourceType: 'security',
      status: 'failure',
      details: { origin, path: req.originalUrl },
    });
    return res.status(403).json({ message: 'Request origin is not allowed.' });
  }

  return next();
}

function verifyLoginCsrf(req, res, next) {
  const hasBrowserOrigin = Boolean(req.headers.origin || req.headers.referer);
  const hasCookies = Boolean(
    req.cookies && (req.cookies[env.CSRF_COOKIE_NAME] || req.cookies[env.AUTH_COOKIE_NAME])
  );
  const requestsBearerMode = String(req.headers['x-auth-client'] || '').toLowerCase() === 'bearer';

  // Programmatic API clients without browser origin/cookies requesting Bearer mode bypass browser CSRF
  if (requestsBearerMode && !hasBrowserOrigin && !hasCookies) {
    return next();
  }

  const csrfSid = req.cookies ? req.cookies[env.CSRF_COOKIE_NAME] : null;
  const headerToken = req.headers['x-csrf-token'];

  const valid = verifyCsrfToken({
    token: headerToken,
    csrfSessionId: csrfSid,
    expectedAuthBinding: 'anon',
  });

  if (!valid) {
    recordAuditLog({
      req,
      action: 'CSRF_VALIDATION_FAILED',
      resourceType: 'security',
      status: 'failure',
      details: { path: req.originalUrl, stage: 'login' },
    });
    return res.status(403).json({ message: 'Invalid or missing CSRF token.' });
  }

  return next();
}

function verifyAuthenticatedCsrf(req, res, next) {
  if (!STATE_CHANGING_METHODS.has(req.method)) {
    return next();
  }

  // Bearer-authenticated API requests without auth cookies do not rely on ambient browser credentials
  if (req.authTransport === 'bearer') {
    return next();
  }

  const csrfSid = req.cookies ? req.cookies[env.CSRF_COOKIE_NAME] : null;
  const headerToken = req.headers['x-csrf-token'];
  const expectedBinding =
    req.user && req.tokenPayload ? `${req.user._id}:${req.tokenPayload.jti}` : 'anon';

  const valid = verifyCsrfToken({
    token: headerToken,
    csrfSessionId: csrfSid,
    expectedAuthBinding: expectedBinding,
  });

  if (!valid) {
    recordAuditLog({
      req,
      actor: req.user || null,
      action: 'CSRF_VALIDATION_FAILED',
      resourceType: 'security',
      status: 'failure',
      details: { path: req.originalUrl, stage: 'authenticated' },
    });
    return res.status(403).json({ message: 'Invalid or missing CSRF token.' });
  }

  return next();
}

module.exports = {
  validateOrigin,
  verifyLoginCsrf,
  verifyAuthenticatedCsrf,
};
