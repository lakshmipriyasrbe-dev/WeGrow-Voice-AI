const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');
const { recordAuditLog } = require('../services/auditService');

function createLoginRateLimiter() {
  return rateLimit({
    windowMs: env.LOGIN_RATE_LIMIT_WINDOW_MS,
    max: env.LOGIN_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: false,
    handler: async (req, res) => {
      const attemptedEmail =
        req.body && typeof req.body.email === 'string'
          ? req.body.email.toLowerCase().trim()
          : null;

      await recordAuditLog({
        req,
        actorEmail: attemptedEmail,
        action: 'LOGIN_RATE_LIMITED',
        resourceType: 'auth',
        status: 'failure',
        details: { windowMs: env.LOGIN_RATE_LIMIT_WINDOW_MS, max: env.LOGIN_RATE_LIMIT_MAX },
      });

      res.status(429).json({
        message: 'Too many login attempts. Please wait a few minutes and try again.',
      });
    },
  });
}

module.exports = { createLoginRateLimiter };
