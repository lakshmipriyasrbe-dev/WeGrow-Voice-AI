const { env } = require('../config/env');

function buildBaseCookieOptions() {
  const options = {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAME_SITE,
    path: '/',
  };
  if (env.COOKIE_DOMAIN) {
    options.domain = env.COOKIE_DOMAIN;
  }
  return options;
}

function setAuthCookie(res, token, expiresAt) {
  const options = buildBaseCookieOptions();
  if (expiresAt instanceof Date) {
    options.maxAge = Math.max(0, expiresAt.getTime() - Date.now());
  }
  res.cookie(env.AUTH_COOKIE_NAME, token, options);
}

function clearAuthCookie(res) {
  res.clearCookie(env.AUTH_COOKIE_NAME, buildBaseCookieOptions());
}

function setCsrfSessionCookie(res, csrfSessionId) {
  const options = {
    ...buildBaseCookieOptions(),
    maxAge: 24 * 60 * 60 * 1000,
  };
  res.cookie(env.CSRF_COOKIE_NAME, csrfSessionId, options);
}

function clearCsrfSessionCookie(res) {
  res.clearCookie(env.CSRF_COOKIE_NAME, buildBaseCookieOptions());
}

module.exports = {
  buildBaseCookieOptions,
  setAuthCookie,
  clearAuthCookie,
  setCsrfSessionCookie,
  clearCsrfSessionCookie,
};
