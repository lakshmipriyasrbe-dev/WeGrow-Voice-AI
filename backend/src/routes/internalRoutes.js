const express = require('express');
const { createInternalAuthMiddleware } = require('../middleware/internalAuthMiddleware');
const { processInternalCallEvent } = require('../services/telephonyEventService');
const { LIVE_CALLING_ENABLED, RECORDING_ENABLED } = require('../utils/callingCompliance');

const router = express.Router();

router.use(createInternalAuthMiddleware({ scope: 'internal_callback' }));

// Authenticated internal health/probe endpoint (Stage 1A foundation).
router.get('/health', (req, res) => {
  return res.status(200).json({
    status: 'ok',
    service: 'wegrow-voice-ai-backend',
    authenticated: true,
    mode: 'simulated',
    liveCallingEnabled: LIVE_CALLING_ENABLED,
    recordingEnabled: RECORDING_ENABLED,
    correlationId: req.internalAuth?.correlationId || null,
  });
});

// Stage 1A signed POST authentication probe for verifying exact raw-body HMAC & nonce protection.
router.post('/verify', (req, res) => {
  return res.status(200).json({
    authenticated: true,
    scope: req.internalAuth?.scope || 'internal_callback',
    rawBodySha256: req.internalAuth?.rawBodySha256 || null,
    correlationId: req.internalAuth?.correlationId || null,
    liveCallingEnabled: LIVE_CALLING_ENABLED,
    recordingEnabled: RECORDING_ENABLED,
  });
});

// Stage 2A transactional internal call-event ingestion endpoint (HMAC + nonce replay protected).
router.post('/call-events', async (req, res, next) => {
  try {
    const result = await processInternalCallEvent({
      payload: req.body,
      req,
      internalAuth: req.internalAuth || null,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
