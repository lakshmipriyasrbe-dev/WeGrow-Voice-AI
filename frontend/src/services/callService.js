import api, { extractApiErrorMessage } from './api';

/**
 * Strips undefined, null, and blank string query parameters while preserving
 * valid boolean flags and pagination values accepted by GET /api/calls.
 */
export function buildCallHistoryQueryParams(params = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      clean[key] = trimmed;
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

/**
 * Fetches paginated, server-scoped CallSession summaries from GET /api/calls.
 * Uses the shared cookie + CSRF Axios client (`api.js`).
 */
export async function listCalls(params = {}) {
  const cleanParams = buildCallHistoryQueryParams(params);
  const response = await api.get('/calls', { params: cleanParams });
  return response.data;
}

/**
 * Fetches sanitized call session details, masked lead summary, campaign, agent,
 * attempts timeline, and turn count from GET /api/calls/:callSessionId.
 */
export async function getCallDetail(callSessionId) {
  const response = await api.get(`/calls/${encodeURIComponent(callSessionId)}`);
  return response.data;
}

/**
 * Fetches chronological conversation turns using afterSequence/limit cursor pagination
 * from GET /api/calls/:callSessionId/turns.
 */
export async function listCallTurns(callSessionId, { limit = 50, afterSequence = 0 } = {}) {
  const cleanParams = buildCallHistoryQueryParams({ limit, afterSequence });
  const response = await api.get(`/calls/${encodeURIComponent(callSessionId)}/turns`, {
    params: cleanParams,
  });
  return response.data;
}

/**
 * Updates per-call follow-up status and notes via PATCH /api/calls/:callSessionId/followup.
 * Strictly sends only supported contract fields (`followUpStatus`, optional `followUpNotes`).
 */
export async function updateCallFollowUp(callSessionId, { followUpStatus, followUpNotes } = {}) {
  const payload = { followUpStatus };
  if (followUpNotes !== undefined) {
    payload.followUpNotes = String(followUpNotes).trim();
  }
  const response = await api.patch(
    `/calls/${encodeURIComponent(callSessionId)}/followup`,
    payload
  );
  return response.data;
}

export function getCallServiceErrorMessage(
  error,
  fallback = 'Failed to load call history.'
) {
  return extractApiErrorMessage(error, fallback);
}
