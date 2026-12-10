const express = require('express');
const { getCsrfToken, login, logout, me } = require('../controllers/authController');
const { authenticate } = require('../middleware/authMiddleware');
const { verifyLoginCsrf, verifyAuthenticatedCsrf } = require('../middleware/csrfMiddleware');
const { createLoginRateLimiter } = require('../middleware/rateLimitMiddleware');

function createAuthRouter({ enableRateLimit = true } = {}) {
  const router = express.Router();
  const loginLimiter = enableRateLimit ? createLoginRateLimiter() : (_req, _res, next) => next();

  router.get('/csrf-token', getCsrfToken);
  router.post('/login', verifyLoginCsrf, loginLimiter, login);
  router.post('/logout', authenticate, verifyAuthenticatedCsrf, logout);
  router.get('/me', authenticate, me);

  return router;
}

module.exports = createAuthRouter;
