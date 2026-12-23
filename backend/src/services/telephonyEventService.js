const mongoose = require('mongoose');
const { z } = require('zod');
const CallAttempt = require('../models/CallAttempt');
const CallQueue = require('../models/CallQueue');
const CallSession = require('../models/CallSession');
const Campaign = require('../models/Campaign');
const Lead = require('../models/Lead');
const ProviderWebhookEvent = require('../models/ProviderWebhookEvent');
const { recordAuditLog, recordIdempotentAuditLog } = require('./auditService');
const { isWriteConflictError, runInMongoTransaction } = require('../utils/mongoTransaction');
const { redactPiiFromText, sanitizeCallingLogDetails } = require('../utils/callingPrivacy');
const {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALLING_COMPLIANCE_ERRORS,
  CallingError,
} = require('../utils/callingCompliance');
const {
  propagateLeadOptOutInTx,
  flushPendingProviderTerminations,
  confirmProviderTerminationAndReconcileInTx,
} = require('./callingComplianceService');

const TERMINAL_SESSION_STATUSES = new Set([
  'completed',
  'cancelled',
  'failed',
  'interrupted',
  'blocked',
]);

const TERMINAL_TELEPHONY_STATES = new Set([
  'opted_out',
  'completed',
  'busy',
  'no_answer',
  'rejected',
  'failed',
  'cancelled',
  'interrupted',
]);

const RETRYABLE_FAILURE_STATES = new Set(['busy', 'no_answer', 'failed', 'interrupted']);
const NON_RETRYABLE_FAILURE_CODES = new Set(['SIMULATED_INVALID_NUMBER', 'SIMULATED_CALL_REJECTED']);

const internalCallEventSchema = z
  .object({
    providerName: z.string().trim().min(1).max(80),
    providerEventId: z.string().trim().min(2).max(160),
    providerCallId: z.string().trim().min(2).max(128),
    callSessionId: z
      .string()
      .trim()
      .refine((v) => mongoose.isValidObjectId(v), { message: 'Invalid callSessionId ObjectId.' }),
    correlationId: z.string().trim().max(128).optional().default(''),
    engineProcessInstanceId: z.string().trim().max(128).optional().default(''),
    engineStartedAt: z.union([z.string(), z.date()]).nullable().optional(),
    executionMode: z.literal('simulated').default('simulated'),
    isSimulated: z.literal(true).default(true),
    liveCallingEnabled: z.literal(false).default(false),
    recordingEnabled: z.literal(false).default(false),
    eventType: z.string().trim().min(2).max(80),
    telephonyState: z.enum(CallSession.TELEPHONY_STATES),
    sequenceNumber: z.coerce.number().int().min(1),
    eventTimestamp: z.union([z.string(), z.date()]),
    durationSeconds: z.coerce.number().int().min(0).nullable().optional(),
    hangupCause: z.string().trim().max(120).nullable().optional(),
    failureCode: z.string().trim().max(80).nullable().optional(),
    failureReason: z.string().trim().max(300).nullable().optional(),
  })
  .strict();

function normalizeEventOutcome(parsed) {
  let effectiveState = parsed.telephonyState;
  let failureCode = parsed.failureCode ? String(parsed.failureCode).trim().slice(0, 80) : '';
  const failureReason = parsed.failureReason
    ? redactPiiFromText(String(parsed.failureReason)).trim().slice(0, 300)
    : '';
  const hangupCause = parsed.hangupCause
    ? redactPiiFromText(String(parsed.hangupCause)).trim().slice(0, 120)
    : '';

  if (parsed.eventType.includes('network_error') || effectiveState === 'failed') {
    effectiveState = 'failed';
    if (!failureCode && parsed.eventType.includes('network_error')) {
      failureCode = 'SIMULATED_NETWORK_ERROR';
    }
  } else if (parsed.eventType.includes('provider_timeout')) {
    effectiveState = 'interrupted';
    if (!failureCode) {
      failureCode = 'SIMULATED_PROVIDER_TIMEOUT';
    }
  } else if (parsed.eventType.includes('mid_call_disconnect')) {
    effectiveState = 'interrupted';
    if (!failureCode) {
      failureCode = 'SIMULATED_MID_CALL_DISCONNECT';
    }
  }

  return {
    effectiveState,
    failureCode,
    failureReason,
    hangupCause,
  };
}

function mapTelephonyStateToAttemptStatus(effectiveState) {
  switch (effectiveState) {
    case 'initiating':
    case 'initiated':
      return 'prepared';
    case 'ringing':
      return 'ringing';
    case 'answered':
    case 'in_progress':
    case 'handover':
      return 'answered';
    case 'completed':
    case 'opted_out':
      return 'completed';
    case 'busy':
      return 'busy';
    case 'no_answer':
      return 'no_answer';
    case 'rejected':
      return 'rejected';
    case 'failed':
      return 'failed';
    case 'interrupted':
      return 'interrupted';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'prepared';
  }
}

const STOPPED_RECONCILABLE_SESSION_STATUSES = new Set(['interrupted', 'cancelled']);

function canReconcilePendingTerminationFromWebhook({ callSession, event, effectiveState }) {
  if (!callSession || !event) return false;
  if (event.sequenceNumber <= (callSession.lastWebhookSequence || 0)) {
    return false;
  }
  if (!STOPPED_RECONCILABLE_SESSION_STATUSES.has(callSession.status)) {
    return false;
  }
  const unresolvedTermination = Boolean(
    callSession.pendingProviderTermination === true ||
      callSession.providerTerminationStatus === 'pending' ||
      callSession.providerTerminationStatus === 'failed'
  );
  if (!unresolvedTermination) {
    return false;
  }
  return TERMINAL_TELEPHONY_STATES.has(effectiveState);
}

function isEventOutOfOrder({ callSession, event, effectiveState }) {
  if (event.sequenceNumber <= (callSession.lastWebhookSequence || 0)) {
    return true;
  }

  if (
    TERMINAL_SESSION_STATUSES.has(callSession.status) ||
    TERMINAL_TELEPHONY_STATES.has(callSession.telephonyState)
  ) {
    return true;
  }

  if (
    callSession.optOutDetected === true ||
    callSession.conversationStage === 'opted_out' ||
    callSession.telephonyState === 'opted_out'
  ) {
    return true;
  }

  // Handover locks the conversation against reverting to non-terminal AI-eligible states,
  // while terminal hangup/cancel/failure events can still close the telephony leg.
  const inHandover =
    callSession.requiresHumanHandover === true ||
    callSession.conversationStage === 'handover' ||
    callSession.telephonyState === 'handover';

  if (inHandover && !TERMINAL_TELEPHONY_STATES.has(effectiveState)) {
    return true;
  }

  return false;
}

/**
 * Ingests an authenticated Python-to-Node telephony event callback (`POST /api/internal/call-events`)
 * inside a mandatory MongoDB replica-set transaction, handling `11000` duplicate-key races outside
 * the aborted transaction, enforcing canonical payloadHash conflict rejection, monotonic ordering,
 * handover/opt-out immutability, failure mapping, and retry cycle progression.
 */
async function processInternalCallEvent({
  payload,
  req = null,
  internalAuth = null,
  now = null,
  bridgeService,
} = {}) {
  const hasExplicitNow = now instanceof Date;
  const txNow = hasExplicitNow ? now : new Date();
  if (LIVE_CALLING_ENABLED || RECORDING_ENABLED) {
    throw new CallingError('Unsafe live calling or recording runtime flag enabled.', {
      statusCode: 503,
      code: CALLING_COMPLIANCE_ERRORS.LIVE_CALLING_DISABLED,
    });
  }

  const parsedResult = internalCallEventSchema.safeParse(payload);
  if (!parsedResult.success) {
    const firstIssue = parsedResult.error.issues[0];
    throw new CallingError(firstIssue?.message || 'Invalid internal call-event payload.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      details: sanitizeCallingLogDetails(parsedResult.error.issues),
    });
  }
  const event = parsedResult.data;

  let canonicalTimestampIso;
  try {
    canonicalTimestampIso = ProviderWebhookEvent.canonicalizeIsoTimestamp(event.eventTimestamp);
  } catch (tsErr) {
    throw new CallingError(tsErr?.message || 'Invalid eventTimestamp.', {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
    });
  }
  const eventTs = new Date(canonicalTimestampIso);
  const incomingPayloadHash = ProviderWebhookEvent.computeCanonicalWebhookPayloadHash({
    ...event,
    eventTimestamp: canonicalTimestampIso,
  });
  const correlationId = event.correlationId || internalAuth?.correlationId || '';
  const { effectiveState, failureCode, failureReason, hangupCause } = normalizeEventOutcome(event);

  const maxWriteConflictAttempts = 6;
  for (let txAttempt = 1; txAttempt <= maxWriteConflictAttempts; txAttempt += 1) {
    try {
      const txResult = await runInMongoTransaction(
        async (session) => {
        const callSession = await CallSession.findById(event.callSessionId).session(session);
        if (!callSession) {
          throw new CallingError(
            `Unknown callSessionId '${event.callSessionId}' for webhook event.`,
            {
              statusCode: 404,
              code: CALLING_COMPLIANCE_ERRORS.UNKNOWN_PROVIDER_CALL,
            }
          );
        }

        if (
          callSession.providerCallId &&
          event.providerCallId &&
          callSession.providerCallId !== event.providerCallId
        ) {
          throw new CallingError(
            `Provider call ID mismatch for CallSession '${event.callSessionId}'.`,
            {
              statusCode: 404,
              code: CALLING_COMPLIANCE_ERRORS.UNKNOWN_PROVIDER_CALL,
            }
          );
        }

        const callAttempt = await CallAttempt.findOne({
          callSessionId: callSession._id,
          attemptNumber: callSession.attemptNumber,
        }).session(session);
        const callQueue = await CallQueue.findById(callSession.callQueueId).session(session);
        const campaign = await Campaign.findById(callSession.campaignId)
          .select('status')
          .session(session);
        const lead = await Lead.findById(callSession.leadId)
          .select('doNotCall status consentStatus optedOutAt optOutReason')
          .session(session);

        const reconcileStoppedTermination = canReconcilePendingTerminationFromWebhook({
          callSession,
          event,
          effectiveState,
        });
        const outOfOrder = reconcileStoppedTermination
          ? false
          : isEventOutOfOrder({
              callSession,
              event,
              effectiveState,
            });
        const processingStatus = outOfOrder ? 'ignored_out_of_order' : 'processed';

        await ProviderWebhookEvent.create(
          [
            {
              providerName: event.providerName,
              providerEventId: event.providerEventId,
              providerCallId: event.providerCallId,
              callSessionId: callSession._id,
              callAttemptId: callAttempt?._id || null,
              eventType: event.eventType,
              telephonyState: effectiveState,
              sequenceNumber: event.sequenceNumber,
              payloadHash: incomingPayloadHash,
              eventTimestamp: eventTs,
              signatureVerified: true,
              processingStatus,
              correlationId,
              receivedAt: txNow,
            },
          ],
          { session }
        );

        if (outOfOrder) {
          await recordIdempotentAuditLog({
            req,
            actor: null,
            action: 'CALL_WEBHOOK_IGNORED_OUT_OF_ORDER',
            resourceType: 'call_session',
            resourceId: callSession._id,
            status: 'success',
            auditIdempotencyKey: `webhook_ooo:${event.providerName}:${event.providerEventId}`,
            details: sanitizeCallingLogDetails({
              providerName: event.providerName,
              providerEventId: event.providerEventId,
              sequenceNumber: event.sequenceNumber,
              currentSequence: callSession.lastWebhookSequence || 0,
              currentTelephonyState: callSession.telephonyState,
              incomingTelephonyState: effectiveState,
            }),
            session,
          });

          return {
            accepted: true,
            idempotentReplay: false,
            processingStatus: 'ignored_out_of_order',
            callSessionId: String(callSession._id),
            telephonyState: callSession.telephonyState,
            callQueueStatus: callQueue?.status || null,
          };
        }

        if (reconcileStoppedTermination) {
          const wasOptedOut = Boolean(
            callSession.optOutDetected === true ||
              callSession.conversationStage === 'opted_out' ||
              callSession.telephonyState === 'opted_out'
          );
          const wasInHandover = Boolean(
            !wasOptedOut &&
              (callSession.requiresHumanHandover === true ||
                callSession.conversationStage === 'handover' ||
                callSession.telephonyState === 'handover')
          );
          const hasActiveTelephony = Boolean(
            callSession.telephonyState && callSession.telephonyState !== 'not_applicable'
          );

          let reconciledTelephonyState = effectiveState;
          if (wasOptedOut) {
            reconciledTelephonyState = hasActiveTelephony ? 'opted_out' : 'not_applicable';
          } else if (wasInHandover && effectiveState !== 'opted_out') {
            reconciledTelephonyState =
              callSession.telephonyState === 'handover' ? 'handover' : effectiveState;
          } else if (wasInHandover && effectiveState === 'opted_out') {
            reconciledTelephonyState = callSession.telephonyState || 'handover';
          }

          const reconcileSessionSet = {
            telephonyProvider: event.providerName,
            telephonyState: reconciledTelephonyState,
            providerCallId: event.providerCallId || callSession.providerCallId,
            lastWebhookSequence: event.sequenceNumber,
            lastWebhookAt: eventTs,
            heartbeatAt: txNow,
            ...(event.engineProcessInstanceId
              ? { engineProcessInstanceId: event.engineProcessInstanceId }
              : {}),
            ...(event.durationSeconds !== undefined && event.durationSeconds !== null
              ? { durationSeconds: event.durationSeconds }
              : {}),
            ...(hangupCause ? { hangupCause } : {}),
            ...(!callSession.endedAt ? { endedAt: eventTs } : {}),
            ...(effectiveState === 'opted_out' && !wasOptedOut
              ? { optOutDetected: true, conversationStage: 'opted_out' }
              : {}),
          };

          const updatedStoppedSession = await CallSession.findOneAndUpdate(
            {
              _id: callSession._id,
              status: callSession.status,
              lastWebhookSequence: callSession.lastWebhookSequence || 0,
              $or: [
                { pendingProviderTermination: true },
                { providerTerminationStatus: { $in: ['pending', 'failed'] } },
              ],
            },
            { $set: reconcileSessionSet },
            { new: true, runValidators: true, session }
          );

          if (!updatedStoppedSession) {
            throw new CallingError('Concurrent webhook or termination state update on CallSession.', {
              statusCode: 409,
              code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
            });
          }

          if (callAttempt) {
            const attemptMetaSet = {
              providerName: event.providerName,
              providerCallId: event.providerCallId || callAttempt.providerCallId,
              ...(callAttempt.status === 'prepared' ? { status: callSession.status } : {}),
              ...(event.durationSeconds !== undefined && event.durationSeconds !== null
                ? { durationSeconds: event.durationSeconds }
                : {}),
              ...(hangupCause ? { providerHangupCode: hangupCause.slice(0, 80) } : {}),
              ...(failureCode && !callAttempt.failureCode ? { failureCode } : {}),
              ...(failureReason && !callAttempt.failureReason ? { failureReason } : {}),
              ...(!callAttempt.endedAt ? { endedAt: eventTs } : {}),
            };
            await CallAttempt.updateOne({ _id: callAttempt._id }, { $set: attemptMetaSet }, { session });
          }

          let optOutPropagation = null;
          if (effectiveState === 'opted_out') {
            optOutPropagation = await propagateLeadOptOutInTx({
              leadId: callSession.leadId,
              reason: failureReason || hangupCause || 'Opted out during call',
              source: 'webhook_opted_out',
              actor: null,
              req,
              now: eventTs,
              session,
              sourceCallSessionId: callSession._id,
              sourceCallSessionAlreadyHandled: true,
              auditIdempotencyKey: `webhook_optout:${event.providerName}:${event.providerEventId}`,
            });
          }

          const confirmRes = await confirmProviderTerminationAndReconcileInTx({
            callSessionId: updatedStoppedSession._id,
            reason: effectiveState,
            now: txNow,
            req,
            session,
            incrementTerminationAttempts: false,
            recordTerminationAudit: true,
          });

          const postQueue = callQueue
            ? await CallQueue.findById(callQueue._id).select('status').session(session).lean()
            : null;
          const resultingQueueStatus = postQueue?.status || confirmRes?.reconciledStatus || null;

          await recordIdempotentAuditLog({
            req,
            actor: null,
            action: `CALL_WEBHOOK_${effectiveState.toUpperCase()}`,
            resourceType: 'call_session',
            resourceId: updatedStoppedSession._id,
            status: 'success',
            auditIdempotencyKey: `webhook:${event.providerName}:${event.providerEventId}`,
            details: sanitizeCallingLogDetails({
              providerName: event.providerName,
              providerEventId: event.providerEventId,
              telephonyState: reconciledTelephonyState,
              sequenceNumber: event.sequenceNumber,
              callQueueStatus: resultingQueueStatus,
              terminationReconciledFromWebhook: true,
              ...(failureCode ? { failureCode } : {}),
            }),
            session,
          });

          return {
            accepted: true,
            idempotentReplay: false,
            processingStatus: 'processed',
            terminationReconciled: true,
            callSessionId: String(updatedStoppedSession._id),
            telephonyState: updatedStoppedSession.telephonyState,
            callQueueStatus: resultingQueueStatus,
            _terminationTargets: optOutPropagation?.terminationTargets || [],
          };
        }

        // Build monotonic CallSession updates (preserve handover telephonyState if already in handover)
        const wasInHandover = Boolean(
          callSession.requiresHumanHandover === true ||
            callSession.conversationStage === 'handover' ||
            callSession.telephonyState === 'handover'
        );
        const appliedSessionTelephonyState =
          wasInHandover && effectiveState === 'opted_out'
            ? callSession.telephonyState || 'handover'
            : wasInHandover && callSession.telephonyState === 'handover'
              ? 'handover'
              : effectiveState;

        const sessionSet = {
          telephonyProvider: event.providerName,
          telephonyState: appliedSessionTelephonyState,
          providerCallId: event.providerCallId || callSession.providerCallId,
          lastWebhookSequence: event.sequenceNumber,
          lastWebhookAt: eventTs,
          heartbeatAt: txNow,
          ...(event.engineProcessInstanceId
            ? { engineProcessInstanceId: event.engineProcessInstanceId }
            : {}),
          ...(event.durationSeconds !== undefined && event.durationSeconds !== null
            ? { durationSeconds: event.durationSeconds }
            : {}),
          ...(hangupCause ? { hangupCause } : {}),
        };

        if (effectiveState === 'ringing' && !callSession.ringingAt) {
          sessionSet.ringingAt = eventTs;
        }
        if ((effectiveState === 'answered' || effectiveState === 'in_progress') && !callSession.answeredAt) {
          sessionSet.answeredAt = eventTs;
        }
        if (effectiveState === 'handover') {
          sessionSet.requiresHumanHandover = true;
          sessionSet.conversationStage = 'handover';
          sessionSet.handoverReason =
            callSession.handoverReason || hangupCause || 'Human counsellor handover requested.';
          sessionSet.handoverFlaggedAt = callSession.handoverFlaggedAt || eventTs;
        } else if (effectiveState === 'opted_out') {
          sessionSet.optOutDetected = true;
          sessionSet.conversationStage = 'opted_out';
          sessionSet.status = 'completed';
          sessionSet.outcome = 'simulated_completed';
          sessionSet.endedAt = callSession.endedAt || eventTs;
        } else if (effectiveState === 'completed') {
          sessionSet.status = 'completed';
          sessionSet.outcome = 'simulated_completed';
          sessionSet.endedAt = callSession.endedAt || eventTs;
        } else if (effectiveState === 'cancelled') {
          sessionSet.status = 'cancelled';
          sessionSet.outcome = 'cancelled';
          sessionSet.endedAt = callSession.endedAt || eventTs;
        } else if (['busy', 'no_answer', 'rejected', 'failed'].includes(effectiveState)) {
          sessionSet.status = 'failed';
          sessionSet.outcome = 'simulated_failed';
          sessionSet.endedAt = callSession.endedAt || eventTs;
          if (failureCode) sessionSet.failureCode = failureCode;
          if (failureReason) sessionSet.failureReason = failureReason;
        } else if (effectiveState === 'interrupted') {
          sessionSet.status = 'interrupted';
          sessionSet.outcome = 'interrupted';
          sessionSet.endedAt = callSession.endedAt || eventTs;
          if (failureCode) sessionSet.failureCode = failureCode;
          if (failureReason) sessionSet.failureReason = failureReason;
        }

        const updatedSession = await CallSession.findOneAndUpdate(
          {
            _id: callSession._id,
            status: 'prepared',
            lastWebhookSequence: callSession.lastWebhookSequence || 0,
          },
          { $set: sessionSet },
          { new: true, runValidators: true, session }
        );

        if (!updatedSession) {
          throw new CallingError('Concurrent webhook state update detected on CallSession.', {
            statusCode: 409,
            code: CALLING_COMPLIANCE_ERRORS.IDEMPOTENCY_CONFLICT,
          });
        }

        // Update matching CallAttempt
        if (callAttempt) {
          const nextAttemptStatus = mapTelephonyStateToAttemptStatus(effectiveState);
          const attemptSet = {
            providerName: event.providerName,
            providerCallId: event.providerCallId || callAttempt.providerCallId,
            status: nextAttemptStatus,
            ...(event.durationSeconds !== undefined && event.durationSeconds !== null
              ? { durationSeconds: event.durationSeconds }
              : {}),
            ...(hangupCause ? { providerHangupCode: hangupCause.slice(0, 80) } : {}),
            ...(failureCode ? { failureCode } : {}),
            ...(failureReason ? { failureReason } : {}),
            ...(TERMINAL_TELEPHONY_STATES.has(effectiveState) && !callAttempt.endedAt
              ? { endedAt: eventTs }
              : {}),
          };
          await CallAttempt.updateOne({ _id: callAttempt._id }, { $set: attemptSet }, { session });
        }

        // Update CallQueue & Lead propagation atomically
        let resultingQueueStatus = callQueue?.status || null;
        let optOutPropagation = null;
        if (effectiveState === 'opted_out') {
          optOutPropagation = await propagateLeadOptOutInTx({
            leadId: callSession.leadId,
            reason: failureReason || hangupCause || 'Opted out during call',
            source: 'webhook_opted_out',
            actor: null,
            req,
            now: eventTs,
            session,
            sourceCallSessionId: callSession._id,
            sourceCallSessionAlreadyHandled: true,
            auditIdempotencyKey: `webhook_optout:${event.providerName}:${event.providerEventId}`,
          });
          if (callQueue) {
            resultingQueueStatus = 'cancelled';
          }
        } else if (callQueue) {
          if (!TERMINAL_TELEPHONY_STATES.has(effectiveState)) {
            if (callQueue.status === 'dispatching') {
              const qUpdated = await CallQueue.findOneAndUpdate(
                { _id: callQueue._id, status: 'dispatching' },
                {
                  $set: {
                    status: 'prepared',
                    activeSessionId: callSession._id,
                    leaseToken: null,
                    workerId: null,
                    leaseExpiresAt: null,
                  },
                },
                { new: true, session }
              );
              if (qUpdated) resultingQueueStatus = qUpdated.status;
            }
          } else if (effectiveState === 'completed') {
            const qDone = await CallQueue.findOneAndUpdate(
              { _id: callQueue._id },
              {
                $set: {
                  status: 'completed',
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  activeSessionId: null,
                  pendingExecutionIdempotencyKey: null,
                  terminalReason: hangupCause || 'completed',
                  completedAt: eventTs,
                },
              },
              { new: true, session }
            );
            resultingQueueStatus = qDone?.status || 'completed';
          } else if (effectiveState === 'cancelled') {
            const reasonText = failureReason || hangupCause || 'Call cancelled';
            const qCancelled = await CallQueue.findOneAndUpdate(
              { _id: callQueue._id },
              {
                $set: {
                  status: 'cancelled',
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  activeSessionId: null,
                  pendingExecutionIdempotencyKey: null,
                  cancelledReason: reasonText,
                  terminalReason: reasonText,
                  completedAt: eventTs,
                },
                $inc: { fenceToken: 1 },
              },
              { new: true, session }
            );
            resultingQueueStatus = qCancelled?.status || 'cancelled';
          } else if (
            effectiveState === 'rejected' ||
            NON_RETRYABLE_FAILURE_CODES.has(failureCode)
          ) {
            const qFailed = await CallQueue.findOneAndUpdate(
              { _id: callQueue._id },
              {
                $set: {
                  status: 'failed',
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  activeSessionId: null,
                  pendingExecutionIdempotencyKey: null,
                  lastFailureCode: failureCode || 'SIMULATED_CALL_REJECTED',
                  lastFailureReason: failureReason || hangupCause || 'Call failed permanently.',
                  terminalReason: failureReason || failureCode || 'Non-retryable failure',
                  completedAt: eventTs,
                },
                $inc: { fenceToken: 1 },
              },
              { new: true, session }
            );
            resultingQueueStatus = qFailed?.status || 'failed';
          } else if (RETRYABLE_FAILURE_STATES.has(effectiveState)) {
            const effectiveAttemptCount = Math.max(
              callQueue.attemptCount || 0,
              callSession.attemptNumber || 1
            );
            const hasAttemptsRemaining = effectiveAttemptCount < (callQueue.maxAttempts || 3);
            const campaignActive = campaign?.status === 'active';
            const leadPermitted =
              lead &&
              lead.doNotCall !== true &&
              lead.status !== 'opted_out' &&
              lead.consentStatus === 'granted';
            const sessionInHandover = Boolean(
              wasInHandover ||
                callSession.requiresHumanHandover === true ||
                callSession.conversationStage === 'handover' ||
                callSession.telephonyState === 'handover'
            );

            const canRetry =
              hasAttemptsRemaining && campaignActive && leadPermitted && !sessionInHandover;
            const nextStatus = canRetry
              ? 'retry_scheduled'
              : campaign?.status === 'cancelled' || lead?.doNotCall || sessionInHandover
                ? 'cancelled'
                : 'failed';
            const cooldownMs = (callQueue.cooldownMinutes || 60) * 60 * 1000;
            const reasonSummary =
              failureReason || failureCode || `Telephony outcome: ${effectiveState}`;

            const qNext = await CallQueue.findOneAndUpdate(
              { _id: callQueue._id },
              {
                $set: {
                  status: nextStatus,
                  attemptCount: effectiveAttemptCount,
                  lastAttemptAt: callSession.startedAt || eventTs,
                  leaseToken: null,
                  workerId: null,
                  leaseExpiresAt: null,
                  activeSessionId: null,
                  // Attempt reached confirmed terminal outcome; clear execution key & advance cycle
                  pendingExecutionIdempotencyKey: null,
                  lastFailureCode: failureCode || effectiveState.toUpperCase(),
                  lastFailureReason: reasonSummary,
                  ...(canRetry
                    ? { nextAttemptAt: new Date(txNow.getTime() + cooldownMs) }
                    : {
                        terminalReason: sessionInHandover
                          ? 'Closed with human handover preserved.'
                          : nextStatus === 'cancelled'
                            ? 'Cancelled after call ended due to opt-out or campaign cancellation.'
                            : hasAttemptsRemaining
                              ? `Stopped retries: campaign=${campaign?.status || 'unknown'}`
                              : 'Retry limit reached.',
                        completedAt: eventTs,
                      }),
                },
                $inc: {
                  ...(canRetry || !sessionInHandover ? { logicalAttemptCycle: 1 } : {}),
                  fenceToken: 1,
                },
              },
              { new: true, session }
            );
            resultingQueueStatus = qNext?.status || nextStatus;
          }
        }

        await recordIdempotentAuditLog({
          req,
          actor: null,
          action: `CALL_WEBHOOK_${effectiveState.toUpperCase()}`,
          resourceType: 'call_session',
          resourceId: callSession._id,
          status: 'success',
          auditIdempotencyKey: `webhook:${event.providerName}:${event.providerEventId}`,
          details: sanitizeCallingLogDetails({
            providerName: event.providerName,
            providerEventId: event.providerEventId,
            telephonyState: effectiveState,
            sequenceNumber: event.sequenceNumber,
            callQueueStatus: resultingQueueStatus,
            ...(failureCode ? { failureCode } : {}),
          }),
          session,
        });

        return {
          accepted: true,
          idempotentReplay: false,
          processingStatus: 'processed',
          callSessionId: String(updatedSession._id),
          telephonyState: updatedSession.telephonyState,
          callQueueStatus: resultingQueueStatus,
          _terminationTargets: optOutPropagation?.terminationTargets || [],
        };
      },
      { requireTransaction: true }
    );

      const { _terminationTargets: terminationTargets, ...publicResult } = txResult;
      if (terminationTargets && terminationTargets.length > 0) {
        await flushPendingProviderTerminations({
          terminationTargets,
          ...(bridgeService ? { bridgeService } : {}),
          ...(hasExplicitNow ? { now: txNow } : {}),
          req,
        });
      }
      return publicResult;
    } catch (err) {
      if (isWriteConflictError(err) && txAttempt < maxWriteConflictAttempts) {
        await new Promise((resolve) =>
          setTimeout(resolve, 15 + Math.floor(Math.random() * 35))
        );
        continue;
      }

      // 11000 duplicate-key recovery strictly OUTSIDE the aborted MongoDB transaction
      if (err && err.code === 11000) {
        const existingEvent = await ProviderWebhookEvent.findOne({
          providerName: event.providerName,
          providerEventId: event.providerEventId,
        }).lean();

        if (!existingEvent) {
          throw err;
        }

        if (existingEvent.payloadHash === incomingPayloadHash) {
          const currentQueue = await CallSession.findById(existingEvent.callSessionId)
            .select('callQueueId telephonyState')
            .lean()
            .then(async (sess) => {
              if (!sess?.callQueueId) return null;
              return CallQueue.findById(sess.callQueueId).select('status').lean();
            });

          return {
            accepted: true,
            idempotentReplay: true,
            processingStatus: 'ignored_duplicate',
            callSessionId: String(existingEvent.callSessionId),
            telephonyState: existingEvent.telephonyState,
            callQueueStatus: currentQueue?.status || null,
          };
        }

        await recordAuditLog({
          req,
          actor: null,
          action: 'CALL_WEBHOOK_PAYLOAD_CONFLICT',
          resourceType: 'call_session',
          resourceId: existingEvent.callSessionId,
          status: 'failure',
          details: sanitizeCallingLogDetails({
            providerName: event.providerName,
            providerEventId: event.providerEventId,
            existingPayloadHash: existingEvent.payloadHash,
            incomingPayloadHash,
            reasonCode: CALLING_COMPLIANCE_ERRORS.WEBHOOK_PAYLOAD_CONFLICT,
          }),
        });

        throw new CallingError(
          `Webhook payload conflict for providerEventId '${event.providerEventId}'.`,
          {
            statusCode: 409,
            code: CALLING_COMPLIANCE_ERRORS.WEBHOOK_PAYLOAD_CONFLICT,
          }
        );
      }

      throw err;
    }
  }
}

module.exports = {
  internalCallEventSchema,
  processInternalCallEvent,
};
