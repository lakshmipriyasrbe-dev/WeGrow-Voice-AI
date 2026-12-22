const {
  DEFAULT_TIMEZONE,
  ALLOWED_CALLING_DAYS,
  getTodayCalendarDateKey,
  parseTimeToMinutes,
  validateCallingWindow,
  extractCalendarDateKey,
} = require('./campaignSchedule');
const { computePayloadHash } = require('./operationFencing');

// Hard safety locks for Step 2: live telephony and audio recording stay disabled
// until regulatory, DLT, retention, and provider approvals are granted.
const LIVE_CALLING_ENABLED = false;
const RECORDING_ENABLED = false;
const CALL_EXECUTION_MODES = Object.freeze(['compliance_dry_run', 'simulated_fastapi']);

const DEFAULT_CALLING_FREQUENCY_POLICY = Object.freeze({
  maxAttemptsPerCampaignLead: 3,
  minAttemptCooldownMinutes: 60,
  maxCallsPerLeadPerDay: 2,
});

const CALLING_COMPLIANCE_ERRORS = Object.freeze({
  CALL_DISPATCH_FORBIDDEN: 'CALL_DISPATCH_FORBIDDEN',
  LIVE_CALLING_DISABLED: 'LIVE_CALLING_DISABLED',
  LEAD_NOT_FOUND: 'LEAD_NOT_FOUND',
  LEAD_INVALID_MOBILE: 'LEAD_INVALID_MOBILE',
  LEAD_INVALID_STATUS: 'LEAD_INVALID_STATUS',
  LEAD_CONVERTED: 'LEAD_CONVERTED',
  LEAD_DO_NOT_CALL: 'LEAD_DO_NOT_CALL',
  LEAD_OPTED_OUT: 'LEAD_OPTED_OUT',
  CONSENT_UNKNOWN: 'CONSENT_UNKNOWN',
  CONSENT_NOT_GRANTED: 'CONSENT_NOT_GRANTED',
  MISSING_CONSENT_EVIDENCE: 'MISSING_CONSENT_EVIDENCE',
  CAMPAIGN_NOT_FOUND: 'CAMPAIGN_NOT_FOUND',
  CAMPAIGN_NOT_ACTIVE: 'CAMPAIGN_NOT_ACTIVE',
  CAMPAIGN_MEMBERSHIP_NOT_FOUND: 'CAMPAIGN_MEMBERSHIP_NOT_FOUND',
  INVALID_CALLING_SCHEDULE: 'INVALID_CALLING_SCHEDULE',
  NON_IST_CALLING_TIMEZONE: 'NON_IST_CALLING_TIMEZONE',
  OUTSIDE_CALLING_DATE_RANGE: 'OUTSIDE_CALLING_DATE_RANGE',
  OUTSIDE_CALLING_DAY: 'OUTSIDE_CALLING_DAY',
  OUTSIDE_CALLING_TIME_WINDOW: 'OUTSIDE_CALLING_TIME_WINDOW',
  RETRY_LIMIT_EXCEEDED: 'RETRY_LIMIT_EXCEEDED',
  RETRY_COOLDOWN_ACTIVE: 'RETRY_COOLDOWN_ACTIVE',
  FREQUENCY_LIMIT_EXCEEDED: 'FREQUENCY_LIMIT_EXCEEDED',
  AGENT_NOT_FOUND: 'AGENT_NOT_FOUND',
  AGENT_NOT_OPERATIONAL: 'AGENT_NOT_OPERATIONAL',
  AGENT_GUARDRAILS_INVALID: 'AGENT_GUARDRAILS_INVALID',
  AGENT_VERSION_NOT_FOUND: 'AGENT_VERSION_NOT_FOUND',
  AGENT_SNAPSHOT_MISMATCH: 'AGENT_SNAPSHOT_MISMATCH',
  AGENT_LANGUAGE_UNSUPPORTED: 'AGENT_LANGUAGE_UNSUPPORTED',
  KNOWLEDGE_NOT_APPROVED: 'KNOWLEDGE_NOT_APPROVED',
  DUPLICATE_ACTIVE_QUEUE_ITEM: 'DUPLICATE_ACTIVE_QUEUE_ITEM',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  TURN_IDEMPOTENCY_CONFLICT: 'TURN_IDEMPOTENCY_CONFLICT',
  CONCURRENT_TURN_IN_PROGRESS: 'CONCURRENT_TURN_IN_PROGRESS',
  STALE_TURN_LEASE: 'STALE_TURN_LEASE',
  STALE_OR_EXPIRED_LEASE: 'STALE_OR_EXPIRED_LEASE',
  SESSION_NOT_ELIGIBLE: 'SESSION_NOT_ELIGIBLE',
  SESSION_HANDOVER_REQUIRED: 'SESSION_HANDOVER_REQUIRED',
  SESSION_OPTED_OUT: 'SESSION_OPTED_OUT',
  CALL_SESSION_NOT_FOUND: 'CALL_SESSION_NOT_FOUND',
  CALL_SESSION_ALREADY_TERMINAL: 'CALL_SESSION_ALREADY_TERMINAL',
  MAX_SESSION_TURNS_EXCEEDED: 'MAX_SESSION_TURNS_EXCEEDED',
  INVALID_AUDIO: 'INVALID_AUDIO',
  EMPTY_AUDIO: 'EMPTY_AUDIO',
  AUDIO_TOO_LARGE: 'AUDIO_TOO_LARGE',
  UNSUPPORTED_AUDIO_FORMAT: 'UNSUPPORTED_AUDIO_FORMAT',
  INVALID_AUDIO_METADATA: 'INVALID_AUDIO_METADATA',
  AUDIO_DURATION_EXCEEDED: 'AUDIO_DURATION_EXCEEDED',
  EMPTY_STT_TRANSCRIPT: 'EMPTY_STT_TRANSCRIPT',
  TRANSCRIPT_TOO_LONG: 'TRANSCRIPT_TOO_LONG',
  STT_PROVIDER_ERROR: 'STT_PROVIDER_ERROR',
  STT_TIMEOUT: 'STT_TIMEOUT',
  TTS_PROVIDER_ERROR: 'TTS_PROVIDER_ERROR',
  TTS_TIMEOUT: 'TTS_TIMEOUT',
  SPEECH_PIPELINE_TIMEOUT: 'SPEECH_PIPELINE_TIMEOUT',
  SPEECH_PAYLOAD_TOO_LARGE: 'SPEECH_PAYLOAD_TOO_LARGE',
  SPEECH_RESPONSE_TOO_LARGE: 'SPEECH_RESPONSE_TOO_LARGE',
  SPEECH_STAGING_CONFLICT: 'SPEECH_STAGING_CONFLICT',
  INTERNAL_AUTH_NOT_CONFIGURED: 'INTERNAL_AUTH_NOT_CONFIGURED',
  MISSING_INTERNAL_SIGNATURE: 'MISSING_INTERNAL_SIGNATURE',
  INVALID_INTERNAL_TIMESTAMP: 'INVALID_INTERNAL_TIMESTAMP',
  INVALID_INTERNAL_NONCE: 'INVALID_INTERNAL_NONCE',
  INVALID_INTERNAL_SIGNATURE: 'INVALID_INTERNAL_SIGNATURE',
  EXPIRED_INTERNAL_TIMESTAMP: 'EXPIRED_INTERNAL_TIMESTAMP',
  REPLAYED_INTERNAL_NONCE: 'REPLAYED_INTERNAL_NONCE',
  WEBHOOK_PAYLOAD_CONFLICT: 'WEBHOOK_PAYLOAD_CONFLICT',
  UNKNOWN_PROVIDER_CALL: 'UNKNOWN_PROVIDER_CALL',
  UNRESOLVED_PROVIDER_TERMINATION: 'UNRESOLVED_PROVIDER_TERMINATION',
  PROVIDER_TERMINATION_EXHAUSTED: 'PROVIDER_TERMINATION_EXHAUSTED',
  PROVIDER_SESSION_LOST_ON_RESTART: 'PROVIDER_SESSION_LOST_ON_RESTART',
  UNCERTAIN_DISPATCH_PYTHON_RESTART: 'UNCERTAIN_DISPATCH_PYTHON_RESTART',
  AI_ENGINE_UNAVAILABLE: 'AI_ENGINE_UNAVAILABLE',
  AI_ENGINE_TIMEOUT: 'AI_ENGINE_TIMEOUT',
  AI_ENGINE_INVALID_RESPONSE: 'AI_ENGINE_INVALID_RESPONSE',
  AI_ENGINE_EXECUTION_FAILED: 'AI_ENGINE_EXECUTION_FAILED',
  INTERNAL_CALLBACK_URL_NOT_CONFIGURED: 'INTERNAL_CALLBACK_URL_NOT_CONFIGURED',
});

class CallingError extends Error {
  constructor(message, { statusCode = 400, code = 'CALLING_ERROR', details = null, extra = null } = {}) {
    super(message);
    this.name = 'CallingError';
    this.statusCode = statusCode;
    this.code = code;
    if (details) {
      this.details = details;
    }
    if (extra) {
      this.extra = extra;
    }
  }
}

const WEEKDAY_MAP = Object.freeze({
  mon: 'mon',
  tue: 'tue',
  wed: 'wed',
  thu: 'thu',
  fri: 'fri',
  sat: 'sat',
  sun: 'sun',
});

function getTimeAndWeekdayInTimezone(date, timeZone = DEFAULT_TIMEZONE) {
  const effectiveNow = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(effectiveNow.getTime())) {
    throw new CallingError('Invalid reference timestamp for schedule evaluation.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_CALLING_SCHEDULE,
    });
  }

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(effectiveNow);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));

  const weekdayRaw = String(map.weekday || '').slice(0, 3).toLowerCase();
  const dayCode = WEEKDAY_MAP[weekdayRaw];
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);

  if (!dayCode || !ALLOWED_CALLING_DAYS.includes(dayCode) || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    throw new CallingError('Failed to resolve calling day/time in Asia/Kolkata.', {
      statusCode: 400,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_CALLING_SCHEDULE,
    });
  }

  return {
    dayCode,
    currentMinutes: hour * 60 + minute,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

/**
 * Evaluates a campaign's configured calling schedule strictly in Asia/Kolkata.
 * Does NOT assume any fixed universal legal hours (e.g. 09:00-21:00) grant permission;
 * enforces the campaign's explicit configured dates, days, and time window.
 */
function evaluateCallingScheduleWindow(campaign, now = new Date()) {
  if (!campaign) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.CAMPAIGN_NOT_FOUND,
      message: 'Campaign is required to evaluate calling schedule.',
    };
  }

  let callingWindow;
  try {
    callingWindow = validateCallingWindow(campaign.callingWindow);
  } catch (err) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_CALLING_SCHEDULE,
      message: err.message,
    };
  }

  if (callingWindow.timezone !== DEFAULT_TIMEZONE) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.NON_IST_CALLING_TIMEZONE,
      message: `Calling schedule timezone must be ${DEFAULT_TIMEZONE}. Found "${callingWindow.timezone}".`,
    };
  }

  let startDateKey;
  let endDateKey;
  let todayKey;
  let localTime;

  try {
    startDateKey = campaign.startDateKey || extractCalendarDateKey(campaign.startDate, DEFAULT_TIMEZONE, 'startDate');
    endDateKey = campaign.endDateKey || extractCalendarDateKey(campaign.endDate, DEFAULT_TIMEZONE, 'endDate');
    todayKey = getTodayCalendarDateKey(DEFAULT_TIMEZONE, now);
    localTime = getTimeAndWeekdayInTimezone(now, DEFAULT_TIMEZONE);
  } catch (err) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_CALLING_SCHEDULE,
      message: err.message,
    };
  }

  if (endDateKey < startDateKey) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.INVALID_CALLING_SCHEDULE,
      message: 'Campaign endDate precedes startDate.',
    };
  }

  if (todayKey < startDateKey || todayKey > endDateKey) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.OUTSIDE_CALLING_DATE_RANGE,
      message: `Current date (${todayKey} ${DEFAULT_TIMEZONE}) is outside campaign range (${startDateKey} to ${endDateKey}).`,
    };
  }

  if (!callingWindow.allowedDays.includes(localTime.dayCode)) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.OUTSIDE_CALLING_DAY,
      message: `Current day "${localTime.dayCode}" in ${DEFAULT_TIMEZONE} is not in campaign allowedDays.`,
    };
  }

  const startMinutes = parseTimeToMinutes(callingWindow.startTime);
  const endMinutes = parseTimeToMinutes(callingWindow.endTime);

  if (localTime.currentMinutes < startMinutes || localTime.currentMinutes >= endMinutes) {
    return {
      valid: false,
      code: CALLING_COMPLIANCE_ERRORS.OUTSIDE_CALLING_TIME_WINDOW,
      message: `Current time (${localTime.hhmm} ${DEFAULT_TIMEZONE}) is outside campaign calling window (${callingWindow.startTime}-${callingWindow.endTime}).`,
    };
  }

  return {
    valid: true,
    code: null,
    message: null,
    timezone: DEFAULT_TIMEZONE,
    todayKey,
    dayCode: localTime.dayCode,
    currentTimeHHmm: localTime.hhmm,
    startDateKey,
    endDateKey,
    callingWindow,
  };
}

function buildConsentSnapshot(lead) {
  return {
    consentStatus: lead.consentStatus,
    consentSource: String(lead.consentSource || '').trim(),
    consentEvidenceRef: String(lead.consentEvidenceRef || '').trim(),
    consentRecordedAt: lead.consentRecordedAt || null,
  };
}

function buildLinkedKnowledgeSnapshot(knowledgeDocs = []) {
  return [...knowledgeDocs]
    .sort((a, b) => String(a._id).localeCompare(String(b._id)))
    .map((doc) => ({
      knowledgeBaseId: doc._id,
      seriesId: doc.seriesId,
      version: Number(doc.version),
      type: doc.type,
      language: doc.language,
      status: doc.status,
      approvedAt: doc.approvedAt || null,
    }));
}

function computeComplianceDecisionHash(payload) {
  return computePayloadHash(payload);
}

module.exports = {
  LIVE_CALLING_ENABLED,
  RECORDING_ENABLED,
  CALL_EXECUTION_MODES,
  DEFAULT_CALLING_FREQUENCY_POLICY,
  CALLING_COMPLIANCE_ERRORS,
  CallingError,
  getTimeAndWeekdayInTimezone,
  evaluateCallingScheduleWindow,
  buildConsentSnapshot,
  buildLinkedKnowledgeSnapshot,
  computeComplianceDecisionHash,
};
