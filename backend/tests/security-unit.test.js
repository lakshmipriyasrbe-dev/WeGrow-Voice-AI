const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-minimum-32-chars';
process.env.CSRF_SECRET = process.env.CSRF_SECRET || 'test-csrf-secret-key-minimum-32-chars';

const { assertTestDatabase, extractDatabaseName } = require('../src/config/db');
const { validatePasswordStrength, hashPassword, verifyPassword } = require('../src/utils/password');
const { createCsrfSessionId, signCsrfToken, verifyCsrfToken } = require('../src/utils/csrf');
const { buildBaseCookieOptions } = require('../src/utils/cookies');

test('Test DB safety check rejects development and production database URIs', () => {
  assert.equal(extractDatabaseName('mongodb://localhost:27017/wegrow_voice_ai'), 'wegrow_voice_ai');
  assert.throws(() => assertTestDatabase('mongodb://localhost:27017/wegrow_voice_ai'), /refusing to run tests/);
  assert.throws(() => assertTestDatabase('mongodb://localhost:27017/wegrow_voice_ai_prod'), /refusing to run tests/);
  assert.throws(() => assertTestDatabase('mongodb://localhost:27017/'), /refusing to run tests/);

  assert.doesNotThrow(() =>
    assertTestDatabase('mongodb://localhost:27017/wegrow_voice_ai_test?retryWrites=true')
  );
});

test('Password policy enforces 12-128 chars, allows passphrases/spaces, and rejects compromised passwords', () => {
  assert.equal(validatePasswordStrength('short12345').valid, false);
  assert.equal(validatePasswordStrength('a'.repeat(129)).valid, false);
  assert.equal(validatePasswordStrength('            ').valid, false);
  assert.equal(validatePasswordStrength('password1234').valid, false);
  assert.equal(validatePasswordStrength('123456789012').valid, false);
  assert.equal(validatePasswordStrength('aaaaaaaaaaaa').valid, false);
  assert.equal(
    validatePasswordStrength('my admin@wegrow secret', { email: 'admin@wegrow.local' }).valid,
    false
  );

  // Lowercase passphrase with spaces and no digits/symbols must be accepted
  assert.equal(validatePasswordStrength('purple mango river cloud').valid, true);
  assert.equal(validatePasswordStrength('chennai campus morning breeze').valid, true);
});

test('bcryptjs hashing verifies valid passphrase and rejects mismatch', async () => {
  const passphrase = 'green banyan tree shade';
  const hash = await hashPassword(passphrase);
  assert.notEqual(hash, passphrase);
  assert.equal(await verifyPassword(passphrase, hash), true);
  assert.equal(await verifyPassword('wrong passphrase value', hash), false);
});

test('Signed session-bound CSRF token rejects tampering and session mismatch', () => {
  const sid1 = createCsrfSessionId();
  const sid2 = createCsrfSessionId();
  const token = signCsrfToken(sid1, 'user123:jti456');

  assert.equal(
    verifyCsrfToken({ token, csrfSessionId: sid1, expectedAuthBinding: 'user123:jti456' }),
    true
  );

  // Wrong CSRF session cookie
  assert.equal(
    verifyCsrfToken({ token, csrfSessionId: sid2, expectedAuthBinding: 'user123:jti456' }),
    false
  );

  // Wrong auth session binding (e.g. token from anon reused after login or another user)
  assert.equal(
    verifyCsrfToken({ token, csrfSessionId: sid1, expectedAuthBinding: 'anon' }),
    false
  );

  // Tampered signature
  const tampered = token.slice(0, -4) + (token.endsWith('aaaa') ? 'bbbb' : 'aaaa');
  assert.equal(
    verifyCsrfToken({ token: tampered, csrfSessionId: sid1, expectedAuthBinding: 'user123:jti456' }),
    false
  );
});

test('Cookie configuration defaults to HttpOnly SameSite=Lax and supports configurable options', () => {
  const opts = buildBaseCookieOptions();
  assert.equal(opts.httpOnly, true);
  assert.equal(opts.sameSite, 'lax');
  assert.equal(typeof opts.secure, 'boolean');
});

test('SameSite=None automatically enforces Secure=true even when COOKIE_SECURE=false', () => {
  const backendDir = path.resolve(__dirname, '..');
  const script = `
    const { buildBaseCookieOptions } = require('./src/utils/cookies');
    const { env } = require('./src/config/env');
    console.log(JSON.stringify({ envSameSite: env.COOKIE_SAME_SITE, envSecure: env.COOKIE_SECURE, cookieOpts: buildBaseCookieOptions() }));
  `;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: backendDir,
    env: {
      ...process.env,
      NODE_ENV: 'development',
      COOKIE_SAME_SITE: 'none',
      COOKIE_SECURE: 'false',
    },
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(parsed.envSameSite, 'none');
  assert.equal(parsed.envSecure, true);
  assert.equal(parsed.cookieOpts.sameSite, 'none');
  assert.equal(parsed.cookieOpts.secure, true);
  assert.equal(parsed.cookieOpts.httpOnly, true);
});
