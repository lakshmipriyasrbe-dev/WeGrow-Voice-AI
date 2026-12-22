const { env, validateRequiredEnv } = require('./config/env');
const { connectDB, disconnectDB } = require('./config/db');
const { createApp } = require('./app');
const { syncBootstrapAdminPermissions } = require('./utils/seedAdmin');
const { probeMongoTransactionSupport } = require('./utils/mongoTransaction');
const { createRecoverySweeper } = require('./services/callingComplianceService');

async function startServer() {
  validateRequiredEnv();
  await connectDB();
  await syncBootstrapAdminPermissions();

  const txCapability = await probeMongoTransactionSupport();
  if (txCapability.supported) {
    console.log(
      `MongoDB transaction capability verified (${txCapability.topology}); Step 5C protected processing is ready.`
    );
  } else {
    console.warn(
      `[WARNING] MongoDB topology "${txCapability.topology}" (${txCapability.reason}) does not support transactions. Step 5C protected turn processing is unavailable and will fail closed with 503 TRANSACTIONS_UNSUPPORTED until MongoDB runs as a replica set or sharded cluster.`
    );
  }

  let recoverySweeper = null;
  if (txCapability.supported && env.RECOVERY_SWEEPER_ENABLED) {
    recoverySweeper = createRecoverySweeper({
      intervalMs: env.RECOVERY_SWEEPER_INTERVAL_MS,
      batchLimit: env.RECOVERY_SWEEPER_BATCH_LIMIT,
    });
    recoverySweeper.start();
    void recoverySweeper.runOnce();
  }

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    console.log(`WeGrow Voice AI backend listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  async function shutdown(signal) {
    console.log(`Received ${signal}. Shutting down gracefully...`);
    if (recoverySweeper) {
      recoverySweeper.stop();
    }
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch((err) => {
  console.error('Failed to start backend server:', err.message);
  process.exit(1);
});
