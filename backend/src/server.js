const { env, validateRequiredEnv } = require('./config/env');
const { connectDB, disconnectDB } = require('./config/db');
const { createApp } = require('./app');

async function startServer() {
  validateRequiredEnv();
  await connectDB();

  const app = createApp();
  const server = app.listen(env.PORT, () => {
    console.log(`WeGrow Voice AI backend listening on port ${env.PORT} (${env.NODE_ENV})`);
  });

  async function shutdown(signal) {
    console.log(`Received ${signal}. Shutting down gracefully...`);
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
