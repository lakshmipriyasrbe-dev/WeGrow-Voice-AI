export function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

export function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
  }).format(date);
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRoleLabel(role) {
  if (role === 'admin') return 'Admin';
  if (role === 'staff') return 'Staff';
  return role || 'Unknown';
}

export const STAFF_PERMISSION_OPTIONS = [
  { key: 'dashboard:read', label: 'View Workspace Overview' },
  { key: 'leads:read', label: 'View Leads' },
  { key: 'leads:opt_out', label: 'Mark Leads Do-Not-Call' },
  { key: 'campaigns:read', label: 'View Assigned Campaigns' },
  { key: 'agents:read', label: 'View Active AI Agents' },
  { key: 'knowledge:read', label: 'View Approved Knowledge' },
  { key: 'calls:read', label: 'View Calls & Transcripts' },
  { key: 'followups:update', label: 'Update Follow-ups' },
];

export const LEAD_STATUS_OPTIONS = [
  { value: 'new', label: 'New', variant: 'info' },
  { value: 'queued', label: 'Queued', variant: 'neutral' },
  { value: 'called', label: 'Called', variant: 'neutral' },
  { value: 'interested', label: 'Interested', variant: 'success' },
  { value: 'not_interested', label: 'Not Interested', variant: 'warning' },
  { value: 'callback', label: 'Callback', variant: 'warning' },
  { value: 'converted', label: 'Converted', variant: 'success' },
  { value: 'opted_out', label: 'Opted Out (DNC)', variant: 'danger' },
  { value: 'invalid', label: 'Invalid', variant: 'danger' },
];

export const LEAD_LANGUAGE_OPTIONS = [
  { value: 'unknown', label: 'Not Specified' },
  { value: 'ta', label: 'Tamil' },
  { value: 'en', label: 'English' },
  { value: 'ta-en', label: 'Tanglish' },
];

export const LEAD_SOURCE_OPTIONS = [
  { value: 'excel_upload', label: 'Excel Upload' },
  { value: 'csv_upload', label: 'CSV Upload' },
  { value: 'manual', label: 'Manual Entry' },
  { value: 'php_api', label: 'Website API' },
];

export const CONSENT_STATUS_OPTIONS = [
  { value: 'unknown', label: 'Unknown', variant: 'warning' },
  { value: 'granted', label: 'Granted', variant: 'success' },
  { value: 'opted_out', label: 'Opted Out', variant: 'danger' },
];

export function getLeadStatusMeta(status) {
  return LEAD_STATUS_OPTIONS.find((item) => item.value === status) || {
    value: status,
    label: status || 'Unknown',
    variant: 'neutral',
  };
}

export function getConsentStatusMeta(consentStatus) {
  return CONSENT_STATUS_OPTIONS.find((item) => item.value === consentStatus) || {
    value: consentStatus,
    label: consentStatus || 'Unknown',
    variant: 'neutral',
  };
}

export function getLanguageLabel(lang) {
  return LEAD_LANGUAGE_OPTIONS.find((item) => item.value === lang)?.label || lang || 'Not Specified';
}

export function getSourceLabel(source) {
  return LEAD_SOURCE_OPTIONS.find((item) => item.value === source)?.label || source || 'Unknown';
}

export const CAMPAIGN_STATUS_OPTIONS = [
  { value: 'draft', label: 'Draft', variant: 'neutral' },
  { value: 'active', label: 'Active', variant: 'success' },
  { value: 'paused', label: 'Paused', variant: 'warning' },
  { value: 'completed', label: 'Completed', variant: 'info' },
  { value: 'cancelled', label: 'Cancelled', variant: 'danger' },
];

export const CAMPAIGN_LANGUAGE_OPTIONS = [
  { value: 'ta', label: 'Tamil' },
  { value: 'en', label: 'English' },
  { value: 'ta-en', label: 'Tamil + English (Tanglish)' },
];

export const CAMPAIGN_DAY_OPTIONS = [
  { value: 'mon', label: 'Mon' },
  { value: 'tue', label: 'Tue' },
  { value: 'wed', label: 'Wed' },
  { value: 'thu', label: 'Thu' },
  { value: 'fri', label: 'Fri' },
  { value: 'sat', label: 'Sat' },
  { value: 'sun', label: 'Sun' },
];

export const DEFAULT_CAMPAIGN_TIMEZONE = 'Asia/Kolkata';

export const CAMPAIGN_TIMEZONE_OPTIONS = [
  { value: 'Asia/Kolkata', label: 'Asia/Kolkata (IST)' },
  { value: 'UTC', label: 'UTC' },
];

export function getCampaignStatusMeta(status) {
  return (
    CAMPAIGN_STATUS_OPTIONS.find((item) => item.value === status) || {
      value: status,
      label: status || 'Unknown',
      variant: 'neutral',
    }
  );
}

export function getCampaignLanguageLabel(language) {
  return (
    CAMPAIGN_LANGUAGE_OPTIONS.find((item) => item.value === language)?.label ||
    language ||
    'Unknown'
  );
}

const EXCLUSION_REASON_LABELS = {
  do_not_call: 'Do-Not-Call',
  opted_out: 'Opted Out',
  invalid: 'Invalid Lead',
  converted: 'Already Converted',
};

export function getExclusionReasonLabel(reason) {
  return EXCLUSION_REASON_LABELS[reason] || reason || 'Excluded';
}

export function extractDateKey(value) {
  if (!value) return '';
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim());
  return match ? match[1] : '';
}

/**
 * Formats a YYYY-MM-DD calendar date key without allowing local browser timezone
 * offsets to shift the selected calendar day.
 */
export function formatCalendarDateKey(dateOrKey) {
  const key = extractDateKey(dateOrKey);
  if (!key) return '—';
  const [year, month, day] = key.split('-').map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(utcDate.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    timeZone: 'UTC',
  }).format(utcDate);
}

export function getTodayDateKeyInTimezone(timeZone = DEFAULT_CAMPAIGN_TIMEZONE) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || DEFAULT_CAMPAIGN_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${map.year}-${map.month}-${map.day}`;
  } catch {
    return extractDateKey(new Date().toISOString());
  }
}

export function isFutureCalendarDateKey(dateKey, timeZone = DEFAULT_CAMPAIGN_TIMEZONE) {
  const key = extractDateKey(dateKey);
  if (!key) return false;
  return key > getTodayDateKeyInTimezone(timeZone);
}

export function formatCallingDays(days = []) {
  if (!Array.isArray(days) || days.length === 0) return '—';
  const map = new Map(CAMPAIGN_DAY_OPTIONS.map((d) => [d.value, d.label]));
  return days.map((d) => map.get(d) || d).join(', ');
}

export const KNOWLEDGE_TYPE_OPTIONS = [
  { value: 'course', label: 'Course' },
  { value: 'faq', label: 'FAQ' },
  { value: 'policy', label: 'Policy' },
];

export const KNOWLEDGE_STATUS_OPTIONS = [
  { value: 'draft', label: 'Draft', variant: 'warning' },
  { value: 'approved', label: 'Approved', variant: 'success' },
  { value: 'archived', label: 'Archived', variant: 'neutral' },
];

export const KNOWLEDGE_POLICY_CATEGORY_OPTIONS = [
  { value: 'fees_payment', label: 'Fees & Payment Rules' },
  { value: 'calling_hours', label: 'Calling Hours' },
  { value: 'admission_rules', label: 'Admission Rules' },
  { value: 'placement_disclaimer', label: 'Placement Guidance Disclaimer' },
  { value: 'general', label: 'General Policy' },
];

export const AGENT_LANGUAGE_OPTIONS = [
  { value: 'ta', label: 'Tamil' },
  { value: 'en', label: 'English' },
  { value: 'ta-en', label: 'Tamil-English (Tanglish)' },
];

export const AGENT_LANGUAGE_SWITCH_OPTIONS = [
  { value: 'auto_detect', label: 'Auto-Detect Student Language' },
  { value: 'tanglish_preferred', label: 'Prefer Tanglish Blend' },
  { value: 'strict_selected', label: 'Strict Primary Language' },
];

export const AGENT_STATUS_OPTIONS = [
  { value: 'draft', label: 'Draft', variant: 'neutral' },
  { value: 'active', label: 'Active', variant: 'success' },
  { value: 'inactive', label: 'Inactive', variant: 'warning' },
  { value: 'archived', label: 'Archived', variant: 'danger' },
];

export function getKnowledgeTypeLabel(type) {
  return KNOWLEDGE_TYPE_OPTIONS.find((item) => item.value === type)?.label || type || 'Unknown';
}

export function getKnowledgeStatusMeta(status) {
  return (
    KNOWLEDGE_STATUS_OPTIONS.find((item) => item.value === status) || {
      value: status,
      label: status || 'Unknown',
      variant: 'neutral',
    }
  );
}

export function getAgentStatusMeta(status) {
  return (
    AGENT_STATUS_OPTIONS.find((item) => item.value === status) || {
      value: status,
      label: status || 'Unknown',
      variant: 'neutral',
    }
  );
}

export function getAgentLanguageLabel(language) {
  return (
    AGENT_LANGUAGE_OPTIONS.find((item) => item.value === language)?.label || language || 'Unknown'
  );
}

export function createIdempotencyKey(prefix = 'wg') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export const CALL_SESSION_STATUS_OPTIONS = [
  { value: 'prepared', label: 'Prepared / Active', variant: 'info' },
  { value: 'blocked', label: 'Blocked', variant: 'warning' },
  { value: 'interrupted', label: 'Interrupted', variant: 'warning' },
  { value: 'completed', label: 'Completed', variant: 'success' },
  { value: 'cancelled', label: 'Cancelled', variant: 'danger' },
  { value: 'failed', label: 'Failed', variant: 'danger' },
];

export const CALL_TELEPHONY_STATE_OPTIONS = [
  { value: 'not_applicable', label: 'Not Applicable', variant: 'neutral' },
  { value: 'initiating', label: 'Initiating', variant: 'info' },
  { value: 'initiated', label: 'Initiated', variant: 'info' },
  { value: 'ringing', label: 'Ringing', variant: 'info' },
  { value: 'answered', label: 'Answered', variant: 'success' },
  { value: 'in_progress', label: 'In Progress', variant: 'success' },
  { value: 'handover', label: 'Human Handover', variant: 'warning' },
  { value: 'opted_out', label: 'Opted Out', variant: 'danger' },
  { value: 'completed', label: 'Completed', variant: 'success' },
  { value: 'busy', label: 'Busy', variant: 'warning' },
  { value: 'no_answer', label: 'No Answer', variant: 'warning' },
  { value: 'rejected', label: 'Rejected', variant: 'danger' },
  { value: 'failed', label: 'Failed', variant: 'danger' },
  { value: 'cancelled', label: 'Cancelled', variant: 'danger' },
  { value: 'interrupted', label: 'Interrupted', variant: 'warning' },
];

export const CALL_FOLLOW_UP_STATUS_OPTIONS = [
  { value: 'pending', label: 'Pending', variant: 'warning' },
  { value: 'scheduled', label: 'Scheduled', variant: 'info' },
  { value: 'completed', label: 'Completed', variant: 'success' },
  { value: 'not_required', label: 'Not Required', variant: 'neutral' },
];

export const CALL_OUTCOME_OPTIONS = [
  { value: 'pending', label: 'Pending' },
  { value: 'prepared_dry_run', label: 'Prepared (Dry Run)' },
  { value: 'blocked_compliance', label: 'Blocked (Compliance)' },
  { value: 'interrupted', label: 'Interrupted' },
  { value: 'cancelled', label: 'Cancelled' },
  { value: 'failed', label: 'Failed' },
  { value: 'simulated_completed', label: 'Simulated Completed' },
  { value: 'simulated_failed', label: 'Simulated Failed' },
];

export function getCallSessionStatusMeta(status) {
  return (
    CALL_SESSION_STATUS_OPTIONS.find((item) => item.value === status) || {
      value: status,
      label: status || 'Unknown',
      variant: 'neutral',
    }
  );
}

export function getTelephonyStateMeta(state) {
  return (
    CALL_TELEPHONY_STATE_OPTIONS.find((item) => item.value === state) || {
      value: state,
      label: state || 'Unknown',
      variant: 'neutral',
    }
  );
}

export function getFollowUpStatusMeta(status) {
  return (
    CALL_FOLLOW_UP_STATUS_OPTIONS.find((item) => item.value === status) || {
      value: status,
      label: status || 'Pending',
      variant: 'neutral',
    }
  );
}

export function getCallOutcomeLabel(outcome) {
  return CALL_OUTCOME_OPTIONS.find((item) => item.value === outcome)?.label || outcome || '—';
}

export function formatDurationSeconds(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds)) || Number(seconds) < 0) {
    return '—';
  }
  const totalSeconds = Math.round(Number(seconds));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}m ${secs}s`;
}

export function getCallAttemptStatusMeta(status) {
  const map = {
    prepared: { label: 'Prepared', variant: 'info' },
    ringing: { label: 'Ringing', variant: 'info' },
    answered: { label: 'Answered', variant: 'success' },
    busy: { label: 'Busy', variant: 'warning' },
    no_answer: { label: 'No Answer', variant: 'warning' },
    rejected: { label: 'Rejected', variant: 'danger' },
    completed: { label: 'Completed', variant: 'success' },
    simulated_completed: { label: 'Simulated Completed', variant: 'success' },
    failed: { label: 'Failed', variant: 'danger' },
    cancelled: { label: 'Cancelled', variant: 'danger' },
    interrupted: { label: 'Interrupted', variant: 'warning' },
    blocked: { label: 'Blocked', variant: 'warning' },
  };
  return map[status] || { label: status || 'Unknown', variant: 'neutral' };
}
