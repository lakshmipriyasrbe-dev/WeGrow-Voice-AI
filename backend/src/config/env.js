const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function parseBoolean(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOrigins(raw) {
  return String(raw || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function normalizeSameSite(value) {
  const normalized = String(value || 'lax').toLowerCase();
  if (['lax', 'strict', 'none'].includes(normalized)) {
    return normalized;
  }
  throw new Error(`Invalid COOKIE_SAME_SITE value: "${value}". Allowed: lax, strict, none.`);
}

function validateInternalCallEventsCallbackUrl(rawUrl, { required = false } = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    if (required) {
      throw new Error(
        'INTERNAL_CALL_EVENTS_CALLBACK_URL must be explicitly configured for async webhook callbacks.'
      );
    }
    return '';
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid INTERNAL_CALL_EVENTS_CALLBACK_URL: "${trimmed}". Must be a valid URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid INTERNAL_CALL_EVENTS_CALLBACK_URL protocol "${parsed.protocol}". Allowed: http, https.`
    );
  }
  if (NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    throw new Error('INTERNAL_CALL_EVENTS_CALLBACK_URL must use https:// in production.');
  }

  return trimmed.replace(/\/+$/, '');
}

function normalizeTopologyMode(value) {
  const normalized = String(value || 'multi_instance_unproven').trim().toLowerCase();
  if (normalized === 'single_instance' || normalized === 'multi_instance_unproven') {
    return normalized;
  }
  throw new Error(
    `Invalid AI_ENGINE_TOPOLOGY_MODE value: "${value}". Allowed: single_instance, multi_instance_unproven.`
  );
}

function validateTerminationClaimLeaseMs(claimLeaseMs, httpTimeoutMs) {
  const minRequired = 2 * httpTimeoutMs + 5000;
  if (!Number.isFinite(claimLeaseMs) || claimLeaseMs < minRequired) {
    throw new Error(
      `TERMINATION_CLAIM_LEASE_MS (${claimLeaseMs}) must be >= 2 * INTERNAL_SERVICE_TIMEOUT_MS + 5000 (${minRequired}ms).`
    );
  }
  return claimLeaseMs;
}

const NODE_ENV = process.env.NODE_ENV || 'development';
const COOKIE_SAME_SITE = normalizeSameSite(process.env.COOKIE_SAME_SITE);
const COOKIE_SECURE =
  COOKIE_SAME_SITE === 'none'
    ? true
    : NODE_ENV === 'production'
      ? true
      : parseBoolean(process.env.COOKIE_SECURE, false);

const env = {
  NODE_ENV,
  PORT: parsePositiveInt(process.env.PORT, 5000),
  MONGODB_URI: process.env.MONGODB_URI || 'mongodb://localhost:27017/wegrow_voice_ai',
  MONGODB_TEST_URI: process.env.MONGODB_TEST_URI || 'mongodb://localhost:27017/wegrow_voice_ai_test',

  JWT_SECRET: process.env.JWT_SECRET || '',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '8h',
  CSRF_SECRET: process.env.CSRF_SECRET || '',
  BCRYPT_SALT_ROUNDS: parsePositiveInt(process.env.BCRYPT_SALT_ROUNDS, 12),

  AUTH_COOKIE_NAME: process.env.AUTH_COOKIE_NAME || 'wg_auth',
  CSRF_COOKIE_NAME: process.env.CSRF_COOKIE_NAME || 'wg_csrf_sid',
  COOKIE_SAME_SITE,
  COOKIE_SECURE,
  COOKIE_DOMAIN: process.env.COOKIE_DOMAIN ? process.env.COOKIE_DOMAIN.trim() : undefined,

  LOGIN_RATE_LIMIT_WINDOW_MS: parsePositiveInt(process.env.LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  LOGIN_RATE_LIMIT_MAX: parsePositiveInt(process.env.LOGIN_RATE_LIMIT_MAX, 10),

  CORS_ORIGINS: parseOrigins(process.env.CORS_ORIGIN),

  INITIAL_ADMIN_NAME: process.env.INITIAL_ADMIN_NAME || 'WeGrow Admin',
  INITIAL_ADMIN_EMAIL: process.env.INITIAL_ADMIN_EMAIL || '',
  INITIAL_ADMIN_PASSWORD: process.env.INITIAL_ADMIN_PASSWORD || '',

  UPLOAD_DIR: path.resolve(__dirname, '../../', process.env.UPLOAD_DIR || './uploads'),
  MAX_UPLOAD_SIZE_MB: parsePositiveInt(process.env.MAX_UPLOAD_SIZE_MB, 10),
  MAX_IMPORT_ROWS: parsePositiveInt(process.env.MAX_IMPORT_ROWS, 5000),
  IMPORT_PREVIEW_TTL_MINUTES: parsePositiveInt(process.env.IMPORT_PREVIEW_TTL_MINUTES, 60),
  TEMP_UPLOAD_RETENTION_HOURS: parsePositiveInt(process.env.TEMP_UPLOAD_RETENTION_HOURS, 24),

  FASTAPI_BASE_URL: String(process.env.FASTAPI_BASE_URL || 'http://localhost:8000')
    .trim()
    .replace(/\/+$/, ''),
  INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET || '',
  INTERNAL_SERVICE_PREVIOUS_SECRET: process.env.INTERNAL_SERVICE_PREVIOUS_SECRET || '',
  INTERNAL_SERVICE_TIMEOUT_MS: parsePositiveInt(process.env.INTERNAL_SERVICE_TIMEOUT_MS, 5000),
  INTERNAL_SPEECH_TURN_TIMEOUT_MS: parsePositiveInt(
    process.env.INTERNAL_SPEECH_TURN_TIMEOUT_MS,
    15000
  ),
  INTERNAL_AUTH_MAX_SKEW_SECONDS: parsePositiveInt(process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS, 60),
  INTERNAL_CALL_EVENTS_CALLBACK_URL: validateInternalCallEventsCallbackUrl(
    process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL,
    { required: false }
  ),

  AI_ENGINE_TOPOLOGY_MODE: normalizeTopologyMode(process.env.AI_ENGINE_TOPOLOGY_MODE),
  RECOVERY_SWEEPER_ENABLED:
    NODE_ENV === 'test'
      ? false
      : parseBoolean(process.env.RECOVERY_SWEEPER_ENABLED, false),
  RECOVERY_SWEEPER_INTERVAL_MS: parsePositiveInt(process.env.RECOVERY_SWEEPER_INTERVAL_MS, 30000),
  RECOVERY_SWEEPER_BATCH_LIMIT: parsePositiveInt(process.env.RECOVERY_SWEEPER_BATCH_LIMIT, 25),
  TERMINATION_CLAIM_LEASE_MS: validateTerminationClaimLeaseMs(
    parsePositiveInt(process.env.TERMINATION_CLAIM_LEASE_MS, 30000),
    parsePositiveInt(process.env.INTERNAL_SERVICE_TIMEOUT_MS, 5000)
  ),
  PROVIDER_TERMINATION_MAX_ATTEMPTS: parsePositiveInt(
    process.env.PROVIDER_TERMINATION_MAX_ATTEMPTS,
    5
  ),
  PROVIDER_TERMINATION_BASE_BACKOFF_MS: parsePositiveInt(
    process.env.PROVIDER_TERMINATION_BASE_BACKOFF_MS,
    5000
  ),
  PROVIDER_TERMINATION_MAX_BACKOFF_MS: parsePositiveInt(
    process.env.PROVIDER_TERMINATION_MAX_BACKOFF_MS,
    300000
  ),
};

function getTerminationRecoveryConfig() {
  const httpTimeoutMs = parsePositiveInt(
    process.env.INTERNAL_SERVICE_TIMEOUT_MS,
    env.INTERNAL_SERVICE_TIMEOUT_MS
  );
  const claimLeaseMs = validateTerminationClaimLeaseMs(
    parsePositiveInt(process.env.TERMINATION_CLAIM_LEASE_MS, env.TERMINATION_CLAIM_LEASE_MS),
    httpTimeoutMs
  );
  const topologyMode = normalizeTopologyMode(
    process.env.AI_ENGINE_TOPOLOGY_MODE || env.AI_ENGINE_TOPOLOGY_MODE
  );
  return {
    topologyMode,
    httpTimeoutMs,
    claimLeaseMs,
    maxAttempts: parsePositiveInt(
      process.env.PROVIDER_TERMINATION_MAX_ATTEMPTS,
      env.PROVIDER_TERMINATION_MAX_ATTEMPTS
    ),
    baseBackoffMs: parsePositiveInt(
      process.env.PROVIDER_TERMINATION_BASE_BACKOFF_MS,
      env.PROVIDER_TERMINATION_BASE_BACKOFF_MS
    ),
    maxBackoffMs: parsePositiveInt(
      process.env.PROVIDER_TERMINATION_MAX_BACKOFF_MS,
      env.PROVIDER_TERMINATION_MAX_BACKOFF_MS
    ),
    sweeperBatchLimit: parsePositiveInt(
      process.env.RECOVERY_SWEEPER_BATCH_LIMIT,
      env.RECOVERY_SWEEPER_BATCH_LIMIT
    ),
  };
}

function getRequiredInternalCallEventsCallbackUrl(overrideUrl = undefined) {
  const candidate =
    overrideUrl !== undefined
      ? overrideUrl
      : process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL || env.INTERNAL_CALL_EVENTS_CALLBACK_URL;
  return validateInternalCallEventsCallbackUrl(candidate, { required: true });
}

function validateRequiredEnv() {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) {
    throw new Error('JWT_SECRET must be set and at least 16 characters long.');
  }
  if (!env.CSRF_SECRET || env.CSRF_SECRET.length < 16) {
    throw new Error('CSRF_SECRET must be set and at least 16 characters long.');
  }
  if (process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL) {
    validateInternalCallEventsCallbackUrl(process.env.INTERNAL_CALL_EVENTS_CALLBACK_URL, {
      required: true,
    });
  }
  getTerminationRecoveryConfig();
}

module.exports = {
  env,
  validateRequiredEnv,
  validateInternalCallEventsCallbackUrl,
  getRequiredInternalCallEventsCallbackUrl,
  getTerminationRecoveryConfig,
  normalizeTopologyMode,
  validateTerminationClaimLeaseMs,
};
