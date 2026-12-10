const { verifyAuthToken } = require('../utils/jwt');
const { env } = require('../config/env');
const User = require('../models/User');
const RevokedToken = require('../models/RevokedToken');

async function authenticate(req, res, next) {
  try {
    const cookieToken = req.cookies ? req.cookies[env.AUTH_COOKIE_NAME] : undefined;
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;

    let token = null;
    let transport = null;

    if (cookieToken) {
      token = cookieToken;
      transport = 'cookie';
    } else if (bearerToken) {
      token = bearerToken;
      transport = 'bearer';
    }

    if (!token) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    let decoded;
    try {
      decoded = verifyAuthToken(token);
    } catch (_err) {
      return res.status(401).json({ message: 'Invalid or expired authentication token.' });
    }

    if (!decoded || !decoded.sub || !decoded.jti || decoded.tokenVersion === undefined) {
      return res.status(401).json({ message: 'Malformed authentication token.' });
    }

    const isRevoked = await RevokedToken.exists({ jti: decoded.jti });
    if (isRevoked) {
      return res.status(401).json({ message: 'Session has been logged out or revoked.' });
    }

    const user = await User.findById(decoded.sub);
    if (!user) {
      return res.status(401).json({ message: 'User account no longer exists.' });
    }

    if (!user.isActive) {
      return res.status(403).json({ message: 'Account is deactivated. Please contact an administrator.' });
    }

    if (decoded.tokenVersion !== user.tokenVersion) {
      return res.status(401).json({ message: 'Session expired due to security update. Please log in again.' });
    }

    req.user = user;
    req.tokenPayload = decoded;
    req.authTransport = transport;
    return next();
  } catch (err) {
    return next(err);
  }
}

module.exports = { authenticate };
