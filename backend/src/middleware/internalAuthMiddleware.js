const { env } = require('../config/env');
const InternalAuthNonce = require('../models/InternalAuthNonce');
const { safeCallingLogger } = require('../utils/callingPrivacy');
const { CALLING_COMPLIANCE_ERRORS } = require('../utils/callingCompliance');
const {
  computeBodySha256Hex,
  getValidInternalSecrets,
  verifyInternalSignature,
} = require('../utils/internalServiceAuth');

function defaultResolveSecrets() {
  return getValidInternalSecrets({
    secret: process.env.INTERNAL_SERVICE_SECRET || env.INTERNAL_SERVICE_SECRET,
    previousSecret:
      process.env.INTERNAL_SERVICE_PREVIOUS_SECRET || env.INTERNAL_SERVICE_PREVIOUS_SECRET,
  });
}

function defaultResolveMaxSkew() {
  const raw = process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 5 && parsed <= 300) {
      return parsed;
    }
  }
  return env.INTERNAL_AUTH_MAX_SKEW_SECONDS || 60;
}

/**
 * Authenticates server-to-server requests on `/api/internal/*` using exact raw bytes,
 * canonical HMAC-SHA256 verification (supporting current/previous secret rotation),
 * timestamp skew checks, and atomic MongoDB `(scope, nonce)` replay rejection.
 * Executes BEFORE JSON parsing so unauthenticated payloads never reach `JSON.parse()`.
 */
function createInternalAuthMiddleware({
  scope = 'internal_callback',
  parseJsonAfterAuth = true,
  resolveSecrets = defaultResolveSecrets,
  resolveMaxSkewSeconds = defaultResolveMaxSkew,
} = {}) {
  return async function verifyInternalHmacRequest(req, res, next) {
    try {
      const correlationId = String(req.headers['x-correlation-id'] || '')
        .trim()
        .slice(0, 128);
      if (correlationId) {
        res.setHeader('X-Correlation-Id', correlationId);
      }

      let validSecrets;
      try {
        validSecrets = resolveSecrets();
      } catch (cfgErr) {
        safeCallingLogger.warn('Rejected internal request: authentication secret unconfigured', {
          correlationId: correlationId || null,
          method: req.method,
          path: req.path,
          code: cfgErr?.code || CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED,
        });
        return res.status(cfgErr?.statusCode || 503).json({
          message:
            cfgErr?.message ||
            'Internal service authentication secret is missing, too short, or invalid.',
          code: cfgErr?.code || CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED,
        });
      }

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.isBuffer(req.rawBody)
          ? req.rawBody
          : typeof req.body === 'string'
            ? Buffer.from(req.body, 'utf8')
            : Buffer.alloc(0);

      req.rawBody = rawBody;

      const maxSkewSeconds = resolveMaxSkewSeconds();
      const verification = verifyInternalSignature({
        method: req.method,
        path: req.originalUrl,
        rawBody,
        headers: req.headers,
        validSecrets,
        maxSkewSeconds,
      });

      if (!verification.valid) {
        safeCallingLogger.warn('Rejected unauthenticated internal request', {
          correlationId: correlationId || null,
          method: req.method,
          path: req.path,
          reasonCode: verification.code,
        });
        return res.status(401).json({
          message: 'Internal service authentication failed.',
          code: verification.code,
        });
      }

      const nonceResult = await InternalAuthNonce.consumeInternalNonce({
        scope,
        nonce: verification.nonce,
        ttlSeconds: maxSkewSeconds * 2 + 5,
      });

      if (!nonceResult.accepted) {
        safeCallingLogger.warn('Rejected replayed internal request nonce', {
          correlationId: correlationId || null,
          method: req.method,
          path: req.path,
          scope,
          reasonCode: nonceResult.code,
        });
        return res.status(401).json({
          message: 'Replayed internal authentication nonce rejected.',
          code: nonceResult.code,
        });
      }

      if (parseJsonAfterAuth) {
        if (rawBody.length === 0) {
          req.body = {};
        } else {
          try {
            req.body = JSON.parse(rawBody.toString('utf8'));
          } catch (_jsonErr) {
            return res.status(400).json({
              message: 'Request body must be valid UTF-8 JSON.',
              code: 'INVALID_JSON',
            });
          }
        }
      }

      req.internalAuth = {
        authenticated: true,
        scope,
        timestamp: verification.timestamp,
        nonce: verification.nonce,
        correlationId: correlationId || null,
        rawBodySha256: computeBodySha256Hex(rawBody),
      };

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  createInternalAuthMiddleware,
};
