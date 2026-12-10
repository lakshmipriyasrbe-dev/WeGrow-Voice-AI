const { env } = require('../config/env');
const { loginSchema } = require('../validators/authValidator');
const { loginWithCredentials, logoutSession } = require('../services/authService');
const { createCsrfSessionId, signCsrfToken } = require('../utils/csrf');
const {
  setAuthCookie,
  clearAuthCookie,
  setCsrfSessionCookie,
  clearCsrfSessionCookie,
} = require('../utils/cookies');
const { verifyAuthToken } = require('../utils/jwt');
const User = require('../models/User');
const RevokedToken = require('../models/RevokedToken');

async function resolveOptionalAuthenticatedBinding(req) {
  try {
    const token = req.cookies ? req.cookies[env.AUTH_COOKIE_NAME] : null;
    if (!token) return 'anon';
    const decoded = verifyAuthToken(token);
    if (!decoded || !decoded.sub || !decoded.jti) return 'anon';
    const revoked = await RevokedToken.exists({ jti: decoded.jti });
    if (revoked) return 'anon';
    const user = await User.findById(decoded.sub);
    if (!user || !user.isActive || user.tokenVersion !== decoded.tokenVersion) return 'anon';
    return `${user._id}:${decoded.jti}`;
  } catch (_err) {
    return 'anon';
  }
}

async function getCsrfToken(req, res, next) {
  try {
    let csrfSid = req.cookies ? req.cookies[env.CSRF_COOKIE_NAME] : null;
    if (!csrfSid) {
      csrfSid = createCsrfSessionId();
      setCsrfSessionCookie(res, csrfSid);
    }

    const authBinding = await resolveOptionalAuthenticatedBinding(req);
    const csrfToken = signCsrfToken(csrfSid, authBinding);

    return res.status(200).json({ csrfToken });
  } catch (err) {
    return next(err);
  }
}

async function login(req, res, next) {
  try {
    const parsed = loginSchema.parse(req.body);

    const hasBrowserOrigin = Boolean(req.headers.origin || req.headers.referer);
    const requestsBearerMode =
      String(req.headers['x-auth-client'] || '').toLowerCase() === 'bearer' && !hasBrowserOrigin;

    req.authTransport = requestsBearerMode ? 'bearer' : 'cookie';

    const { user, token, jti, expiresAt } = await loginWithCredentials({
      email: parsed.email,
      password: parsed.password,
      req,
    });

    if (requestsBearerMode) {
      return res.status(200).json({
        message: 'Login successful.',
        user,
        token,
        expiresAt,
      });
    }

    // Rotate CSRF session ID upon login to prevent CSRF session fixation
    const rotatedCsrfSid = createCsrfSessionId();
    const sessionBoundCsrfToken = signCsrfToken(rotatedCsrfSid, `${user._id}:${jti}`);

    setAuthCookie(res, token, expiresAt);
    setCsrfSessionCookie(res, rotatedCsrfSid);

    return res.status(200).json({
      message: 'Login successful.',
      user,
      csrfToken: sessionBoundCsrfToken,
      expiresAt,
    });
  } catch (err) {
    return next(err);
  }
}

async function logout(req, res, next) {
  try {
    await logoutSession({
      user: req.user,
      tokenPayload: req.tokenPayload,
      req,
    });

    clearAuthCookie(res);
    clearCsrfSessionCookie(res);

    return res.status(200).json({ message: 'Logged out successfully.' });
  } catch (err) {
    return next(err);
  }
}

async function me(req, res) {
  return res.status(200).json({
    user: req.user.toJSON(),
  });
}

module.exports = {
  getCsrfToken,
  login,
  logout,
  me,
};
