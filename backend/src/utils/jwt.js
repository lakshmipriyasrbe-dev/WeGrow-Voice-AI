const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { env } = require('../config/env');

function signAuthToken({ userId, role, tokenVersion }) {
  const jti = crypto.randomUUID();
  const payload = {
    sub: String(userId),
    role,
    tokenVersion,
    jti,
  };

  const token = jwt.sign(payload, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: env.JWT_EXPIRES_IN,
  });

  const decoded = jwt.decode(token);
  const expiresAt = decoded && decoded.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + 8 * 3600 * 1000);

  return { token, jti, expiresAt };
}

function verifyAuthToken(token) {
  return jwt.verify(token, env.JWT_SECRET, {
    algorithms: ['HS256'],
  });
}

module.exports = {
  signAuthToken,
  verifyAuthToken,
};
