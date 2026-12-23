const crypto = require('crypto');
const { CallingError, CALLING_COMPLIANCE_ERRORS } = require('./callingCompliance');

const MIN_INTERNAL_SECRET_LENGTH = 32;
const PLACEHOLDER_INTERNAL_SECRET = 'change_this_to_a_shared_internal_secret';
const PLACEHOLDER_EXACT_VALUES = Object.freeze([
  PLACEHOLDER_INTERNAL_SECRET,
  'replace_with_a_strong_shared_secret',
  'your_internal_service_secret_here',
]);
const PLACEHOLDER_PREFIXES = Object.freeze([
  'change_me',
  'change-me',
  'changeme',
  'change_this',
  'change-this',
  'changethis',
  'replace_me',
  'replace-me',
  'replaceme',
  'replace_this',
  'replace-this',
  'replace_with',
  'replace-with',
  'placeholder_',
  'placeholder-',
  'your_secret',
  'your-secret',
  'your_internal',
  'example_secret',
  'example-secret',
  'dummy_secret',
  'dummy-secret',
  'todo_',
  'todo-',
]);
const NONCE_REGEX = /^[A-Za-z0-9_.:-]{16,128}$/;
const TIMESTAMP_REGEX = /^\d{1,12}$/;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;

function isPlaceholderInternalSecret(secret) {
  const cleaned = typeof secret === 'string' ? secret.trim() : '';
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  if (PLACEHOLDER_EXACT_VALUES.includes(lower)) {
    return true;
  }
  if (PLACEHOLDER_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return true;
  }
  if (new Set(cleaned).size < 6) {
    return true;
  }
  return false;
}

function normalizeValidInternalSecret(secret) {
  const cleaned = typeof secret === 'string' ? secret.trim() : '';
  if (!cleaned || cleaned.length < MIN_INTERNAL_SECRET_LENGTH || isPlaceholderInternalSecret(cleaned)) {
    return '';
  }
  return cleaned;
}

/**
 * Validates that an internal secret is present, >= 32 characters, and not an
 * obvious placeholder value or prefix. Fails closed otherwise.
 */
function validateInternalSecret(secret) {
  const cleaned = normalizeValidInternalSecret(secret);
  if (!cleaned) {
    throw new CallingError(
      'Internal service authentication secret is missing, too short, or invalid.',
      {
        statusCode: 503,
        code: CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED,
      }
    );
  }
  return cleaned;
}

function getValidInternalSecrets({ secret, previousSecret } = {}) {
  const candidates = [secret, previousSecret];
  const valid = [];
  for (const raw of candidates) {
    const cleaned = normalizeValidInternalSecret(raw);
    if (cleaned && !valid.includes(cleaned)) {
      valid.push(cleaned);
    }
  }
  if (valid.length === 0) {
    throw new CallingError(
      'Internal service authentication secret is missing, too short, or invalid.',
      {
        statusCode: 503,
        code: CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED,
      }
    );
  }
  return valid;
}

function computeBodySha256Hex(rawBody = '') {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Canonical HMAC-SHA256 signing string (must remain byte-identical to Python internal_auth.py):
 *   <METHOD_UPPER>\n<REQUEST_PATH_WITH_OPTIONAL_QUERY>\n<EPOCH_SECONDS>\n<NONCE>\n<BODY_SHA256_LOWER_HEX>
 */
function computeCanonicalSigningString({
  method,
  path,
  timestamp,
  nonce,
  bodySha256Hex,
}) {
  return `${String(method || '').toUpperCase()}\n${String(path || '')}\n${String(timestamp)}\n${String(nonce)}\n${String(bodySha256Hex)}`;
}

function generateInternalNonce() {
  return `nonce_${crypto.randomBytes(16).toString('hex')}`;
}

function signInternalRequest({
  method,
  path,
  rawBody = '',
  secret,
  timestamp = Math.floor(Date.now() / 1000),
  nonce = generateInternalNonce(),
}) {
  const validSecret = validateInternalSecret(secret);
  const timestampStr = String(timestamp);
  const nonceStr = String(nonce);

  if (!TIMESTAMP_REGEX.test(timestampStr)) {
    throw new CallingError('Invalid internal auth timestamp.', {
      statusCode: 400,
      code: 'INVALID_INTERNAL_TIMESTAMP',
    });
  }
  if (!NONCE_REGEX.test(nonceStr)) {
    throw new CallingError('Invalid internal auth nonce format.', {
      statusCode: 400,
      code: 'INVALID_INTERNAL_NONCE',
    });
  }

  const bodySha256Hex = computeBodySha256Hex(rawBody);
  const canonicalString = computeCanonicalSigningString({
    method,
    path,
    timestamp: timestampStr,
    nonce: nonceStr,
    bodySha256Hex,
  });

  const signature = crypto
    .createHmac('sha256', validSecret)
    .update(canonicalString, 'utf8')
    .digest('hex');

  return {
    headers: {
      'X-Internal-Timestamp': timestampStr,
      'X-Internal-Nonce': nonceStr,
      'X-Internal-Signature': signature,
    },
    timestamp: timestampStr,
    nonce: nonceStr,
  };
}

/**
 * Constant-time verification helper (mirrors Python verification semantics).
 * Supports current + previous secret rotation when `previousSecret` or `validSecrets` is provided.
 */
function verifyInternalSignature({
  method,
  path,
  rawBody = '',
  headers = {},
  secret,
  previousSecret = '',
  validSecrets = null,
  maxSkewSeconds = 60,
  nowEpochSec = Math.floor(Date.now() / 1000),
}) {
  const effectiveSecrets =
    Array.isArray(validSecrets) && validSecrets.length > 0
      ? validSecrets
          .map((item) => normalizeValidInternalSecret(item))
          .filter(Boolean)
      : getValidInternalSecrets({ secret, previousSecret });

  if (effectiveSecrets.length === 0) {
    throw new CallingError(
      'Internal service authentication secret is missing, too short, or invalid.',
      {
        statusCode: 503,
        code: CALLING_COMPLIANCE_ERRORS.INTERNAL_AUTH_NOT_CONFIGURED,
      }
    );
  }

  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lowerHeaders[String(k).toLowerCase()] = v;
  }

  const ts = String(lowerHeaders['x-internal-timestamp'] || '').trim();
  const nonce = String(lowerHeaders['x-internal-nonce'] || '').trim();
  const sig = String(lowerHeaders['x-internal-signature'] || '').trim().toLowerCase();

  if (!ts || !nonce || !sig) {
    return { valid: false, code: 'MISSING_INTERNAL_SIGNATURE' };
  }
  if (!TIMESTAMP_REGEX.test(ts)) {
    return { valid: false, code: 'INVALID_INTERNAL_TIMESTAMP' };
  }
  if (!NONCE_REGEX.test(nonce)) {
    return { valid: false, code: 'INVALID_INTERNAL_NONCE' };
  }
  if (!HEX_SHA256_REGEX.test(sig)) {
    return { valid: false, code: 'INVALID_INTERNAL_SIGNATURE' };
  }

  const reqEpoch = Number(ts);
  if (Math.abs(nowEpochSec - reqEpoch) > maxSkewSeconds) {
    return { valid: false, code: 'EXPIRED_INTERNAL_TIMESTAMP' };
  }

  const canonical = computeCanonicalSigningString({
    method,
    path,
    timestamp: ts,
    nonce,
    bodySha256Hex: computeBodySha256Hex(rawBody),
  });

  const providedBuf = Buffer.from(sig, 'hex');
  let signatureMatched = false;

  for (const candidateSecret of effectiveSecrets) {
    const expected = crypto
      .createHmac('sha256', candidateSecret)
      .update(canonical, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    if (
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      signatureMatched = true;
    }
  }

  if (!signatureMatched) {
    return { valid: false, code: 'INVALID_INTERNAL_SIGNATURE' };
  }

  return { valid: true, timestamp: ts, nonce };
}

module.exports = {
  MIN_INTERNAL_SECRET_LENGTH,
  PLACEHOLDER_INTERNAL_SECRET,
  isPlaceholderInternalSecret,
  validateInternalSecret,
  getValidInternalSecrets,
  computeBodySha256Hex,
  computeCanonicalSigningString,
  generateInternalNonce,
  signInternalRequest,
  verifyInternalSignature,
};
