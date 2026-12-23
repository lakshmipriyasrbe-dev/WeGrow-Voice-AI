const mongoose = require('mongoose');
const CallSession = require('./CallSession');
const { computePayloadHash } = require('../utils/operationFencing');

const WEBHOOK_PROCESSING_STATUSES = Object.freeze([
  'processed',
  'ignored_duplicate',
  'ignored_out_of_order',
]);

const DEFAULT_WEBHOOK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const ISO_TIMESTAMP_WITH_TZ_REGEX =
  /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Canonicalizes a valid ISO-8601 timestamp (string or Date) to UTC millisecond
 * format `YYYY-MM-DDTHH:MM:SS.mmmZ`, matching Python `canonicalize_iso_timestamp()`.
 * Rejects malformed or timezone-less timestamps fail-closed.
 */
function canonicalizeIsoTimestamp(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('Invalid Date object for canonical webhook timestamp.');
    }
    return value.toISOString();
  }

  if (typeof value !== 'string') {
    throw new Error('Webhook eventTimestamp must be a valid ISO-8601 string or Date.');
  }

  const cleaned = value.trim();
  if (!cleaned || !ISO_TIMESTAMP_WITH_TZ_REGEX.test(cleaned)) {
    throw new Error(`Malformed ISO-8601 webhook timestamp "${cleaned}".`);
  }

  // Verify calendar components do not roll over (e.g. Feb 30 -> Mar 2)
  const datePart = cleaned.slice(0, 10);
  const parsed = new Date(cleaned.replace('t', 'T').replace(' ', 'T'));
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO-8601 webhook timestamp "${cleaned}".`);
  }
  const [y, m, d] = datePart.split('-').map((n) => Number.parseInt(n, 10));
  const checkCal = new Date(Date.UTC(y, m - 1, d));
  if (
    checkCal.getUTCFullYear() !== y ||
    checkCal.getUTCMonth() !== m - 1 ||
    checkCal.getUTCDate() !== d
  ) {
    throw new Error(`Invalid calendar date in webhook timestamp "${cleaned}".`);
  }

  return parsed.toISOString();
}

/**
 * Computes canonical recursive sorted-key SHA-256 payloadHash (64 lowercase hex)
 * over the normalized telephony event body so duplicates & payload conflicts
 * are detected deterministically regardless of JSON key ordering or ISO offset/precision.
 */
function computeCanonicalWebhookPayloadHash(payload = {}) {
  const normalized = {
    providerName: String(payload.providerName || '').trim(),
    providerEventId: String(payload.providerEventId || '').trim(),
    providerCallId: String(payload.providerCallId || '').trim(),
    callSessionId: String(payload.callSessionId || '').trim(),
    eventType: String(payload.eventType || '').trim(),
    telephonyState: String(payload.telephonyState || '').trim(),
    sequenceNumber: Number(payload.sequenceNumber),
    eventTimestamp: canonicalizeIsoTimestamp(payload.eventTimestamp),
    durationSeconds:
      payload.durationSeconds === undefined || payload.durationSeconds === null
        ? null
        : Number(payload.durationSeconds),
    hangupCause:
      payload.hangupCause === undefined || payload.hangupCause === null
        ? null
        : String(payload.hangupCause).trim(),
    failureCode:
      payload.failureCode === undefined || payload.failureCode === null
        ? null
        : String(payload.failureCode).trim(),
    failureReason:
      payload.failureReason === undefined || payload.failureReason === null
        ? null
        : String(payload.failureReason).trim(),
  };

  return computePayloadHash(normalized);
}

const providerWebhookEventSchema = new mongoose.Schema(
  {
    providerName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    providerEventId: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 160,
    },
    providerCallId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 128,
    },
    callSessionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallSession',
      required: true,
    },
    callAttemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CallAttempt',
      default: null,
    },
    eventType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    telephonyState: {
      type: String,
      enum: CallSession.TELEPHONY_STATES,
      required: true,
    },
    sequenceNumber: {
      type: Number,
      required: true,
      min: 1,
    },
    payloadHash: {
      type: String,
      required: true,
      trim: true,
      match: [/^[0-9a-f]{64}$/, 'payloadHash must be a 64-character lowercase SHA-256 hex digest.'],
    },
    eventTimestamp: {
      type: Date,
      required: true,
    },
    signatureVerified: {
      type: Boolean,
      required: true,
      validate: {
        validator(v) {
          return v === true;
        },
        message: 'Only cryptographically verified webhook events may be stored.',
      },
    },
    processingStatus: {
      type: String,
      enum: WEBHOOK_PROCESSING_STATUSES,
      default: 'processed',
      required: true,
    },
    correlationId: {
      type: String,
      default: '',
      trim: true,
      maxlength: 128,
    },
    receivedAt: {
      type: Date,
      required: true,
      default: () => new Date(),
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + DEFAULT_WEBHOOK_RETENTION_MS),
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

providerWebhookEventSchema.index({ providerName: 1, providerEventId: 1 }, { unique: true });
providerWebhookEventSchema.index({ callSessionId: 1, sequenceNumber: 1 });
providerWebhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const ProviderWebhookEvent = mongoose.model('ProviderWebhookEvent', providerWebhookEventSchema);
ProviderWebhookEvent.WEBHOOK_PROCESSING_STATUSES = WEBHOOK_PROCESSING_STATUSES;
ProviderWebhookEvent.DEFAULT_WEBHOOK_RETENTION_MS = DEFAULT_WEBHOOK_RETENTION_MS;
ProviderWebhookEvent.canonicalizeIsoTimestamp = canonicalizeIsoTimestamp;
ProviderWebhookEvent.computeCanonicalWebhookPayloadHash = computeCanonicalWebhookPayloadHash;

module.exports = ProviderWebhookEvent;
