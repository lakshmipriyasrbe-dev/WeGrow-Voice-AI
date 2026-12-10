const mongoose = require('mongoose');
const { env } = require('./env');

const EXPECTED_TEST_DB_NAME = 'wegrow_voice_ai_test';

function extractDatabaseName(mongoUri) {
  const withoutQuery = String(mongoUri || '').split('?')[0];
  const segments = withoutQuery.split('/');
  return segments[segments.length - 1] || '';
}

function assertTestDatabase(mongoUri) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('Test database safety check failed: NODE_ENV must be "test".');
  }
  const dbName = extractDatabaseName(mongoUri);
  if (dbName !== EXPECTED_TEST_DB_NAME) {
    throw new Error(
      `Test database safety check failed: refusing to run tests against "${dbName || 'unknown'}". Expected "${EXPECTED_TEST_DB_NAME}".`
    );
  }
}

async function connectDB(uriOverride) {
  const isTest = process.env.NODE_ENV === 'test';
  const targetUri = uriOverride || (isTest ? env.MONGODB_TEST_URI : env.MONGODB_URI);
  if (isTest) {
    assertTestDatabase(targetUri);
  }
  await mongoose.connect(targetUri);
  return mongoose.connection;
}

async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

module.exports = {
  connectDB,
  disconnectDB,
  extractDatabaseName,
  assertTestDatabase,
  EXPECTED_TEST_DB_NAME,
};
