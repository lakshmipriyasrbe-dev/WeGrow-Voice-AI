import { useEffect, useRef, useState } from 'react';
import { ClipboardCheck, Save } from 'lucide-react';
import { getCallServiceErrorMessage, updateCallFollowUp } from '../../services/callService';
import {
  CALL_FOLLOW_UP_STATUS_OPTIONS,
  formatDateTime,
  getFollowUpStatusMeta,
} from '../../utils/formatters';
import StatusBadge from '../StatusBadge';

const MAX_FOLLOWUP_NOTES_LENGTH = 600;
const VALID_FOLLOWUP_STATUSES = new Set(CALL_FOLLOW_UP_STATUS_OPTIONS.map((opt) => opt.value));

export default function CallFollowUpForm({
  callSessionId,
  initialStatus = 'pending',
  initialNotes = '',
  followUpUpdatedAt = null,
  canUpdate = false,
  onSaved = null,
}) {
  const [followUpStatus, setFollowUpStatus] = useState(initialStatus || 'pending');
  const [followUpNotes, setFollowUpNotes] = useState(initialNotes || '');
  const [isSaving, setIsSaving] = useState(false);
  const [validationError, setValidationError] = useState('');
  const [apiError, setApiError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const syncedSessionRef = useRef(callSessionId);
  const dirtyRef = useRef(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    const sessionChanged = syncedSessionRef.current !== callSessionId;
    if (sessionChanged || !dirtyRef.current) {
      syncedSessionRef.current = callSessionId;
      setFollowUpStatus(initialStatus || 'pending');
      setFollowUpNotes(initialNotes || '');
      if (sessionChanged) {
        dirtyRef.current = false;
        setValidationError('');
        setApiError('');
        setSuccessMessage('');
      }
    }
  }, [callSessionId, initialStatus, initialNotes]);

  const notesLength = followUpNotes.length;
  const isNotesTooLong = notesLength > MAX_FOLLOWUP_NOTES_LENGTH;
  const currentBadgeMeta = getFollowUpStatusMeta(initialStatus);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!canUpdate || submittingRef.current || isSaving) {
      return;
    }

    setValidationError('');
    setApiError('');
    setSuccessMessage('');

    if (!VALID_FOLLOWUP_STATUSES.has(followUpStatus)) {
      setValidationError('Please select a valid follow-up status.');
      return;
    }

    if (followUpNotes.length > MAX_FOLLOWUP_NOTES_LENGTH) {
      setValidationError(
        `Follow-up notes cannot exceed ${MAX_FOLLOWUP_NOTES_LENGTH} characters.`
      );
      return;
    }

    submittingRef.current = true;
    setIsSaving(true);
    try {
      const response = await updateCallFollowUp(callSessionId, {
        followUpStatus,
        followUpNotes,
      });
      dirtyRef.current = false;
      setSuccessMessage('Follow-up status updated successfully.');
      if (typeof onSaved === 'function') {
        await onSaved(response?.callSession || null);
      }
    } catch (err) {
      // Preserve user-entered followUpStatus & followUpNotes on failure
      setApiError(getCallServiceErrorMessage(err, 'Failed to update follow-up status.'));
    } finally {
      submittingRef.current = false;
      setIsSaving(false);
    }
  }

  return (
    <section
      aria-label="Follow-up Tracking"
      className="rounded-xl border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-2.5">
          <ClipboardCheck className="h-5 w-5 text-indigo-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Follow-up Tracking</h2>
            <p className="text-xs text-slate-500">
              Updates per-call follow-up state on this call session only
            </p>
          </div>
        </div>
        <StatusBadge variant={currentBadgeMeta.variant}>{currentBadgeMeta.label}</StatusBadge>
      </div>

      <div className="space-y-4 p-5">
        {followUpUpdatedAt && (
          <p className="text-xs text-slate-500">
            Last updated: {formatDateTime(followUpUpdatedAt)}
          </p>
        )}

        {!canUpdate ? (
          <div className="space-y-3">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700">
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Follow-up Notes
              </p>
              <p className="mt-1 whitespace-pre-wrap">
                {initialNotes ? initialNotes : 'No follow-up notes recorded.'}
              </p>
            </div>
            <p className="text-xs text-slate-500">
              Read-only view. The <code className="font-mono">followups:update</code> permission is
              required to update follow-up status or notes.
            </p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            {successMessage && (
              <div
                role="status"
                className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-800"
              >
                {successMessage}
              </div>
            )}

            {(validationError || apiError) && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800"
              >
                {validationError || apiError}
              </div>
            )}

            <div>
              <label
                htmlFor="followup-status-select"
                className="block text-xs font-semibold uppercase tracking-wide text-slate-600"
              >
                Follow-up Status
              </label>
              <select
                id="followup-status-select"
                value={followUpStatus}
                disabled={isSaving}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setFollowUpStatus(e.target.value);
                  setValidationError('');
                  setSuccessMessage('');
                }}
                className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none disabled:bg-slate-100"
              >
                {CALL_FOLLOW_UP_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="followup-notes-input"
                  className="block text-xs font-semibold uppercase tracking-wide text-slate-600"
                >
                  Follow-up Notes
                </label>
                <span
                  data-testid="followup-notes-count"
                  className={`text-xs font-medium ${
                    isNotesTooLong ? 'text-rose-600' : 'text-slate-500'
                  }`}
                >
                  {notesLength} / {MAX_FOLLOWUP_NOTES_LENGTH}
                </span>
              </div>
              <textarea
                id="followup-notes-input"
                rows={4}
                value={followUpNotes}
                disabled={isSaving}
                aria-invalid={isNotesTooLong || undefined}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setFollowUpNotes(e.target.value);
                  setValidationError('');
                  setSuccessMessage('');
                }}
                placeholder="Enter counselor follow-up notes (no sensitive PII, max 600 characters)..."
                className={`mt-1.5 w-full rounded-lg border px-3 py-2 text-sm text-slate-900 focus:outline-none disabled:bg-slate-100 ${
                  isNotesTooLong
                    ? 'border-rose-400 focus:border-rose-500'
                    : 'border-slate-300 focus:border-indigo-500'
                }`}
              />
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={isSaving}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Save className="h-4 w-4" />
                {isSaving ? 'Saving...' : 'Save Follow-up'}
              </button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
