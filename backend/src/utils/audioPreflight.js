const crypto = require('crypto');
const { CallingError, CALLING_COMPLIANCE_ERRORS } = require('./callingCompliance');
const { stableStringify } = require('./operationFencing');

const MAX_AUDIO_BYTES = 1024 * 1024; // 1 MiB
const MAX_AUDIO_BASE64_LENGTH = Math.ceil(MAX_AUDIO_BYTES / 3) * 4; // 1,398,104 chars
const MAX_INPUT_AUDIO_DURATION_MS = 60_000; // 60s uncompressed WAV/PCM16 limit
const MAX_TTS_DURATION_MS = 120_000;

const ALLOWED_AUDIO_FORMATS = Object.freeze(['wav', 'pcm16', 'ogg']);
const ALLOWED_SAMPLE_RATES = Object.freeze([8000, 16000, 22050, 24000, 44100, 48000]);
const ALLOWED_CHANNELS = Object.freeze([1, 2]);

const FORMAT_EXTENSION_ALLOWLIST = Object.freeze({
  wav: ['.wav'],
  pcm16: ['.pcm', '.raw', '.l16'],
  ogg: ['.ogg', '.oga', '.opus'],
});

const FORMAT_MIME_ALLOWLIST = Object.freeze({
  wav: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  pcm16: ['audio/l16', 'audio/pcm', 'application/octet-stream'],
  ogg: ['audio/ogg', 'audio/opus', 'application/ogg'],
});

const SUSPICIOUS_HEADER_PREFIXES = Object.freeze([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0xff, 0xfb]),
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('%PDF-', 'ascii'),
  Buffer.from('MZ', 'ascii'),
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from('<svg', 'ascii'),
  Buffer.from('<!DOCTYPE', 'ascii'),
  Buffer.from('<html', 'ascii'),
]);

function startsWithBufferPrefix(buf, prefix) {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

function validateDeclaredFilenameAndMime(audioFormat, { originalname = '', mimetype = '' } = {}) {
  if (originalname) {
    const cleanedName = String(originalname).trim();
    if (!cleanedName || cleanedName.includes('/') || cleanedName.includes('\\') || cleanedName.includes('..')) {
      throw new CallingError('Uploaded audio filename is invalid.', {
        statusCode: 400,
        code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
      });
    }
    const dotIdx = cleanedName.lastIndexOf('.');
    const ext = dotIdx !== -1 ? cleanedName.slice(dotIdx).toLowerCase() : '';
    if (!FORMAT_EXTENSION_ALLOWLIST[audioFormat].includes(ext)) {
      throw new CallingError(
        `Audio filename extension does not match declared format "${audioFormat}".`,
        {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
        }
      );
    }
  }

  if (mimetype) {
    const normalizedMime = String(mimetype).split(';', 1)[0].trim().toLowerCase();
    if (!normalizedMime || !FORMAT_MIME_ALLOWLIST[audioFormat].includes(normalizedMime)) {
      throw new CallingError(
        `Audio MIME type "${normalizedMime}" does not match declared format "${audioFormat}".`,
        {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
        }
      );
    }
  }
}

/**
 * Strict RIFF/WAVE structural validation matching Python Step 6D Stage 1 (PCM16 only):
 * - Enforces declared RIFF size matches actual byte length.
 * - Rejects truncated headers, out-of-bounds chunks, duplicate 'fmt ', non-zero odd padding.
 * - Rejects non-PCM tags (only tag 1 allowed) and non-16-bit depth.
 * - Verifies block_align == channels * 2 and byte_rate == sample_rate * channels * 2.
 */
function validateWavStructure(buf, expectedSampleRate, expectedChannels) {
  if (buf.length < 44) {
    throw new CallingError('WAV payload is shorter than minimum 44-byte RIFF/WAVE header.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new CallingError('Audio payload does not contain a valid RIFF/WAVE header.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  const riffDeclaredSize = buf.readUInt32LE(4);
  const riffDeclaredEnd = 8 + riffDeclaredSize;
  if (riffDeclaredSize < 36 || riffDeclaredEnd !== buf.length) {
    throw new CallingError('WAV RIFF declared payload size is inconsistent with actual byte length.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  let offset = 12;
  let fmtParsed = false;
  let foundData = false;
  let totalDataBytes = 0;

  while (offset < riffDeclaredEnd) {
    if (offset + 8 > riffDeclaredEnd) {
      throw new CallingError('WAV container contains a truncated chunk header before RIFF boundary.', {
        statusCode: 400,
        code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
      });
    }

    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    const padBytes = chunkSize % 2;
    const paddedEnd = dataEnd + padBytes;

    if (dataEnd > riffDeclaredEnd || paddedEnd > riffDeclaredEnd) {
      throw new CallingError('WAV chunk size or word-alignment padding exceeds declared RIFF boundary.', {
        statusCode: 400,
        code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
      });
    }

    if (padBytes === 1 && buf[dataEnd] !== 0) {
      throw new CallingError('WAV odd-sized chunk contains invalid non-zero padding byte.', {
        statusCode: 400,
        code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
      });
    }

    if (chunkId === 'fmt ') {
      if (fmtParsed) {
        throw new CallingError('WAV container contains duplicate fmt chunks.', {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
        });
      }
      if (chunkSize < 16) {
        throw new CallingError('WAV fmt chunk is malformed (< 16 bytes).', {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
        });
      }

      const audioTag = buf.readUInt16LE(dataStart);
      const hdrChannels = buf.readUInt16LE(dataStart + 2);
      const hdrRate = buf.readUInt32LE(dataStart + 4);
      const byteRate = buf.readUInt32LE(dataStart + 8);
      const blockAlign = buf.readUInt16LE(dataStart + 12);
      const bitsPerSample = buf.readUInt16LE(dataStart + 14);

      if (audioTag !== 1) {
        throw new CallingError('WAV encoding tag is outside approved uncompressed PCM (tag 1) format.', {
          statusCode: 415,
          code: CALLING_COMPLIANCE_ERRORS.UNSUPPORTED_AUDIO_FORMAT,
        });
      }
      if (bitsPerSample !== 16) {
        throw new CallingError('WAV sample bit depth is restricted strictly to 16-bit PCM (PCM16).', {
          statusCode: 415,
          code: CALLING_COMPLIANCE_ERRORS.UNSUPPORTED_AUDIO_FORMAT,
        });
      }
      if (hdrChannels !== expectedChannels || hdrRate !== expectedSampleRate) {
        throw new CallingError('WAV header sample rate or channel count mismatches declared metadata.', {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
        });
      }

      const expectedBlockAlign = hdrChannels * 2;
      const expectedByteRate = hdrRate * expectedBlockAlign;
      if (blockAlign !== expectedBlockAlign || byteRate !== expectedByteRate) {
        throw new CallingError('WAV header block alignment or byte rate mismatches PCM16 metadata.', {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
        });
      }

      fmtParsed = true;
    } else if (chunkId === 'data') {
      if (chunkSize === 0) {
        throw new CallingError('WAV data subchunk contains zero audio bytes.', {
          statusCode: 400,
          code: CALLING_COMPLIANCE_ERRORS.EMPTY_AUDIO,
        });
      }
      totalDataBytes += chunkSize;
      foundData = true;
    }

    offset = paddedEnd;
  }

  if (offset !== riffDeclaredEnd || !fmtParsed || !foundData) {
    throw new CallingError('WAV container is missing required fmt or data chunks.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  const frameSize = expectedChannels * 2;
  if (totalDataBytes % frameSize !== 0) {
    throw new CallingError('WAV data payload length is not aligned to PCM16 sample frame boundaries.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  const bytesPerSec = expectedSampleRate * frameSize;
  return Math.max(1, Math.round((totalDataBytes * 1000) / bytesPerSec));
}

function validateOggStructure(buf) {
  if (buf.length < 28 || buf.subarray(0, 4).toString('ascii') !== 'OggS') {
    throw new CallingError('OGG audio payload does not start with a valid OggS header.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }
}

function validatePcm16Structure(buf, sampleRate, channels) {
  const blockedPrefixes = [
    ...SUSPICIOUS_HEADER_PREFIXES,
    Buffer.from('RIFF', 'ascii'),
    Buffer.from('OggS', 'ascii'),
  ];
  for (const magic of blockedPrefixes) {
    if (startsWithBufferPrefix(buf, magic)) {
      throw new CallingError('Raw PCM16 payload contains an unexpected container or non-audio signature.', {
        statusCode: 400,
        code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
      });
    }
  }

  const frameSize = 2 * channels;
  if (buf.length % frameSize !== 0) {
    throw new CallingError('Raw PCM16 payload length is not aligned to 16-bit channel frame boundaries.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO,
    });
  }

  const bytesPerSec = sampleRate * frameSize;
  return Math.max(1, Math.round((buf.length * 1000) / bytesPerSec));
}

/**
 * Validates audio buffer bytes, container structure, metadata parity, and WAV/PCM16 duration
 * without persisting audio to disk or leaking raw bytes in exceptions.
 * Note: OGG enforces 1 MiB byte cap and OggS header check only (durationValidated: false).
 */
function validateAudioBuffer({
  buffer,
  audioFormat,
  sampleRate,
  channels = 1,
  originalname = '',
  mimetype = '',
  maxBytes = MAX_AUDIO_BYTES,
  maxDurationMs = MAX_INPUT_AUDIO_DURATION_MS,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new CallingError('Audio payload must not be empty.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.EMPTY_AUDIO,
    });
  }

  if (buffer.length > maxBytes) {
    throw new CallingError(`Audio payload exceeds maximum allowed size of ${maxBytes} bytes.`, {
      statusCode: 413,
      code: CALLING_COMPLIANCE_ERRORS.AUDIO_TOO_LARGE,
    });
  }

  const normalizedFormat = String(audioFormat || '').trim().toLowerCase();
  if (!ALLOWED_AUDIO_FORMATS.includes(normalizedFormat)) {
    throw new CallingError(
      `Unsupported audio format "${audioFormat}". Allowed formats: ${ALLOWED_AUDIO_FORMATS.join(', ')}.`,
      {
        statusCode: 415,
        code: CALLING_COMPLIANCE_ERRORS.UNSUPPORTED_AUDIO_FORMAT,
      }
    );
  }

  if (!Number.isInteger(sampleRate) || !ALLOWED_SAMPLE_RATES.includes(sampleRate)) {
    throw new CallingError(`Invalid sampleRate "${sampleRate}". Allowed: ${ALLOWED_SAMPLE_RATES.join(', ')}.`, {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
    });
  }

  if (!Number.isInteger(channels) || !ALLOWED_CHANNELS.includes(channels)) {
    throw new CallingError(`Invalid channels "${channels}". Allowed: ${ALLOWED_CHANNELS.join(', ')}.`, {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_AUDIO_METADATA,
    });
  }

  validateDeclaredFilenameAndMime(normalizedFormat, { originalname, mimetype });

  let durationMs = null;
  let durationValidated = false;

  if (normalizedFormat === 'wav') {
    durationMs = validateWavStructure(buffer, sampleRate, channels);
    durationValidated = true;
  } else if (normalizedFormat === 'ogg') {
    validateOggStructure(buffer);
  } else if (normalizedFormat === 'pcm16') {
    durationMs = validatePcm16Structure(buffer, sampleRate, channels);
    durationValidated = true;
  }

  if (durationValidated && durationMs !== null && maxDurationMs !== null && durationMs > maxDurationMs) {
    throw new CallingError(
      `Audio duration (${durationMs}ms) exceeds maximum permitted limit of ${maxDurationMs}ms.`,
      {
        statusCode: 422,
        code: CALLING_COMPLIANCE_ERRORS.AUDIO_DURATION_EXCEEDED,
      }
    );
  }

  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  return {
    audioFormat: normalizedFormat,
    sampleRate,
    channels,
    payloadBytes: buffer.length,
    headerChecked: normalizedFormat === 'wav' || normalizedFormat === 'ogg',
    durationMs,
    durationValidated,
    sha256,
  };
}

function computeSpeechInputHash({
  callSessionId,
  turnId,
  inputAudioSha256,
  audioFormat,
  sampleRate,
  channels,
  languageHint = '',
  outputAudioFormat,
  outputSampleRate,
  outputChannels,
  voiceId,
  speakingRate,
  language,
  mockScenario = '',
  ttsMockScenario = '',
}) {
  const normalizeOptional = (val) => (val ? String(val).trim().toLowerCase() : '');

  return crypto
    .createHash('sha256')
    .update(
      stableStringify({
        callSessionId: String(callSessionId),
        turnId: String(turnId),
        inputAudioSha256: String(inputAudioSha256),
        audioFormat: String(audioFormat),
        sampleRate: Number(sampleRate),
        channels: Number(channels),
        languageHint: normalizeOptional(languageHint),
        outputAudioFormat: String(outputAudioFormat),
        outputSampleRate: Number(outputSampleRate),
        outputChannels: Number(outputChannels),
        voiceId: String(voiceId),
        speakingRate: Number(speakingRate),
        language: String(language),
        mockScenario: normalizeOptional(mockScenario),
        ttsMockScenario: normalizeOptional(ttsMockScenario),
      })
    )
    .digest('hex');
}

module.exports = {
  MAX_AUDIO_BYTES,
  MAX_AUDIO_BASE64_LENGTH,
  MAX_INPUT_AUDIO_DURATION_MS,
  MAX_TTS_DURATION_MS,
  ALLOWED_AUDIO_FORMATS,
  ALLOWED_SAMPLE_RATES,
  ALLOWED_CHANNELS,
  validateAudioBuffer,
  computeSpeechInputHash,
};
