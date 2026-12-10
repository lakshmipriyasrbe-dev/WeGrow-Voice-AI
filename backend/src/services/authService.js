const User = require('../models/User');
const RevokedToken = require('../models/RevokedToken');
const { verifyPassword } = require('../utils/password');
const { signAuthToken } = require('../utils/jwt');
const { recordAuditLog } = require('./auditService');

async function loginWithCredentials({ email, password, req }) {
  const normalizedEmail = String(email).toLowerCase().trim();
  const user = await User.findOne({ email: normalizedEmail }).select('+passwordHash');

  if (!user) {
    await recordAuditLog({
      req,
      actorEmail: normalizedEmail,
      action: 'LOGIN_FAILED',
      resourceType: 'auth',
      status: 'failure',
      details: { reason: 'user_not_found' },
    });
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }

  if (!user.isActive) {
    await recordAuditLog({
      req,
      actor: user,
      action: 'LOGIN_FAILED',
      resourceType: 'auth',
      resourceId: user._id,
      status: 'failure',
      details: { reason: 'account_inactive' },
    });
    const err = new Error('Your account is deactivated. Please contact an administrator.');
    err.statusCode = 403;
    throw err;
  }

  const passwordValid = await verifyPassword(password, user.passwordHash);
  if (!passwordValid) {
    await recordAuditLog({
      req,
      actor: user,
      action: 'LOGIN_FAILED',
      resourceType: 'auth',
      resourceId: user._id,
      status: 'failure',
      details: { reason: 'invalid_password' },
    });
    const err = new Error('Invalid email or password.');
    err.statusCode = 401;
    throw err;
  }

  user.lastLoginAt = new Date();
  await user.save();

  const { token, jti, expiresAt } = signAuthToken({
    userId: user._id,
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  await recordAuditLog({
    req,
    actor: user,
    action: 'LOGIN_SUCCESS',
    resourceType: 'auth',
    resourceId: user._id,
    status: 'success',
    details: { authMethod: req && req.authTransport ? req.authTransport : 'standard' },
  });

  return {
    user: user.toJSON(),
    token,
    jti,
    expiresAt,
  };
}

async function logoutSession({ user, tokenPayload, req }) {
  if (tokenPayload && tokenPayload.jti && user) {
    const expiresAt = tokenPayload.exp
      ? new Date(tokenPayload.exp * 1000)
      : new Date(Date.now() + 8 * 3600 * 1000);

    await RevokedToken.updateOne(
      { jti: tokenPayload.jti },
      {
        $setOnInsert: {
          jti: tokenPayload.jti,
          userId: user._id,
          reason: 'logout',
          expiresAt,
        },
      },
      { upsert: true }
    );
  }

  await recordAuditLog({
    req,
    actor: user,
    action: 'LOGOUT',
    resourceType: 'auth',
    resourceId: user ? user._id : null,
    status: 'success',
  });
}

module.exports = {
  loginWithCredentials,
  logoutSession,
};
