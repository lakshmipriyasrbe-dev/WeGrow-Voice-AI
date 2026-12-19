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
  INTERNAL_SERVICE_TIMEOUT_MS: parsePositiveInt(process.env.INTERNAL_SERVICE_TIMEOUT_MS, 5000),
  INTERNAL_SPEECH_TURN_TIMEOUT_MS: parsePositiveInt(
    process.env.INTERNAL_SPEECH_TURN_TIMEOUT_MS,
    15000
  ),
  INTERNAL_AUTH_MAX_SKEW_SECONDS: parsePositiveInt(process.env.INTERNAL_AUTH_MAX_SKEW_SECONDS, 60),
};

function validateRequiredEnv() {
  if (!env.JWT_SECRET || env.JWT_SECRET.length < 16) {
    throw new Error('JWT_SECRET must be set and at least 16 characters long.');
  }
  if (!env.CSRF_SECRET || env.CSRF_SECRET.length < 16) {
    throw new Error('CSRF_SECRET must be set and at least 16 characters long.');
  }
}

module.exports = { env, validateRequiredEnv };
