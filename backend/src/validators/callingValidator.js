const { z } = require('zod');
const mongoose = require('mongoose');
const { CALL_EXECUTION_MODES } = require('../utils/callingCompliance');
const CallSession = require('../models/CallSession');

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
  dispatchMode: z.enum(['sync_legacy', 'async_webhook']).default('sync_legacy'),
  callbackUrl: z.string().trim().max(500).optional(),
  correlationId: z.string().trim().min(4).max(128).optional(),
  simulationFailureMode: z.enum(SIMULATED_FAILURE_MODES).default('none'),
  terminateAfterSimulatedGreeting: z.boolean().default(true),
  policy: callingPolicyOverrideSchema,
});

const dispatchNextQueueSchema = z.object({
  campaignId: objectIdStringSchema.optional(),
  workerId: z.string().trim().min(2).max(100),
  leaseDurationMs: z.coerce.number().int().min(5000).max(300000).default(30000),
  dispatchIdempotencyKey: idempotencyKeySchema,
  mode: z.enum([...CALL_EXECUTION_MODES, 'live']).default('simulated_fastapi'),
  callbackUrl: z.string().trim().max(500).optional(),
  correlationId: z.string().trim().min(4).max(128).optional(),
  simulationFailureMode: z.enum(SIMULATED_FAILURE_MODES).default('none'),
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

const runRecoverySchema = z
  .object({
    campaignId: objectIdStringSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    includeExhausted: z.boolean().default(false),
  })
  .strict();

const recoverStaleCallsSchema = z
  .object({
    campaignId: objectIdStringSchema.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

const cancelCallSessionSchema = z
  .object({
    reason: z.string().trim().max(300).optional().default(''),
  })
  .strict();

const updateCallFollowUpSchema = z
  .object({
    followUpStatus: z.enum(CallSession.FOLLOW_UP_STATUSES),
    followUpNotes: z.string().trim().max(600).optional(),
  })
  .strict();

const optionalQueryBooleanSchema = z.preprocess((val) => {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  const lowered = String(val).trim().toLowerCase();
  if (lowered === 'true') return true;
  if (lowered === 'false') return false;
  return val;
}, z.boolean().optional());

const listCallsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    campaignId: objectIdStringSchema.optional(),
    leadId: objectIdStringSchema.optional(),
    agentId: objectIdStringSchema.optional(),
    status: z.enum(CallSession.CALL_SESSION_STATUSES).optional(),
    telephonyState: z.enum(CallSession.TELEPHONY_STATES).optional(),
    followUpStatus: z.enum(CallSession.FOLLOW_UP_STATUSES).optional(),
    requiresHumanHandover: optionalQueryBooleanSchema,
    optOutDetected: optionalQueryBooleanSchema,
    dateFrom: z.coerce.date().optional(),
    dateTo: z.coerce.date().optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict()
  .refine(
    (data) => !data.dateFrom || !data.dateTo || data.dateFrom.getTime() <= data.dateTo.getTime(),
    {
      message: 'dateFrom must be earlier than or equal to dateTo.',
      path: ['dateFrom'],
    }
  );

module.exports = {
  complianceCheckInputSchema,
  enqueueCallSchema,
  acquireLeaseSchema,
  prepareDispatchSchema,
  dispatchNextQueueSchema,
  scheduleRetrySchema,
  recoverLeasesSchema,
  runRecoverySchema,
  recoverStaleCallsSchema,
  cancelCallSessionSchema,
  updateCallFollowUpSchema,
  listCallsQuerySchema,
  processConversationTurnSchema,
  processSpeechTurnFieldsSchema,
  listConversationTurnsQuerySchema,
};
