const mongoose = require('mongoose');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const { env } = require('./config/env');
const { probeMongoTransactionSupport } = require('./utils/mongoTransaction');
const { validateOrigin } = require('./middleware/csrfMiddleware');
const { notFoundHandler, errorHandler } = require('./middleware/errorMiddleware');
const createAuthRouter = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const auditLogRoutes = require('./routes/auditLogRoutes');
const dashboardRoutes = require('./routes/dashboardRoutes');
const leadRoutes = require('./routes/leadRoutes');
const campaignRoutes = require('./routes/campaignRoutes');
const knowledgeRoutes = require('./routes/knowledgeRoutes');
const agentRoutes = require('./routes/agentRoutes');
const callingRoutes = require('./routes/callingRoutes');
const reportRoutes = require('./routes/reportRoutes');
const internalRoutes = require('./routes/internalRoutes');

function createApp({ enableLoginRateLimit = true } = {}) {
  const app = express();

  app.use(helmet());
  app.use(validateOrigin);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || env.CORS_ORIGINS.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      credentials: true,
    })
  );

  // Scoped raw-body capture for /api/internal/* so HMAC-SHA256 verifies exact raw wire bytes
  // before JSON parsing, leaving existing /api/* routes' express.json behavior completely unchanged.
  app.use('/api/internal', express.raw({ type: () => true, limit: '1mb' }), internalRoutes);

  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  app.get('/api/health', async (req, res) => {
    const txCapability = await probeMongoTransactionSupport();
    const databaseConnected = mongoose.connection.readyState === 1;
    const step5cScope = req.query && req.query.scope === 'step5c';
    const isHealthyForRequest = databaseConnected && (!step5cScope || txCapability.supported);

    return res.status(isHealthyForRequest ? 200 : 503).json({
      status: isHealthyForRequest ? 'ok' : 'unavailable',
      service: 'wegrow-voice-ai-backend',
      capabilities: {
        databaseConnected,
        transactionsSupported: txCapability.supported,
        step5cProtectedProcessingReady: txCapability.supported,
        mongodbTopology: txCapability.topology,
      },
      readiness: {
        overall: databaseConnected ? 'ready' : 'unavailable',
        step5cProtectedProcessing: txCapability.supported ? 'ready' : 'unavailable',
        ...(txCapability.supported ? {} : { step5cReasonCode: 'TRANSACTIONS_UNSUPPORTED' }),
      },
    });
  });

  app.use('/api/auth', createAuthRouter({ enableRateLimit: enableLoginRateLimit }));
  app.use('/api/users', userRoutes);
  app.use('/api/audit-logs', auditLogRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/leads', leadRoutes);
  app.use('/api/campaigns', campaignRoutes);
  app.use('/api/knowledge', knowledgeRoutes);
  app.use('/api/agents', agentRoutes);
  app.use('/api/calls', callingRoutes);
  app.use('/api/reports', reportRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
