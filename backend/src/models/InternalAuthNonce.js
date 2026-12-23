const mongoose = require('mongoose');

const INTERNAL_NONCE_SCOPES = Object.freeze(['internal_callback', 'internal_bridge']);
const DEFAULT_NONCE_TTL_SECONDS = 125;

const internalAuthNonceSchema = new mongoose.Schema(
  {
    scope: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 80,
      default: 'internal_callback',
    },
    nonce: {
      type: String,
      required: true,
      trim: true,
      minlength: 16,
      maxlength: 128,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform(_doc, ret) {
        delete ret.__v;
        return ret;
      },
    },
  }
);

internalAuthNonceSchema.index({ scope: 1, nonce: 1 }, { unique: true });
internalAuthNonceSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const InternalAuthNonce = mongoose.model('InternalAuthNonce', internalAuthNonceSchema);

/**
 * Atomically records a single-use HMAC nonce under `(scope, nonce)`.
 * Returns `{ accepted: false, code: 'REPLAYED_INTERNAL_NONCE' }` when duplicate key (11000) fires.
 */
async function consumeInternalNonce({
  scope = 'internal_callback',
  nonce,
  ttlSeconds = DEFAULT_NONCE_TTL_SECONDS,
  now = new Date(),
} = {}) {
  const cleanedScope = String(scope || 'internal_callback').trim();
  const cleanedNonce = typeof nonce === 'string' ? nonce.trim() : '';
  if (!/^[A-Za-z0-9_.:-]{16,128}$/.test(cleanedNonce)) {
    return {
      accepted: false,
      code: 'INVALID_INTERNAL_NONCE',
    };
  }

  const refNow = now instanceof Date ? now : new Date(now);
  const effectiveTtl = Math.max(10, Number(ttlSeconds) || DEFAULT_NONCE_TTL_SECONDS);
  const expiresAt = new Date(refNow.getTime() + effectiveTtl * 1000);

  try {
    const doc = await InternalAuthNonce.create({
      scope: cleanedScope,
      nonce: cleanedNonce,
      expiresAt,
    });
    return {
      accepted: true,
      nonceDoc: doc,
    };
  } catch (err) {
    if (err && err.code === 11000) {
      return {
        accepted: false,
        code: 'REPLAYED_INTERNAL_NONCE',
      };
    }
    throw err;
  }
}

InternalAuthNonce.INTERNAL_NONCE_SCOPES = INTERNAL_NONCE_SCOPES;
InternalAuthNonce.DEFAULT_NONCE_TTL_SECONDS = DEFAULT_NONCE_TTL_SECONDS;
InternalAuthNonce.consumeInternalNonce = consumeInternalNonce;

module.exports = InternalAuthNonce;
