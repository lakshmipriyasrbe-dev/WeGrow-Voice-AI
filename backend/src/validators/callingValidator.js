const { z } = require('zod');
const mongoose = require('mongoose');
const { CALL_EXECUTION_MODES } = require('../utils/callingCompliance');

const objectIdStringSchema = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val), { message: 'Invalid ObjectId identifier.' });

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8, 'idempotencyKey must be at least 8 characters.')
  .max(128, 'idempotencyKey cannot exceed 128 characters.');

const callingPolicyOverrideSchema = z
  .object({
    maxAttemptsPerCampaignLead: z.coerce.number().int().min(1).max(5).optional(),
    minAttemptCooldownMinutes: z.coerce.number().int().min(5).max(10080).optional(),
    maxCallsPerLeadPerDay: z.coerce.number().int().min(1).max(10).optional(),
  })
  .optional();

const complianceCheckInputSchema = z.object({
  campaignId: objectIdStringSchema,
  leadId: objectIdStringSchema,
  agentId: objectIdStringSchema,
  expectedAgentVersion: z.coerce.number().int().min(1).optional(),
  policy: callingPolicyOverrideSchema,
});

const enqueueCallSchema = z.object({
  campaignId: objectIdStringSchema,
  leadId: objectIdStringSchema,
  agentId: objectIdStringSchema,
  idempotencyKey: idempotencyKeySchema,
  maxAttempts: z.coerce.number().int().min(1).max(5).default(3),
  cooldownMinutes: z.coerce.number().int().min(5).max(10080).default(60),
  nextAttemptAt: z.coerce.date().optional(),
  policy: callingPolicyOverrideSchema,
});

const acquireLeaseSchema = z.object({
  campaignId: objectIdStringSchema.optional(),
  workerId: z.string().trim().min(2).max(100),
  leaseDurationMs: z.coerce.number().int().min(5000).max(300000).default(30000),
});

const SIMULATED_FAILURE_MODES = [
  'none',
  'busy',
  'no_answer',
  'rejected',
  'invalid_number',
  'network_error',
  'provider_timeout',
  'mid_call_disconnect',
];

const prepareDispatchSchema = z.object({
  callQueueId: objectIdStringSchema,
  leaseToken: z.string().trim().min(8).max(160),
  operationId: z.string().trim().min(4).max(160),
  fenceToken: z.coerce.number().int().min(1),
  dispatchIdempotencyKey: z.string().trim().min(8).max(160),
  mode: z.enum([...CALL_EXECUTION_MODES, 'live']).default('compliance_dry_run'),
  correlationId: z.string().trim().min(4).max(128).optional(),
  simulationFailureMode: z.enum(SIMULATED_FAILURE_MODES).default('none'),
  terminateAfterSimulatedGreeting: z.boolean().default(true),
  policy: callingPolicyOverrideSchema,
});

const processConversationTurnSchema = z
  .object({
    turnId: z
      .string()
      .trim()
      .min(4, 'turnId must be at least 4 characters.')
      .max(120, 'turnId cannot exceed 120 characters.'),
    studentMessage: z
      .string()
      .trim()
      .min(1, 'studentMessage is required.')
      .max(2000, 'studentMessage cannot exceed 2000 characters.'),
    language: z.enum(['ta', 'en', 'ta-en']).optional(),
  })
  .strict();

const REQUEST_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,79}$/;
const VOICE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$/;
const ALLOWED_SAMPLE_RATES_SET = new Set([8000, 16000, 22050, 24000, 44100, 48000]);

const sampleRateFieldSchema = z.coerce
  .number()
  .int('sampleRate must be an integer.')
  .refine((val) => ALLOWED_SAMPLE_RATES_SET.has(val), {
    message: 'sampleRate must be one of 8000, 16000, 22050, 24000, 44100, 48000.',
  });

const channelsFieldSchema = z.coerce
  .number()
  .int('channels must be an integer.')
  .refine((val) => val === 1 || val === 2, {
    message: 'channels must be 1 or 2.',
  });

const processSpeechTurnFieldsSchema = z
  .object({
    turnId: z
      .string()
      .trim()
      .min(4, 'turnId must be at least 4 characters.')
      .max(120, 'turnId cannot exceed 120 characters.'),
    requestId: z
      .string()
      .trim()
      .regex(REQUEST_ID_REGEX, 'requestId must match ^[A-Za-z0-9][A-Za-z0-9_.:-]{2,79}$.')
      .optional(),
    audioFormat: z.enum(['wav', 'pcm16', 'ogg']),
    sampleRate: sampleRateFieldSchema,
    channels: channelsFieldSchema.default(1),
    languageHint: z.enum(['ta', 'en', 'ta-en', 'mixed', 'unknown']).optional(),
    language: z.enum(['ta', 'en', 'ta-en']).optional(),
    outputAudioFormat: z.enum(['wav', 'pcm16', 'ogg']).default('wav'),
    outputSampleRate: sampleRateFieldSchema.default(16000),
    outputChannels: channelsFieldSchema.default(1),
    voiceId: z
      .string()
      .trim()
      .regex(VOICE_ID_REGEX, 'voiceId must match ^[A-Za-z0-9][A-Za-z0-9_.:-]{1,63}$.')
      .default('default'),
    speakingRate: z.coerce.number().finite().min(0.5).max(2.0).default(1.0),
    mockScenario: z.string().trim().min(1).max(64).optional(),
    ttsMockScenario: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const listConversationTurnsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  afterSequence: z.coerce.number().int().min(0).default(0),
});

const scheduleRetrySchema = z.object({
  callQueueId: objectIdStringSchema,
  failureCode: z.string().trim().min(2).max(80),
  failureReason: z.string().trim().max(300).default(''),
  retryDelayMinutes: z.coerce.number().int().min(5).max(10080).optional(),
});

const recoverLeasesSchema = z.object({
  campaignId: objectIdStringSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

module.exports = {
  complianceCheckInputSchema,
  enqueueCallSchema,
  acquireLeaseSchema,
  prepareDispatchSchema,
  scheduleRetrySchema,
  recoverLeasesSchema,
  processConversationTurnSchema,
  processSpeechTurnFieldsSchema,
  listConversationTurnsQuerySchema,
};
