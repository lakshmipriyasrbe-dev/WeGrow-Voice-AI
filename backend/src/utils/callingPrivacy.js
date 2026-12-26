const crypto = require('crypto');
const { env } = require('../config/env');
const { maskMobileNumber } = require('./campaignEligibility');

const SENSITIVE_LOG_KEY_PATTERN =
  /^(rawmobile|normalizedmobile|mobile|mobilenumber|phone|phonenumber|studentname|notes|consentevidencecontent|password|passwordhash|token|secret|leasetoken|ownertoken)$/i;

const INDIAN_MOBILE_PATTERN = /(?:\+?91[\s-]?)?[6-9](?:[\s-]?\d){9}\b/g;
const TEN_PLUS_DIGITS_PATTERN = /\b\d{10,13}\b/g;
const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

function getCallingHashKey() {
  return (
    process.env.CALLING_PII_HASH_KEY ||
    env.CSRF_SECRET ||
    env.JWT_SECRET ||
    'wegrow-calling-pii-hash-fallback'
  );
}

/**
 * Generates a keyed HMAC-SHA256 digest of a normalized mobile number so calling
 * records can correlate duplicate numbers without persisting raw phone numbers.
 */
function hashMobileNumber(normalizedMobile) {
  const cleaned = String(normalizedMobile || '').trim();
  if (!cleaned) return '';
  return crypto.createHmac('sha256', getCallingHashKey()).update(cleaned).digest('hex');
}

/**
 * Redacts Indian mobile numbers, long digit sequences, and email addresses from
 * error messages and operational strings before storing or logging them.
 */
function redactPiiFromText(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(INDIAN_MOBILE_PATTERN, '[REDACTED_PHONE]')
    .replace(TEN_PLUS_DIGITS_PATTERN, '[REDACTED_NUMBER]')
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
}

/**
 * Deep-sanitizes details payloads intended for AuditLog, CallQueue error metadata,
 * or server logs. Preserves safe consent references (consentSource, consentEvidenceRef)
 * and masked numbers (+91XXXXXX3210) while stripping full phone numbers and PII.
 */
function sanitizeCallingLogDetails(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (depth > 6) return '[TRUNCATED]';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return redactPiiFromText(value);
  if (typeof value !== 'object') return value;

  if (typeof value.toHexString === 'function') {
    return value.toHexString();
  }

  const plain = typeof value.toObject === 'function' ? value.toObject({ depopulate: true }) : value;

  if (Array.isArray(plain)) {
    return plain.slice(0, 50).map((item) => sanitizeCallingLogDetails(item, depth + 1, seen));
  }

  if (seen.has(plain)) return '[Circular]';
  seen.add(plain);

  const sanitized = {};
  for (const [key, rawVal] of Object.entries(plain)) {
    if (rawVal === undefined) continue;
    if (SENSITIVE_LOG_KEY_PATTERN.test(key)) {
      if (/mobile|phone/i.test(key) && typeof rawVal === 'string' && rawVal.trim()) {
        sanitized[key] = maskMobileNumber(rawVal);
      } else {
        sanitized[key] = '[REDACTED]';
      }
      continue;
    }
    sanitized[key] = sanitizeCallingLogDetails(rawVal, depth + 1, seen);
  }

  seen.delete(plain);
  return sanitized;
}

function createSafeCallingLogger(sink = console) {
  const write = (level, message, details = {}) => {
    const safeMsg = redactPiiFromText(message);
    const safeDetails = sanitizeCallingLogDetails(details);
    if (typeof sink[level] === 'function') {
      sink[level](safeMsg, safeDetails);
    }
  };

  return {
    info: (message, details) => write('info', message, details),
    warn: (message, details) => write('warn', message, details),
    error: (message, details) => write('error', message, details),
  };
}

const safeCallingLogger = createSafeCallingLogger();

module.exports = {
  hashMobileNumber,
  redactPiiFromText,
  sanitizeCallingLogDetails,
  createSafeCallingLogger,
  safeCallingLogger,
  maskMobileNumber,
};
