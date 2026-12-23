const crypto = require('crypto');
const { z } = require('zod');
const { env } = require('../config/env');
const { signInternalRequest } = require('../utils/internalServiceAuth');
const { redactPiiFromText, sanitizeCallingLogDetails, safeCallingLogger } = require('../utils/callingPrivacy');
const CallSession = require('../models/CallSession');
const { CallingError, CALLING_COMPLIANCE_ERRORS } = require('../utils/callingCompliance');
const {
  MAX_AUDIO_BASE64_LENGTH,
  MAX_TTS_DURATION_MS,
  validateAudioBuffer,
} = require('../utils/audioPreflight');

const EXECUTE_PATH = '/internal/v1/calls/execute';
const HEALTH_PATH = '/internal/v1/health';
const getTurnPath = (callSessionId) => `/internal/v1/calls/${encodeURIComponent(callSessionId)}/turns`;
const getSpeechTurnPath = (callSessionId) =>
  `/internal/v1/calls/${encodeURIComponent(callSessionId)}/speech-turns`;
const getTerminatePath = (callSessionId) =>
  `/internal/v1/calls/${encodeURIComponent(callSessionId)}/terminate`;
const getStatusPath = (providerCallId) =>
  `/internal/v1/calls/${encodeURIComponent(providerCallId)}/status`;
const getStatusBySessionPath = (callSessionId) =>
  `/internal/v1/calls/by-session/${encodeURIComponent(callSessionId)}/status`;
const DEFAULT_MAX_INTERNAL_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
const BRIDGE_LIFECYCLE_STATES = [...CallSession.TELEPHONY_STATES, 'terminated'];

const telephonyEventSchema = z.object({
  eventId: z.string(),
  sequenceNumber: z.number().int().min(1),
  providerName: z.string(),
  mode: z.literal('simulated'),
  providerCallId: z.string(),
  callSessionId: z.string(),
  eventType: z.string(),
  lifecycleState: z.string(),
  failureCode: z.string().nullable().optional(),
  failureReason: z.string().nullable().optional(),
  timestamp: z.string(),
});

const placeholderTurnSchema = z.object({
  turnIndex: z.number().int().min(1),
  eventType: z.string(),
  language: z.enum(['ta', 'en', 'ta-en']),
  isSimulated: z.literal(true),
  placeholderConversation: z.literal(true),
  llmUsed: z.literal(false),
  sttUsed: z.literal(false),
  ttsUsed: z.literal(false),
  referencedKnowledgeIds: z.array(z.string()),
  placeholderOutput: z.string(),
  timestamp: z.string(),
});

const internalExecutionResultSchema = z.object({
  idempotencyKey: z.string(),
  idempotentReplay: z.boolean(),
  correlationId: z.string(),
  callSessionId: z.string(),
  callQueueId: z.string(),
  campaignId: z.string(),
  leadId: z.string(),
  agentId: z.string(),
  agentVersion: z.number().int().min(1),
  language: z.enum(['ta', 'en', 'ta-en']),
  mode: z.literal('simulated'),
  dispatchMode: z.enum(['sync_legacy', 'async_webhook']).optional(),
  engineProcessInstanceId: z.string().optional(),
  engineStartedAt: z.string().nullable().optional(),
  sequenceNumber: z.number().int().min(1).optional(),
  existingCallReused: z.boolean().optional(),
  callbackDelivered: z.boolean().nullable().optional(),
  isSimulated: z.literal(true),
  placeholderConversation: z.literal(true),
  liveCallingEnabled: z.literal(false),
  recordingEnabled: z.literal(false),
  llmUsed: z.literal(false),
  sttUsed: z.literal(false),
  ttsUsed: z.literal(false),
  providerCallId: z.string(),
  lifecycleState: z.enum(BRIDGE_LIFECYCLE_STATES),
  maskedMobile: z.string(),
  approvedKnowledgeCount: z.number().int().min(1),
  telephonyEvents: z.array(telephonyEventSchema),
  conversationTurns: z.array(placeholderTurnSchema),
  failureCode: z.string().nullable().optional(),
  failureReason: z.string().nullable().optional(),
  createdAt: z.string(),
  endedAt: z.string().nullable().optional(),
});

const internalCallStatusResultSchema = z.object({
  providerName: z.string(),
  providerCallId: z.string(),
  callSessionId: z.string(),
  engineProcessInstanceId: z.string(),
  engineStartedAt: z.string(),
  mode: z.literal('simulated'),
  lifecycleState: z.enum(BRIDGE_LIFECYCLE_STATES),
  lastSequenceNumber: z.number().int().min(1),
  failureCode: z.string().nullable().optional(),
  failureReason: z.string().nullable().optional(),
  durationSeconds: z.number().int().min(0).nullable().optional(),
  hangupCause: z.string().nullable().optional(),
  startedAt: z.string(),
  endedAt: z.string().nullable().optional(),
});

const internalHealthResultSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  mode: z.literal('simulated'),
  authenticated: z.literal(true),
  engineProcessInstanceId: z.string().optional(),
  engineStartedAt: z.string().nullable().optional(),
  correlationId: z.string().nullable().optional(),
  featureFlags: z.record(z.any()),
});

const conversationOutcomeSummarySchema = z.object({
  interestLevel: z.enum(['high', 'medium', 'low', 'none', 'unknown']),
  interestedCourseIds: z.array(z.string()),
  studentQualification: z.string().nullable().optional(),
  preferredBatchOrMode: z.string().nullable().optional(),
  callbackRequested: z.boolean(),
  optOutDetected: z.boolean(),
  ambiguousRefusal: z.boolean(),
  requiresHumanHandover: z.boolean(),
  summaryNotes: z.string(),
});

const internalConversationTurnResultSchema = z.object({
  correlationId: z.string(),
  callSessionId: z.string(),
  executionMode: z.literal('simulated'),
  isSimulated: z.literal(true),
  liveCallingEnabled: z.literal(false),
  recordingEnabled: z.literal(false),
  llmEnabled: z.boolean(),
  turnId: z.string(),
  turnIndex: z.number().int().min(1),
  assistantMessage: z.string().min(1),
  detectedLanguage: z.enum(['en', 'ta', 'ta-en', 'mixed']),
  conversationStage: z.enum([
    'greeting',
    'qualification_discovery',
    'course_guidance',
    'faq_objection_handling',
    'closing',
    'handover',
    'opted_out',
  ]),
  citedKnowledgeIds: z.array(z.string()),
  optOutDetected: z.boolean(),
  optOutConfidence: z.enum(['none', 'explicit', 'ambiguous']),
  optOutReason: z.string().nullable().optional(),
  ambiguousRefusal: z.boolean(),
  requiresHumanHandover: z.boolean(),
  handoverReason: z.string().nullable().optional(),
  safetyFlags: z.array(z.string()),
  outcomeSummary: conversationOutcomeSummarySchema.nullable().optional(),
  tokenUsage: z.object({
    inputTokens: z.number().int().min(0).nullable().optional(),
    cachedInputTokens: z.number().int().min(0).nullable().optional(),
    outputTokens: z.number().int().min(0).nullable().optional(),
    totalTokens: z.number().int().min(0).nullable().optional(),
    usageAvailable: z.boolean().optional(),
  }),
  providerMeta: z.object({
    provider: z.enum(['mock', 'openai']),
    model: z.string(),
    usedFallback: z.boolean(),
    latencyMs: z.number().min(0).nullable().optional(),
    estimatedCostUsd: z.number().min(0).nullable().optional(),
    estimatedCostInr: z.number().min(0).nullable().optional(),
  }),
});

const internalSpeechTurnResultSchema = z
  .object({
    correlationId: z.string(),
    callSessionId: z.string(),
    executionMode: z.literal('simulated'),
    isSimulated: z.literal(true),
    liveCallingEnabled: z.literal(false),
    recordingEnabled: z.literal(false),
    sttEnabled: z.literal(false),
    ttsEnabled: z.literal(false),
    llmEnabled: z.literal(false),
    turnId: z.string(),
    turnIndex: z.number().int().min(1),
    stt: z
      .object({
        requestId: z.string(),
        provider: z.string(),
        status: z.enum(['success', 'no_speech', 'low_confidence', 'partial']),
        detectedLanguage: z.enum(['ta', 'en', 'ta-en', 'mixed', 'unknown']),
        confidence: z.number().min(0).max(1).nullable().optional(),
        transcript: z.string().min(1).max(2000),
        transcriptLength: z.number().int().min(1).max(2000),
        inputAudioBytes: z.number().int().min(1),
        inputAudioSha256: z.string().length(64),
        inputDurationMs: z.number().int().min(0).nullable().optional(),
        durationValidated: z.boolean(),
        isFinal: z.boolean(),
      })
      .strict(),
    assistantMessage: z.string().min(1).max(2000),
    detectedLanguage: z.enum(['en', 'ta', 'ta-en', 'mixed']),
    conversationStage: z.enum([
      'greeting',
      'qualification_discovery',
      'course_guidance',
      'faq_objection_handling',
      'closing',
      'handover',
      'opted_out',
    ]),
    citedKnowledgeIds: z.array(z.string()),
    optOutDetected: z.boolean(),
    optOutConfidence: z.enum(['none', 'explicit', 'ambiguous']),
    optOutReason: z.string().nullable().optional(),
    ambiguousRefusal: z.boolean(),
    requiresHumanHandover: z.boolean(),
    handoverReason: z.string().nullable().optional(),
    safetyFlags: z.array(z.string()),
    outcomeSummary: conversationOutcomeSummarySchema.nullable().optional(),
    tokenUsage: z.object({
      inputTokens: z.number().int().min(0).nullable().optional(),
      cachedInputTokens: z.number().int().min(0).nullable().optional(),
      outputTokens: z.number().int().min(0).nullable().optional(),
      totalTokens: z.number().int().min(0).nullable().optional(),
      usageAvailable: z.boolean().optional(),
    }),
    providerMeta: z.object({
      provider: z.enum(['mock']),
      model: z.string(),
      usedFallback: z.boolean(),
      latencyMs: z.number().min(0).nullable().optional(),
      estimatedCostUsd: z.number().min(0).nullable().optional(),
      estimatedCostInr: z.number().min(0).nullable().optional(),
    }),
    tts: z
      .object({
        requestId: z.string(),
        provider: z.string(),
        language: z.enum(['ta', 'en', 'ta-en', 'mixed']),
        voiceId: z.string(),
        audioFormat: z.enum(['wav', 'pcm16', 'ogg']),
        sampleRate: z.number().int(),
        channels: z.number().int().min(1).max(2),
        durationMs: z.number().int().min(0).max(MAX_TTS_DURATION_MS),
        outputAudioBytes: z.number().int().min(1),
        outputAudioBase64: z.string().min(4).max(MAX_AUDIO_BASE64_LENGTH),
        status: z.enum(['success', 'partial']),
        isFinal: z.boolean(),
        metadata: z.record(z.any()).optional(),
      })
      .strict(),
    pipelineMeta: z
      .object({
        execution_mode: z.literal('offline_simulated'),
        stt_provider: z.string(),
        llm_provider: z.string(),
        tts_provider: z.string(),
        stt_latency_ms: z.number().min(0),
        conversation_latency_ms: z.number().min(0),
        tts_latency_ms: z.number().min(0),
        total_latency_ms: z.number().min(0),
        output_audio_validated: z.literal(true),
        output_audio_sha256: z.string().length(64),
        tts_executed: z.literal(true),
      })
      .strict(),
  })
  .strict();

/**
 * Builds the strict sanitized FastAPI execution payload from Node.js verified
 * compliance & configuration snapshots. Never includes raw phone numbers or student PII.
 */
function buildInternalExecutionPayload({
  idempotencyKey,
  correlationId,
  callSession,
  gate,
  attemptNumber,
  simulationFailureMode = 'none',
  autoConnect = true,
  terminateAfterSimulatedGreeting = true,
  dispatchMode = 'sync_legacy',
  callbackUrl = null,
}) {
  const agent = gate.agent;
  const campaign = gate.campaign;
  const preferredLang = ['ta', 'en', 'ta-en'].includes(campaign?.language)
    ? campaign.language
    : agent.primaryLanguage;

  return {
    idempotencyKey,
    correlationId,
    callSessionId: String(callSession._id),
    callQueueId: String(callSession.callQueueId),
    campaignId: String(gate.campaign._id),
    leadId: String(gate.lead._id),
    attemptNumber,
    language: agent.supportedLanguages.includes(preferredLang)
      ? preferredLang
      : agent.primaryLanguage,
    agentSnapshotHash: gate.agentVersionDoc.snapshotHash,
    agentConfig: {
      agentId: String(agent._id),
      agentVersion: gate.agentVersionDoc.version,
      name: agent.name,
      identity: agent.identity,
      roleTitle: agent.roleTitle,
      personalityStyle: agent.personalityStyle,
      welcomeGreeting: agent.welcomeGreeting,
      primaryLanguage: agent.primaryLanguage,
      supportedLanguages: [...agent.supportedLanguages],
      complianceGuardrails: {
        enforceDoNotCall: true,
        requireConsentVerification: true,
        honorOptOutImmediately: true,
        forbidUnapprovedFeesOrDiscounts: true,
        forbidPlacementGuarantees: true,
      },
    },
    approvedKnowledge: gate.knowledgeDocs.map((doc) => ({
      knowledgeBaseId: String(doc._id),
      seriesId: String(doc.seriesId),
      version: Number(doc.version),
      type: doc.type,
      title: doc.title,
      summary: doc.summary || '',
      content: doc.content,
      language: doc.language,
      status: doc.status,
    })),
    complianceMetadata: {
      consentVerifiedByNode: true,
      consentSource: gate.consentSnapshot.consentSource,
      consentEvidenceRef: gate.consentSnapshot.consentEvidenceRef,
      maskedMobile: gate.maskedMobile,
    },
    executionMode: 'simulated',
    dispatchMode: dispatchMode === 'async_webhook' ? 'async_webhook' : 'sync_legacy',
    ...(callbackUrl ? { callbackUrl: String(callbackUrl).trim() } : {}),
    simulationFailureMode,
    autoConnect,
    terminateAfterSimulatedGreeting,
  };
}

/**
 * Builds the sanitized, bounded per-turn conversation payload sent from Node.js to Python.
 * Never includes student raw mobile numbers, emails, notes, or credentials.
 */
function buildInternalTurnPayload({
  correlationId,
  callSession,
  turnId,
  turnIndex,
  studentMessage,
  language,
  conversationStage,
  agent,
  agentVersionDoc,
  knowledgeDocs,
  recentHistory = [],
  qualificationHint = null,
}) {
  const cfg = agentVersionDoc?.configSnapshot || {};
  const supported =
    Array.isArray(cfg.supportedLanguages) && cfg.supportedLanguages.length > 0
      ? [...cfg.supportedLanguages]
      : [...(agent.supportedLanguages || ['ta-en'])];
  const primary = cfg.primaryLanguage || agent.primaryLanguage || 'ta-en';
  const effectiveLang = supported.includes(language) ? language : primary;

  return {
    correlationId,
    executionMode: 'simulated',
    callSessionId: String(callSession._id),
    turnId,
    turnIndex,
    studentMessage: redactPiiFromText(studentMessage).trim(),
    language: effectiveLang,
    conversationStage: conversationStage || callSession.conversationStage || 'greeting',
    qualificationHint: qualificationHint ? redactPiiFromText(qualificationHint).slice(0, 160) : null,
    recentHistory: recentHistory.slice(-10).map((turn) => ({
      role: turn.role,
      turnIndex: turn.turnSequence,
      content: redactPiiFromText(turn.content).slice(0, 2000),
    })),
    agentConfig: {
      agentId: String(agent._id),
      agentVersion: agentVersionDoc.version,
      name: cfg.name || agent.name,
      identity: cfg.identity || agent.identity,
      roleTitle: cfg.roleTitle || agent.roleTitle,
      personalityStyle: cfg.personalityStyle || agent.personalityStyle,
      welcomeGreeting: cfg.welcomeGreeting || agent.welcomeGreeting,
      primaryLanguage: primary,
      supportedLanguages: supported,
      complianceGuardrails: {
        enforceDoNotCall: true,
        requireConsentVerification: true,
        honorOptOutImmediately: true,
        forbidUnapprovedFeesOrDiscounts: true,
        forbidPlacementGuarantees: true,
      },
    },
    approvedKnowledge: knowledgeDocs.map((doc) => ({
      knowledgeBaseId: String(doc._id),
      seriesId: String(doc.seriesId),
      version: Number(doc.version),
      type: doc.type,
      title: doc.title,
      summary: doc.summary || '',
      content: doc.content,
      language: doc.language,
      status: doc.status,
    })),
  };
}

/**
 * Builds the sanitized, HMAC-signable Step 6D speech-turn request sent from Node.js to Python.
 * Authoritative agentConfig, approvedKnowledge, and recentHistory always originate from MongoDB.
 */
function buildInternalSpeechTurnPayload({
  correlationId,
  callSession,
  turnId,
  turnIndex,
  requestId,
  audioBuffer,
  mediaOptions,
  language,
  conversationStage,
  agent,
  agentVersionDoc,
  knowledgeDocs,
  recentHistory = [],
  qualificationHint = null,
}) {
  const cfg = agentVersionDoc?.configSnapshot || {};
  const supported =
    Array.isArray(cfg.supportedLanguages) && cfg.supportedLanguages.length > 0
      ? [...cfg.supportedLanguages]
      : [...(agent.supportedLanguages || ['ta-en'])];
  const primary = cfg.primaryLanguage || agent.primaryLanguage || 'ta-en';
  const effectiveLang = supported.includes(language) ? language : primary;

  return {
    correlationId,
    executionMode: 'simulated',
    callSessionId: String(callSession._id),
    turnId,
    turnIndex,
    requestId,
    audioDataBase64: audioBuffer.toString('base64'),
    audioFormat: mediaOptions.audioFormat,
    sampleRate: mediaOptions.sampleRate,
    channels: mediaOptions.channels,
    ...(mediaOptions.languageHint ? { languageHint: mediaOptions.languageHint } : {}),
    outputAudioFormat: mediaOptions.outputAudioFormat,
    outputSampleRate: mediaOptions.outputSampleRate,
    outputChannels: mediaOptions.outputChannels,
    voiceId: mediaOptions.voiceId,
    speakingRate: mediaOptions.speakingRate,
    sttMetadata: mediaOptions.mockScenario ? { mock_scenario: mediaOptions.mockScenario } : {},
    ttsMetadata: mediaOptions.ttsMockScenario ? { mock_scenario: mediaOptions.ttsMockScenario } : {},
    language: effectiveLang,
    conversationStage: conversationStage || callSession.conversationStage || 'greeting',
    qualificationHint: qualificationHint ? redactPiiFromText(qualificationHint).slice(0, 160) : null,
    recentHistory: recentHistory.slice(-10).map((turn) => ({
      role: turn.role,
      turnIndex: turn.turnSequence,
      content: redactPiiFromText(turn.content).slice(0, 2000),
    })),
    agentConfig: {
      agentId: String(agent._id),
      agentVersion: agentVersionDoc.version,
      name: cfg.name || agent.name,
      identity: cfg.identity || agent.identity,
      roleTitle: cfg.roleTitle || agent.roleTitle,
      personalityStyle: cfg.personalityStyle || agent.personalityStyle,
      welcomeGreeting: cfg.welcomeGreeting || agent.welcomeGreeting,
      primaryLanguage: primary,
      supportedLanguages: supported,
      complianceGuardrails: {
        enforceDoNotCall: true,
        requireConsentVerification: true,
        honorOptOutImmediately: true,
        forbidUnapprovedFeesOrDiscounts: true,
        forbidPlacementGuarantees: true,
      },
    },
    approvedKnowledge: knowledgeDocs.map((doc) => ({
      knowledgeBaseId: String(doc._id),
      seriesId: String(doc.seriesId),
      version: Number(doc.version),
      type: doc.type,
      title: doc.title,
      summary: doc.summary || '',
      content: doc.content,
      language: doc.language,
      status: doc.status,
    })),
  };
}

async function readBoundedResponseText(res, maxResponseBytes) {
  const declaredLenHeader = res.headers?.get?.('content-length');
  if (declaredLenHeader !== null && declaredLenHeader !== undefined && declaredLenHeader !== '') {
    const parsedLen = Number(declaredLenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxResponseBytes) {
      throw new CallingError('Python AI Engine response exceeds maximum allowed payload size.', {
        statusCode: 502,
        code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
      });
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > maxResponseBytes) {
          try {
            await reader.cancel();
          } catch {
            // Best-effort cancellation on oversized stream
          }
          throw new CallingError('Python AI Engine response exceeded bounded size ceiling.', {
            statusCode: 502,
            code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
          });
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    } finally {
      reader.releaseLock?.();
    }
  }

  if (typeof res.text === 'function') {
    const raw = await res.text();
    if (Buffer.byteLength(raw, 'utf8') > maxResponseBytes) {
      throw new CallingError('Python AI Engine response exceeded bounded size ceiling.', {
        statusCode: 502,
        code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
      });
    }
    return raw;
  }

  const jsonObj = await res.json();
  const serialized = JSON.stringify(jsonObj);
  if (Buffer.byteLength(serialized, 'utf8') > maxResponseBytes) {
    throw new CallingError('Python AI Engine response exceeded bounded size ceiling.', {
      statusCode: 502,
      code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
    });
  }
  return serialized;
}

function createAiEngineBridge({
  baseUrl = undefined,
  secret = undefined,
  timeoutMs = env.INTERNAL_SERVICE_TIMEOUT_MS,
  speechTimeoutMs = env.INTERNAL_SPEECH_TURN_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_INTERNAL_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
} = {}) {
  const hasExplicitBaseUrl = baseUrl !== undefined;
  const hasExplicitSecret = secret !== undefined;
  const resolveBaseUrl = () =>
    String(hasExplicitBaseUrl ? baseUrl : process.env.FASTAPI_BASE_URL || env.FASTAPI_BASE_URL || '')
      .trim()
      .replace(/\/+$/, '');
  const resolveSecret = () =>
    hasExplicitSecret ? secret : process.env.INTERNAL_SERVICE_SECRET || env.INTERNAL_SERVICE_SECRET;

  async function signedRequest({
    method,
    path,
    payload = null,
    correlationId = `corr_${crypto.randomUUID()}`,
    responseSchema,
    effectiveTimeoutMs = timeoutMs,
    maxBytes = maxResponseBytes,
    overrideSecret = undefined,
    overrideTimestamp = undefined,
    overrideNonce = undefined,
  }) {
    if (typeof fetchImpl !== 'function') {
      throw new CallingError('HTTP fetch implementation is unavailable.', {
        statusCode: 500,
        code: 'BRIDGE_CLIENT_MISCONFIGURED',
      });
    }

    const rawBody = payload !== null ? JSON.stringify(payload) : '';
    const effectiveSecret = overrideSecret !== undefined ? overrideSecret : resolveSecret();
    const normalizedBaseUrl = resolveBaseUrl();

    const signed = signInternalRequest({
      method,
      path,
      rawBody,
      secret: effectiveSecret,
      ...(overrideTimestamp !== undefined ? { timestamp: overrideTimestamp } : {}),
      ...(overrideNonce !== undefined ? { nonce: overrideNonce } : {}),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    let res;
    let rawResponseText;
    try {
      res = await fetchImpl(`${normalizedBaseUrl}${path}`, {
        method,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json' } : {}),
          'X-Correlation-Id': correlationId,
          ...signed.headers,
        },
        ...(payload !== null ? { body: rawBody } : {}),
        signal: controller.signal,
      });

      // Keep abort timer active until the COMPLETE response body is read and bounded
      rawResponseText = await readBoundedResponseText(res, maxBytes);
    } catch (err) {
      if (err instanceof CallingError) {
        throw err;
      }
      if (err && err.name === 'AbortError') {
        safeCallingLogger.warn('FastAPI internal request timed out', {
          correlationId,
          path,
          timeoutMs: effectiveTimeoutMs,
        });
        throw new CallingError(
          `Python AI Engine request timed out after ${effectiveTimeoutMs}ms.`,
          {
            statusCode: 504,
            code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_TIMEOUT,
          }
        );
      }

      safeCallingLogger.error('Python AI Engine connection failed', {
        correlationId,
        path,
        errorName: err?.name || 'NetworkError',
      });
      throw new CallingError('Python AI Engine is unavailable.', {
        statusCode: 503,
        code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_UNAVAILABLE,
      });
    } finally {
      clearTimeout(timer);
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(rawResponseText);
    } catch (_err) {
      throw new CallingError('Python AI Engine returned non-JSON response.', {
        statusCode: 502,
        code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
      });
    }

    if (!res.ok) {
      const upstreamError = parsedBody?.error || parsedBody || {};
      const upstreamCode = String(upstreamError.code || 'AI_ENGINE_EXECUTION_FAILED');
      const safeMsg = redactPiiFromText(
        upstreamError.message || `Python AI Engine rejected request with HTTP ${res.status}.`
      );
      safeCallingLogger.warn('Python AI Engine rejected internal request', {
        correlationId,
        path,
        statusCode: res.status,
        reasonCode: upstreamCode,
      });
      throw new CallingError(safeMsg, {
        statusCode: res.status,
        code: upstreamCode,
        details: upstreamError.details ? sanitizeCallingLogDetails(upstreamError.details) : null,
      });
    }

    const validated = responseSchema.safeParse(parsedBody);
    if (!validated.success) {
      safeCallingLogger.error('Python AI Engine response failed schema validation', {
        correlationId,
        path,
        issueCount: validated.error.issues.length,
      });
      throw new CallingError('Python AI Engine returned an invalid response schema.', {
        statusCode: 502,
        code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
      });
    }

    return {
      data: validated.data,
      correlationId: res.headers?.get?.('x-correlation-id') || validated.data.correlationId || correlationId,
    };
  }

  return {
    async checkInternalHealth({ correlationId = `corr_${crypto.randomUUID()}` } = {}) {
      return signedRequest({
        method: 'GET',
        path: HEALTH_PATH,
        payload: null,
        correlationId,
        responseSchema: internalHealthResultSchema,
      });
    },

    async executeSimulatedCall(payload, options = {}) {
      const correlationId =
        options.correlationId || payload.correlationId || `corr_${crypto.randomUUID()}`;
      return signedRequest({
        method: 'POST',
        path: EXECUTE_PATH,
        payload,
        correlationId,
        responseSchema: internalExecutionResultSchema,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });
    },

    async terminateSimulatedCall(callSessionId, payload = {}, options = {}) {
      const correlationId =
        options.correlationId || payload.correlationId || `corr_${crypto.randomUUID()}`;
      const body = {
        correlationId,
        reason: payload.reason || 'cancelled',
        failureMode: payload.failureMode || 'none',
      };
      return signedRequest({
        method: 'POST',
        path: getTerminatePath(callSessionId),
        payload: body,
        correlationId,
        responseSchema: internalExecutionResultSchema,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });
    },

    async fetchCallStatus(providerCallId, options = {}) {
      const correlationId = options.correlationId || `corr_${crypto.randomUUID()}`;
      return signedRequest({
        method: 'GET',
        path: getStatusPath(providerCallId),
        payload: null,
        correlationId,
        responseSchema: internalCallStatusResultSchema,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });
    },

    async fetchCallStatusBySession(callSessionId, options = {}) {
      const correlationId = options.correlationId || `corr_${crypto.randomUUID()}`;
      return signedRequest({
        method: 'GET',
        path: getStatusBySessionPath(callSessionId),
        payload: null,
        correlationId,
        responseSchema: internalCallStatusResultSchema,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });
    },

    async processConversationTurn(callSessionId, payload, options = {}) {
      const correlationId =
        options.correlationId || payload.correlationId || `corr_${crypto.randomUUID()}`;
      return signedRequest({
        method: 'POST',
        path: getTurnPath(callSessionId),
        payload,
        correlationId,
        responseSchema: internalConversationTurnResultSchema,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });
    },

    async processSpeechTurn(callSessionId, payload, options = {}) {
      const correlationId =
        options.correlationId || payload.correlationId || `corr_${crypto.randomUUID()}`;
      const result = await signedRequest({
        method: 'POST',
        path: getSpeechTurnPath(callSessionId),
        payload,
        correlationId,
        responseSchema: internalSpeechTurnResultSchema,
        effectiveTimeoutMs: options.timeoutMs || speechTimeoutMs,
        maxBytes: options.maxResponseBytes || maxResponseBytes,
        overrideSecret: options.overrideSecret,
        overrideTimestamp: options.overrideTimestamp,
        overrideNonce: options.overrideNonce,
      });

      // Validate returned TTS output audio bytes strictly in Node.js memory
      const tts = result.data.tts;
      if (
        typeof tts.outputAudioBase64 !== 'string' ||
        tts.outputAudioBase64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(tts.outputAudioBase64)
      ) {
        throw new CallingError('Python AI Engine returned invalid Base64 TTS audio.', {
          statusCode: 502,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
        });
      }
      const decodedTtsBuf = Buffer.from(tts.outputAudioBase64, 'base64');

      if (decodedTtsBuf.length !== tts.outputAudioBytes) {
        throw new CallingError('Python AI Engine TTS byte length mismatch.', {
          statusCode: 502,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
        });
      }

      let validatedOut;
      try {
        validatedOut = validateAudioBuffer({
          buffer: decodedTtsBuf,
          audioFormat: tts.audioFormat,
          sampleRate: tts.sampleRate,
          channels: tts.channels,
          maxDurationMs: MAX_TTS_DURATION_MS,
        });
      } catch (_err) {
        throw new CallingError('Python AI Engine returned structurally invalid TTS audio output.', {
          statusCode: 502,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
        });
      }

      if (validatedOut.sha256 !== result.data.pipelineMeta.output_audio_sha256) {
        throw new CallingError('Python AI Engine TTS audio SHA-256 digest mismatch.', {
          statusCode: 502,
          code: CALLING_COMPLIANCE_ERRORS.AI_ENGINE_INVALID_RESPONSE,
        });
      }

      return result;
    },
  };
}

const aiEngineBridgeService = createAiEngineBridge();

module.exports = {
  EXECUTE_PATH,
  HEALTH_PATH,
  getTurnPath,
  getSpeechTurnPath,
  getTerminatePath,
  getStatusPath,
  getStatusBySessionPath,
  DEFAULT_MAX_INTERNAL_RESPONSE_BYTES,
  internalExecutionResultSchema,
  internalCallStatusResultSchema,
  internalHealthResultSchema,
  internalConversationTurnResultSchema,
  internalSpeechTurnResultSchema,
  buildInternalExecutionPayload,
  buildInternalTurnPayload,
  buildInternalSpeechTurnPayload,
  createAiEngineBridge,
  aiEngineBridgeService,
};
