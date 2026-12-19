const DEFAULT_TIMEZONE = 'Asia/Kolkata';

const ALLOWED_CALLING_DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
const DEFAULT_ALLOWED_DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

function isValidIanaTimezone(timezone) {
  if (typeof timezone !== 'string') return false;
  const trimmed = timezone.trim();
  if (!trimmed || /^[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch (_err) {
    return false;
  }
}

function getDatePartsInTimezone(date, timeZone = DEFAULT_TIMEZONE) {
  if (!isValidIanaTimezone(timeZone)) {
    const err = new Error(`Invalid IANA timezone: ${timeZone}`);
    err.statusCode = 400;
    throw err;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function getTodayCalendarDateKey(timeZone = DEFAULT_TIMEZONE, now = new Date()) {
  const effectiveNow = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(effectiveNow.getTime())) {
    const err = new Error('Invalid reference timestamp.');
    err.statusCode = 400;
    throw err;
  }
  return getDatePartsInTimezone(effectiveNow, timeZone);
}

function assertValidCalendarDateKey(dateKey, fieldName = 'date') {
  const match = DATE_ONLY_REGEX.exec(String(dateKey || '').trim());
  if (!match) {
    const err = new Error(`${fieldName} must be a valid calendar date (YYYY-MM-DD).`);
    err.statusCode = 400;
    throw err;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    const err = new Error(`${fieldName} is not a valid calendar date.`);
    err.statusCode = 400;
    throw err;
  }
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/**
 * Extracts a YYYY-MM-DD calendar date in the campaign timezone without letting
 * UTC conversion shift midnight local timestamps backward by one day.
 */
function extractCalendarDateKey(input, timeZone = DEFAULT_TIMEZONE, fieldName = 'date') {
  if (!isValidIanaTimezone(timeZone)) {
    const err = new Error(`Invalid calling window timezone: ${timeZone}`);
    err.statusCode = 400;
    throw err;
  }

  if (input === undefined || input === null || input === '') {
    const err = new Error(`${fieldName} is required.`);
    err.statusCode = 400;
    throw err;
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (DATE_ONLY_REGEX.test(trimmed)) {
      return assertValidCalendarDateKey(trimmed, fieldName);
    }

    // Only accept unambiguous ISO-8601 timestamps with explicit time/offset when given a string
    if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      const err = new Error(`${fieldName} must be a valid calendar date (YYYY-MM-DD).`);
      err.statusCode = 400;
      throw err;
    }

    // If midnight ISO string at UTC zero (e.g. canonical stored date), keep its UTC calendar date
    const utcMidnightMatch = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z$/i.exec(trimmed);
    if (utcMidnightMatch) {
      return assertValidCalendarDateKey(utcMidnightMatch[1], fieldName);
    }
  }

  const parsed = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(parsed.getTime())) {
    const err = new Error(`${fieldName} must be a valid date.`);
    err.statusCode = 400;
    throw err;
  }

  return getDatePartsInTimezone(parsed, timeZone);
}

function calendarDateKeyToUtcMidnight(dateKey, fieldName = 'date') {
  const validKey = assertValidCalendarDateKey(dateKey, fieldName);
  return new Date(`${validKey}T00:00:00.000Z`);
}

function normalizeCampaignCalendarDate(input, timeZone = DEFAULT_TIMEZONE, fieldName = 'date') {
  const dateKey = extractCalendarDateKey(input, timeZone, fieldName);
  return {
    dateKey,
    date: calendarDateKeyToUtcMidnight(dateKey, fieldName),
  };
}

function isValidTimeHHmm(value) {
  return typeof value === 'string' && TIME_HHMM_REGEX.test(value.trim());
}

function parseTimeToMinutes(hhmm) {
  const match = TIME_HHMM_REGEX.exec(String(hhmm || '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function validateCallingWindow(windowInput = {}) {
  const raw = windowInput && typeof windowInput === 'object' ? windowInput : {};
  const timezone = raw.timezone ? String(raw.timezone).trim() : DEFAULT_TIMEZONE;

  if (!isValidIanaTimezone(timezone)) {
    const err = new Error(`Invalid calling window timezone "${timezone}".`);
    err.statusCode = 400;
    throw err;
  }

  const startTime = raw.startTime !== undefined ? String(raw.startTime).trim() : '09:30';
  const endTime = raw.endTime !== undefined ? String(raw.endTime).trim() : '19:30';

  if (!isValidTimeHHmm(startTime)) {
    const err = new Error('callingWindow.startTime must be in 24-hour HH:mm format.');
    err.statusCode = 400;
    throw err;
  }

  if (!isValidTimeHHmm(endTime)) {
    const err = new Error('callingWindow.endTime must be in 24-hour HH:mm format.');
    err.statusCode = 400;
    throw err;
  }

  const startMinutes = parseTimeToMinutes(startTime);
  const endMinutes = parseTimeToMinutes(endTime);
  if (endMinutes <= startMinutes) {
    const err = new Error('callingWindow.endTime must be later than callingWindow.startTime.');
    err.statusCode = 400;
    throw err;
  }

  let allowedDays = [...DEFAULT_ALLOWED_DAYS];
  if (raw.allowedDays !== undefined) {
    if (!Array.isArray(raw.allowedDays) || raw.allowedDays.length === 0) {
      const err = new Error('callingWindow.allowedDays must contain at least one calling day.');
      err.statusCode = 400;
      throw err;
    }
    const normalizedDays = [...new Set(raw.allowedDays.map((d) => String(d).trim().toLowerCase()))];
    const invalidDay = normalizedDays.find((d) => !ALLOWED_CALLING_DAYS.includes(d));
    if (invalidDay) {
      const err = new Error(`Invalid calling day "${invalidDay}".`);
      err.statusCode = 400;
      throw err;
    }
    allowedDays = normalizedDays;
  }

  return {
    startTime,
    endTime,
    timezone,
    allowedDays,
  };
}

function validateCampaignSchedule({ startDate, endDate, callingWindow } = {}) {
  const normalizedWindow = validateCallingWindow(callingWindow);
  const start = normalizeCampaignCalendarDate(startDate, normalizedWindow.timezone, 'startDate');
  const end = normalizeCampaignCalendarDate(endDate, normalizedWindow.timezone, 'endDate');

  if (end.dateKey < start.dateKey) {
    const err = new Error('endDate must be on or after startDate.');
    err.statusCode = 400;
    throw err;
  }

  return {
    startDate: start.date,
    startDateKey: start.dateKey,
    endDate: end.date,
    endDateKey: end.dateKey,
    callingWindow: normalizedWindow,
  };
}

function isFutureStartDate(startDateOrKey, timeZone = DEFAULT_TIMEZONE, now = new Date()) {
  const startDateKey = DATE_ONLY_REGEX.test(String(startDateOrKey || '').trim())
    ? assertValidCalendarDateKey(startDateOrKey, 'startDate')
    : extractCalendarDateKey(startDateOrKey, timeZone, 'startDate');
  const todayKey = getTodayCalendarDateKey(timeZone, now);
  return startDateKey > todayKey;
}

function resolveCampaignDateKeys(campaign) {
  const timezone = campaign?.callingWindow?.timezone || DEFAULT_TIMEZONE;
  const startDateKey = campaign?.startDateKey
    ? assertValidCalendarDateKey(campaign.startDateKey, 'startDateKey')
    : extractCalendarDateKey(campaign?.startDate, timezone, 'startDate');
  const endDateKey = campaign?.endDateKey
    ? assertValidCalendarDateKey(campaign.endDateKey, 'endDateKey')
    : extractCalendarDateKey(campaign?.endDate, timezone, 'endDate');
  return { timezone, startDateKey, endDateKey };
}

function evaluateCampaignScheduleForActivation(campaign, now = new Date()) {
  const { timezone, startDateKey, endDateKey } = resolveCampaignDateKeys(campaign);
  const callingWindow = validateCallingWindow(campaign?.callingWindow);

  if (endDateKey < startDateKey) {
    return {
      allowed: false,
      code: 'INVALID_DATE_RANGE',
      message: 'Campaign endDate must be on or after startDate.',
      timezone,
      startDateKey,
      endDateKey,
    };
  }

  const todayKey = getTodayCalendarDateKey(callingWindow.timezone, now);
  if (todayKey < startDateKey) {
    return {
      allowed: false,
      code: 'BEFORE_START_DATE',
      message: `Campaign cannot be activated before its start date (${startDateKey} ${callingWindow.timezone}).`,
      timezone: callingWindow.timezone,
      todayKey,
      startDateKey,
      endDateKey,
    };
  }

  if (todayKey > endDateKey) {
    return {
      allowed: false,
      code: 'AFTER_END_DATE',
      message: `Campaign cannot be activated after its end date (${endDateKey} ${callingWindow.timezone}).`,
      timezone: callingWindow.timezone,
      todayKey,
      startDateKey,
      endDateKey,
    };
  }

  return {
    allowed: true,
    code: null,
    message: null,
    timezone: callingWindow.timezone,
    todayKey,
    startDateKey,
    endDateKey,
  };
}

function evaluateCampaignScheduleForResume(campaign, now = new Date()) {
  const { timezone, startDateKey, endDateKey } = resolveCampaignDateKeys(campaign);
  const callingWindow = validateCallingWindow(campaign?.callingWindow);
  const todayKey = getTodayCalendarDateKey(callingWindow.timezone, now);

  if (todayKey < startDateKey) {
    return {
      allowed: false,
      code: 'BEFORE_START_DATE',
      message: `Campaign cannot be resumed before its start date (${startDateKey} ${callingWindow.timezone}).`,
      timezone: callingWindow.timezone,
      todayKey,
      startDateKey,
      endDateKey,
    };
  }

  if (todayKey > endDateKey) {
    return {
      allowed: false,
      code: 'AFTER_END_DATE',
      message: `Campaign cannot be resumed after its end date (${endDateKey} ${timezone}).`,
      timezone: callingWindow.timezone,
      todayKey,
      startDateKey,
      endDateKey,
    };
  }

  return {
    allowed: true,
    code: null,
    message: null,
    timezone: callingWindow.timezone,
    todayKey,
    startDateKey,
    endDateKey,
  };
}

module.exports = {
  DEFAULT_TIMEZONE,
  ALLOWED_CALLING_DAYS,
  DEFAULT_ALLOWED_DAYS,
  isValidIanaTimezone,
  getTodayCalendarDateKey,
  assertValidCalendarDateKey,
  extractCalendarDateKey,
  calendarDateKeyToUtcMidnight,
  normalizeCampaignCalendarDate,
  isValidTimeHHmm,
  parseTimeToMinutes,
  validateCallingWindow,
  validateCampaignSchedule,
  isFutureStartDate,
  evaluateCampaignScheduleForActivation,
  evaluateCampaignScheduleForResume,
};
