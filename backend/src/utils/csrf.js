const crypto = require('crypto');
const { env } = require('../config/env');

const CSRF_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function createCsrfSessionId() {
  return crypto.randomBytes(32).toString('hex');
}

function computeCsrfHmac(payload) {
  return crypto.createHmac('sha256', env.CSRF_SECRET).update(payload).digest('hex');
}

function signCsrfToken(csrfSessionId, authBinding = 'anon') {
  const nonce = crypto.randomBytes(16).toString('hex');
  const issuedAt = Date.now().toString();
  const payload = `${csrfSessionId}.${authBinding}.${nonce}.${issuedAt}`;
  const signature = computeCsrfHmac(payload);
  return `${payload}.${signature}`;
}

function verifyCsrfToken({ token, csrfSessionId, expectedAuthBinding }) {
  if (!token || !csrfSessionId || typeof token !== 'string') {
    return false;
  }

  const parts = token.split('.');
  if (parts.length !== 5) {
    return false;
  }

  const [tokenSid, tokenBinding, nonce, issuedAtStr, signatureHex] = parts;
  if (!tokenSid || !tokenBinding || !nonce || !issuedAtStr || !signatureHex) {
    return false;
  }

  const issuedAt = Number.parseInt(issuedAtStr, 10);
  if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > CSRF_TOKEN_TTL_MS || issuedAt > Date.now() + 60000) {
    return false;
  }

  const payload = `${tokenSid}.${tokenBinding}.${nonce}.${issuedAtStr}`;
  const expectedSigHex = computeCsrfHmac(payload);

  const providedSigBuf = Buffer.from(signatureHex, 'hex');
  const expectedSigBuf = Buffer.from(expectedSigHex, 'hex');
  if (providedSigBuf.length !== expectedSigBuf.length || providedSigBuf.length === 0) {
    return false;
  }

  if (!crypto.timingSafeEqual(providedSigBuf, expectedSigBuf)) {
    return false;
  }

  const sidBuf = Buffer.from(tokenSid, 'utf8');
  const cookieSidBuf = Buffer.from(csrfSessionId, 'utf8');
  if (sidBuf.length !== cookieSidBuf.length || !crypto.timingSafeEqual(sidBuf, cookieSidBuf)) {
    return false;
  }

  if (expectedAuthBinding && tokenBinding !== expectedAuthBinding) {
    return false;
  }

  return true;
}

module.exports = {
  createCsrfSessionId,
  signCsrfToken,
  verifyCsrfToken,
};
