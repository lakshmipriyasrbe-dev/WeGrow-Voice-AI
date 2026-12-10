const bcrypt = require('bcryptjs');
const { env } = require('../config/env');

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;

// Normalized lowercase denylist of commonly compromised passwords/passphrases
const COMPROMISED_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'password@123',
  '123456789012',
  '1234567890123',
  '012345678901',
  'qwerty123456',
  'qwertyuiop12',
  'admin1234567',
  'adminpassword',
  'administrator',
  'welcome12345',
  'letmein12345',
  'passw0rd1234',
  'iloveyou1234',
  'wegrowvoiceai',
  'wegrow@12345',
  'wegrowadmin1',
  'correcthorsebatterystaple',
  'changeme1234',
  'defaultpassword',
  'testpassword1',
]);

function isRepeatedCharacterSequence(password) {
  return /^(.)\1+$/.test(password);
}

function validatePasswordStrength(password, context = {}) {
  if (typeof password !== 'string') {
    return { valid: false, message: 'Password must be a string.' };
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    };
  }

  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      valid: false,
      message: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.`,
    };
  }

  if (password.trim().length === 0) {
    return {
      valid: false,
      message: 'Password cannot consist only of whitespace.',
    };
  }

  const normalized = password.toLowerCase().trim();
  const compact = normalized.replace(/\s+/g, '');

  if (
    COMPROMISED_PASSWORDS.has(normalized) ||
    COMPROMISED_PASSWORDS.has(compact) ||
    isRepeatedCharacterSequence(compact)
  ) {
    return {
      valid: false,
      message: 'This password is too common or compromised. Please choose a stronger passphrase.',
    };
  }

  if (context.email) {
    const emailLower = String(context.email).toLowerCase().trim();
    const localPart = emailLower.split('@')[0];
    if (normalized === emailLower || (localPart && localPart.length >= 4 && compact.includes(localPart))) {
      return {
        valid: false,
        message: 'Password must not contain your email address.',
      };
    }
  }

  return { valid: true };
}

async function hashPassword(plainPassword) {
  return bcrypt.hash(plainPassword, env.BCRYPT_SALT_ROUNDS);
}

async function verifyPassword(plainPassword, passwordHash) {
  if (!plainPassword || !passwordHash) return false;
  return bcrypt.compare(plainPassword, passwordHash);
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  validatePasswordStrength,
  hashPassword,
  verifyPassword,
};
