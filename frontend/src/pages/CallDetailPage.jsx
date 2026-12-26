import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Bot,
  Contact,
  History,
  Megaphone,
  PhoneCall,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getCallDetail, getCallServiceErrorMessage } from '../services/callService';
import {
  formatCalendarDateKey,
  formatDateTime,
  formatDurationSeconds,
  getCallAttemptStatusMeta,
  getCallOutcomeLabel,
  getCallSessionStatusMeta,
  getCampaignLanguageLabel,
  getCampaignStatusMeta,
  getConsentStatusMeta,
  getLanguageLabel,
  getLeadStatusMeta,
  getTelephonyStateMeta,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import CallFollowUpForm from '../components/calls/CallFollowUpForm';
import CallTranscriptViewer from '../components/calls/CallTranscriptViewer';

export default function CallDetailPage() {
  const { callSessionId } = useParams();
  const { user } = useAuth();
  const permissions = new Set(user?.permissions || []);
  const canUpdateFollowUp = permissions.has('followups:update');
  const canReadCampaigns = permissions.has('campaigns:read');

  const [detail, setDetail] = useState(null);
  const [latestTurnOutcomeSummary, setLatestTurnOutcomeSummary] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [errorStatus, setErrorStatus] = useState(null);

  const loadCallDetail = useCallback(
    async ({ background = false } = {}) => {
      if (!callSessionId) return;
      if (background) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setErrorMessage('');
      setErrorStatus(null);

      try {
        const data = await getCallDetail(callSessionId);
        setDetail(data || null);
      } catch (err) {
        const status = err?.response?.status || null;
        setErrorStatus(status);
        setErrorMessage(
          getCallServiceErrorMessage(err, 'Failed to load call session details.')
        );
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    },
    [callSessionId]
  );

  useEffect(() => {
    setDetail(null);
    setLatestTurnOutcomeSummary(null);
    loadCallDetail({ background: false });
  }, [loadCallDetail]);

  if (isLoading) {
    return (
      <div className="space-y-6" aria-label="Loading call details">
        <div className="h-5 w-40 animate-pulse rounded bg-slate-200" />
        <div className="h-24 w-full animate-pulse rounded-xl bg-slate-100" />
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="h-52 animate-pulse rounded-xl bg-slate-100" />
          <div className="h-52 animate-pulse rounded-xl bg-slate-100" />
        </div>
      </div>
    );
  }

  if (errorStatus === 403) {
    return (
      <div className="space-y-4">
        <Link
          to="/calls"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Call History
        </Link>
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800"
        >
          <h1 className="text-lg font-semibold">Access Restricted</h1>
          <p className="mt-1">
            {errorMessage || 'You do not have permission to view this call session.'}
          </p>
        </div>
      </div>
    );
  }

  if (errorStatus === 404 || (!errorMessage && !detail?.callSession)) {
    return (
      <div className="space-y-4">
        <Link
          to="/calls"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Call History
        </Link>
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center shadow-xs">
          <h1 className="text-lg font-semibold text-slate-900">Call Session Not Found</h1>
          <p className="mt-1 text-sm text-slate-500">
            {errorMessage || 'The requested call session could not be found.'}
          </p>
        </div>
      </div>
    );
  }

  if (errorMessage && !detail?.callSession) {
    return (
      <div className="space-y-4">
        <Link
          to="/calls"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Call History
        </Link>
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={() => loadCallDetail({ background: false })}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const callSession = detail.callSession;
  const campaign = detail.campaign;
  const lead = detail.lead;
  const agent = detail.agent;
  const attempts = Array.isArray(detail.attempts) ? detail.attempts : [];
  const turnsCount = typeof detail.turnsCount === 'number' ? detail.turnsCount : null;

  const sessionMeta = getCallSessionStatusMeta(callSession.status);
  const telephonyMeta = getTelephonyStateMeta(callSession.telephonyState);
  const leadStatusMeta = lead ? getLeadStatusMeta(lead.status) : null;
  const leadConsentMeta = lead ? getConsentStatusMeta(lead.consentStatus) : null;
  const campaignStatusMeta = campaign ? getCampaignStatusMeta(campaign.status) : null;
  const displayMaskedMobile = lead?.maskedMobile || callSession.maskedMobile || '—';
  const displayOutcomeSummary = callSession.outcomeSummary || latestTurnOutcomeSummary;

  return (
    <div className="space-y-6">
      {/* Top Breadcrumb + Header */}
      <div className="space-y-3">
        <Link
          to="/calls"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Call History
        </Link>

        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
                Call Details
              </h1>
              <StatusBadge variant={sessionMeta.variant}>{sessionMeta.label}</StatusBadge>
              <StatusBadge variant={telephonyMeta.variant}>{telephonyMeta.label}</StatusBadge>
              {callSession.requiresHumanHandover && (
                <StatusBadge variant="warning">Handover Required</StatusBadge>
              )}
              {callSession.optOutDetected && (
                <StatusBadge variant="danger">Opted Out</StatusBadge>
              )}
            </div>
            <p className="mt-1 font-mono text-xs text-slate-500">
              Call Reference: {callSession._id}
            </p>
          </div>

          <button
            type="button"
            onClick={() => loadCallDetail({ background: true })}
            disabled={isRefreshing}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Simulated-mode Safety Banner */}
      <div
        role="note"
        className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs font-medium text-amber-900"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
        <span>
          Simulated Mode – Live Calling and Recording Disabled. Audio playback, PSTN calling, and
          unmasked student phone numbers are disabled.
        </span>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {errorMessage}
        </div>
      )}

      {/* Call Overview + Student + Campaign/Agent */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Call Overview */}
        <section
          aria-label="Call Overview"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
            <PhoneCall className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">Call Overview</h2>
          </div>

          <dl className="mt-3 space-y-2.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Outcome</dt>
              <dd className="font-medium text-slate-900">
                {getCallOutcomeLabel(callSession.outcome)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Execution Mode</dt>
              <dd className="font-mono text-slate-800">{callSession.executionMode || '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Provider</dt>
              <dd className="font-mono text-slate-800">
                {callSession.telephonyProvider || 'simulated'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Stage / Language</dt>
              <dd className="font-medium text-slate-900">
                {callSession.conversationStage || '—'} ({callSession.conversationLanguage || '—'})
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Turns</dt>
              <dd className="font-medium text-slate-900">
                {turnsCount ?? callSession.simulatedTurnCount ?? 0}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Start Time</dt>
              <dd className="text-slate-800">{formatDateTime(callSession.startedAt)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Answered Time</dt>
              <dd className="text-slate-800">{formatDateTime(callSession.answeredAt)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">End Time</dt>
              <dd className="text-slate-800">{formatDateTime(callSession.endedAt)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Duration</dt>
              <dd className="font-semibold text-slate-900">
                {formatDurationSeconds(callSession.durationSeconds)}
              </dd>
            </div>
            {callSession.hangupCause && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Hangup Cause</dt>
                <dd className="font-mono text-slate-800">{callSession.hangupCause}</dd>
              </div>
            )}
            {callSession.failureCode && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Failure Code</dt>
                <dd className="font-mono text-rose-700">{callSession.failureCode}</dd>
              </div>
            )}
          </dl>
        </section>

        {/* Student & Masked Contact Details */}
        <section
          aria-label="Student Details"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
            <Contact className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">Student Reference</h2>
          </div>

          <dl className="mt-3 space-y-2.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Student Name</dt>
              <dd className="font-medium text-slate-900">
                {lead?.studentName || callSession.studentName || '—'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Masked Mobile</dt>
              <dd className="font-mono font-medium text-slate-900">{displayMaskedMobile}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Course Interest</dt>
              <dd className="text-slate-800">{lead?.course || '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Qualification</dt>
              <dd className="text-slate-800">{lead?.qualification || '—'}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Preferred Language</dt>
              <dd className="text-slate-800">
                {lead?.preferredLanguage ? getLanguageLabel(lead.preferredLanguage) : '—'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Lead Status</dt>
              <dd>
                {leadStatusMeta ? (
                  <StatusBadge variant={leadStatusMeta.variant}>{leadStatusMeta.label}</StatusBadge>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Calling Consent</dt>
              <dd>
                {leadConsentMeta ? (
                  <StatusBadge variant={leadConsentMeta.variant}>
                    {leadConsentMeta.label}
                  </StatusBadge>
                ) : (
                  '—'
                )}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Do-Not-Call</dt>
              <dd>
                {lead?.doNotCall || callSession.optOutDetected ? (
                  <StatusBadge variant="danger">Opted Out / DNC</StatusBadge>
                ) : (
                  <StatusBadge variant="neutral">No</StatusBadge>
                )}
              </dd>
            </div>
          </dl>
        </section>

        {/* Campaign & AI Agent Information */}
        <section
          aria-label="Campaign and Agent"
          className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
        >
          <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
            <Megaphone className="h-4 w-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-slate-900">Campaign &amp; AI Agent</h2>
          </div>

          <div className="mt-3 space-y-4 text-xs">
            <dl className="space-y-2">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Campaign</dt>
                <dd className="text-right font-medium text-slate-900">
                  {campaign?._id && canReadCampaigns ? (
                    <Link
                      to={`/campaigns/${campaign._id}`}
                      className="text-indigo-600 hover:text-indigo-700 hover:underline"
                    >
                      {campaign.name}
                    </Link>
                  ) : (
                    campaign?.name || callSession.campaignName || '—'
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Campaign Status</dt>
                <dd>
                  {campaignStatusMeta ? (
                    <StatusBadge variant={campaignStatusMeta.variant}>
                      {campaignStatusMeta.label}
                    </StatusBadge>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Campaign Language</dt>
                <dd className="text-slate-800">
                  {campaign?.language ? getCampaignLanguageLabel(campaign.language) : '—'}
                </dd>
              </div>
              {(campaign?.startDateKey || campaign?.endDateKey) && (
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500">Schedule Window</dt>
                  <dd className="text-slate-800">
                    {formatCalendarDateKey(campaign.startDateKey)} –{' '}
                    {formatCalendarDateKey(campaign.endDateKey)}
                  </dd>
                </div>
              )}
            </dl>

            <div className="border-t border-slate-100 pt-3">
              <div className="flex items-center gap-1.5 text-slate-700">
                <Bot className="h-3.5 w-3.5 text-indigo-600" />
                <span className="font-semibold">AI Agent</span>
              </div>
              <dl className="mt-2 space-y-2">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500">Agent Name</dt>
                  <dd className="font-medium text-slate-900">
                    {agent?.name || callSession.agentName || '—'}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500">Agent Version</dt>
                  <dd className="font-mono text-slate-800">
                    {(callSession.agentVersion ?? agent?.activeVersion)
                      ? `v${callSession.agentVersion ?? agent?.activeVersion}`
                      : '—'}
                  </dd>
                </div>
                {agent?.roleTitle && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Role</dt>
                    <dd className="text-slate-800">{agent.roleTitle}</dd>
                  </div>
                )}
              </dl>
            </div>
          </div>
        </section>
      </div>

      {/* Handover / Opt-Out & Outcome Summary Banner Cards */}
      {(callSession.requiresHumanHandover ||
        callSession.optOutDetected ||
        displayOutcomeSummary) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {(callSession.requiresHumanHandover || callSession.optOutDetected) && (
            <section
              aria-label="Compliance and Handover Alerts"
              className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 text-xs"
            >
              <h2 className="text-sm font-semibold text-slate-900">
                Handover &amp; Opt-Out Status
              </h2>
              <div className="mt-2 space-y-1.5 text-slate-700">
                {callSession.requiresHumanHandover && (
                  <p>
                    <span className="font-semibold text-amber-900">Human Handover Required:</span>{' '}
                    {callSession.handoverReason || 'Escalated for human counsellor follow-up.'}
                  </p>
                )}
                {callSession.optOutDetected && (
                  <p>
                    <span className="font-semibold text-rose-800">Opt-Out Recorded:</span>{' '}
                    Student requested not to receive further calls.
                  </p>
                )}
              </div>
            </section>
          )}

          {displayOutcomeSummary && (
            <section
              aria-label="Conversation Outcome Summary"
              className="rounded-xl border border-slate-200 bg-white p-4 text-xs shadow-xs"
            >
              <h2 className="text-sm font-semibold text-slate-900">
                Conversation Outcome Summary
              </h2>
              <dl className="mt-2 space-y-1.5">
                {displayOutcomeSummary.interestLevel && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Interest Level</dt>
                    <dd className="font-semibold uppercase text-slate-900">
                      {displayOutcomeSummary.interestLevel}
                    </dd>
                  </div>
                )}
                {displayOutcomeSummary.studentQualification && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Captured Qualification</dt>
                    <dd className="text-slate-800">{displayOutcomeSummary.studentQualification}</dd>
                  </div>
                )}
                {displayOutcomeSummary.preferredBatchOrMode && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Preferred Batch / Mode</dt>
                    <dd className="text-slate-800">{displayOutcomeSummary.preferredBatchOrMode}</dd>
                  </div>
                )}
                {displayOutcomeSummary.summaryNotes && (
                  <div className="pt-1 text-slate-700">
                    <span className="font-medium text-slate-500">Summary: </span>
                    {displayOutcomeSummary.summaryNotes}
                  </div>
                )}
              </dl>
            </section>
          )}
        </div>
      )}

      {/* Attempt History */}
      <section
        aria-label="Attempt History"
        className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs"
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <div className="flex items-center gap-2">
            <History className="h-5 w-5 text-indigo-600" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">Attempt History</h2>
              <p className="text-xs text-slate-500">
                Simulated dial attempts and provider call references
              </p>
            </div>
          </div>
          <StatusBadge variant="neutral">{attempts.length} Attempt(s)</StatusBadge>
        </div>

        {attempts.length === 0 ? (
          <div className="px-6 py-8 text-center text-xs text-slate-500">
            No call attempt records available for this session.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Attempt #</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Mode / Provider</th>
                  <th className="px-4 py-3">Provider Call Ref</th>
                  <th className="px-4 py-3">Timing &amp; Duration</th>
                  <th className="px-4 py-3">Failure / Hangup</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {attempts.map((att) => {
                  const attemptMeta = getCallAttemptStatusMeta(att.status);
                  return (
                    <tr key={att._id || att.attemptNumber}>
                      <td className="px-4 py-3 font-semibold text-slate-900">
                        Attempt {att.attemptNumber}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge variant={attemptMeta.variant}>{attemptMeta.label}</StatusBadge>
                      </td>
                      <td className="px-4 py-3 text-slate-700">
                        <p className="font-mono">{att.adapterMode || '—'}</p>
                        <p className="text-slate-500">{att.providerName || '—'}</p>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-800">
                        {att.providerCallId || '—'}
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        <p>Start: {formatDateTime(att.startedAt)}</p>
                        <p>End: {formatDateTime(att.endedAt)}</p>
                        <p className="font-medium text-slate-800">
                          Duration: {formatDurationSeconds(att.durationSeconds)}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-slate-600">
                        {att.providerHangupCode && (
                          <p className="font-mono">Hangup: {att.providerHangupCode}</p>
                        )}
                        {att.failureCode && (
                          <p className="font-mono text-rose-700">{att.failureCode}</p>
                        )}
                        {att.failureReason && <p>{att.failureReason}</p>}
                        {!att.providerHangupCode && !att.failureCode && !att.failureReason && '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Follow-up Tracking Form */}
      <CallFollowUpForm
        callSessionId={callSessionId}
        initialStatus={callSession.followUpStatus}
        initialNotes={callSession.followUpNotes}
        followUpUpdatedAt={callSession.followUpUpdatedAt}
        canUpdate={canUpdateFollowUp}
        onSaved={() => loadCallDetail({ background: true })}
      />

      {/* Conversation Transcript Viewer */}
      <CallTranscriptViewer
        callSessionId={callSessionId}
        turnsCount={turnsCount}
        onOutcomeSummaryChange={setLatestTurnOutcomeSummary}
      />
    </div>
  );
}
