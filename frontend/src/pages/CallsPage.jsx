import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Eye, PhoneCall, RefreshCw, RotateCcw, Search, ShieldAlert } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getCallServiceErrorMessage, listCalls } from '../services/callService';
import { listCampaigns } from '../services/campaignService';
import {
  CALL_FOLLOW_UP_STATUS_OPTIONS,
  CALL_SESSION_STATUS_OPTIONS,
  CALL_TELEPHONY_STATE_OPTIONS,
  formatDateTime,
  formatDurationSeconds,
  getCallOutcomeLabel,
  getCallSessionStatusMeta,
  getFollowUpStatusMeta,
  getTelephonyStateMeta,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';

const DEFAULT_PAGE_LIMIT = 20;

export default function CallsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canReadCampaigns = permissions.has('campaigns:read');

  const [calls, setCalls] = useState([]);
  const [campaigns, setCampaigns] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: DEFAULT_PAGE_LIMIT,
    total: 0,
    pages: 1,
  });
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [campaignFilter, setCampaignFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [telephonyStateFilter, setTelephonyStateFilter] = useState('');
  const [followUpStatusFilter, setFollowUpStatusFilter] = useState('');
  const [handoverOnly, setHandoverOnly] = useState(false);
  const [optOutOnly, setOptOutOnly] = useState(false);
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [isForbidden, setIsForbidden] = useState(false);

  useEffect(() => {
    if (!canReadCampaigns) {
      setCampaigns([]);
      return;
    }

    let isMounted = true;
    listCampaigns({ page: 1, limit: 100 })
      .then((data) => {
        if (isMounted) {
          setCampaigns(data?.items || []);
        }
      })
      .catch(() => {
        if (isMounted) {
          setCampaigns([]);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [canReadCampaigns]);

  const loadCalls = useCallback(async () => {
    if (dateFrom && dateTo && dateFrom > dateTo) {
      setCalls([]);
      setIsLoading(false);
      setIsForbidden(false);
      setErrorMessage('Date From must be earlier than or equal to Date To.');
      return;
    }

    setIsLoading(true);
    setErrorMessage('');
    setIsForbidden(false);
    try {
      const params = {
        page,
        limit: DEFAULT_PAGE_LIMIT,
      };
      if (appliedSearch) params.search = appliedSearch;
      if (canReadCampaigns && campaignFilter) params.campaignId = campaignFilter;
      if (statusFilter) params.status = statusFilter;
      if (telephonyStateFilter) params.telephonyState = telephonyStateFilter;
      if (followUpStatusFilter) params.followUpStatus = followUpStatusFilter;
      if (handoverOnly) params.requiresHumanHandover = true;
      if (optOutOnly) params.optOutDetected = true;
      if (dateFrom) params.dateFrom = dateFrom;
      if (dateTo) params.dateTo = dateTo;

      const data = await listCalls(params);
      setCalls(data?.items || []);
      setPagination(
        data?.pagination || {
          page,
          limit: DEFAULT_PAGE_LIMIT,
          total: 0,
          pages: 1,
        }
      );
    } catch (err) {
      if (err?.response?.status === 403) {
        setIsForbidden(true);
      }
      setErrorMessage(getCallServiceErrorMessage(err, 'Failed to load call history.'));
    } finally {
      setIsLoading(false);
    }
  }, [
    page,
    appliedSearch,
    canReadCampaigns,
    campaignFilter,
    statusFilter,
    telephonyStateFilter,
    followUpStatusFilter,
    handoverOnly,
    optOutOnly,
    dateFrom,
    dateTo,
  ]);

  useEffect(() => {
    loadCalls();
  }, [loadCalls]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (page === 1 && appliedSearch === trimmed) {
      loadCalls();
      return;
    }
    setPage(1);
    setAppliedSearch(trimmed);
  }

  function handleResetFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setCampaignFilter('');
    setStatusFilter('');
    setTelephonyStateFilter('');
    setFollowUpStatusFilter('');
    setHandoverOnly(false);
    setOptOutOnly(false);
    setDateFrom('');
    setDateTo('');
    setPage(1);
  }

  if (isForbidden) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800">
        <h1 className="text-lg font-semibold">Access Restricted</h1>
        <p className="mt-1">{errorMessage || 'You do not have permission to view call history.'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Call History</h1>
          <p className="mt-1 text-sm text-slate-600">
            Search and review call sessions, outcomes, handover/opt-out flags, and follow-up
            statuses.
          </p>
        </div>

        <button
          type="button"
          onClick={loadCalls}
          disabled={isLoading}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Simulated-mode safety banner */}
      <div
        role="note"
        className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-xs font-medium text-amber-900"
      >
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
        <span>
          Simulated Mode – Live Calling and Recording Disabled. Student phone numbers are masked
          and no external PSTN calls or audio recordings occur.
        </span>
      </div>

      {!isAdmin && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs font-medium text-indigo-900">
          Showing call records strictly for campaigns assigned to your Staff account. Student phone
          numbers remain masked.
        </div>
      )}

      {/* Search & Filters */}
      <form
        onSubmit={handleSearchSubmit}
        className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative sm:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search student, campaign, or masked mobile..."
              aria-label="Search call history"
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          {canReadCampaigns && (
            <select
              value={campaignFilter}
              onChange={(e) => {
                setCampaignFilter(e.target.value);
                setPage(1);
              }}
              aria-label="Filter by campaign"
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Campaigns</option>
              {campaigns.map((camp) => (
                <option key={camp._id} value={camp._id}>
                  {camp.name}
                </option>
              ))}
            </select>
          )}

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by session status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Session Statuses</option>
            {CALL_SESSION_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={telephonyStateFilter}
            onChange={(e) => {
              setTelephonyStateFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by telephony state"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Telephony States</option>
            {CALL_TELEPHONY_STATE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={followUpStatusFilter}
            onChange={(e) => {
              setFollowUpStatusFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by follow-up status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Follow-up Statuses</option>
            {CALL_FOLLOW_UP_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <div className="flex flex-col gap-1">
            <label htmlFor="calls-date-from" className="text-[11px] font-medium text-slate-500">
              Date From
            </label>
            <input
              id="calls-date-from"
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPage(1);
              }}
              aria-label="Date from"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="calls-date-to" className="text-[11px] font-medium text-slate-500">
              Date To
            </label>
            <input
              id="calls-date-to"
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              aria-label="Date to"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
              <input
                type="checkbox"
                checked={handoverOnly}
                onChange={(e) => {
                  setHandoverOnly(e.target.checked);
                  setPage(1);
                }}
                className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
              />
              <span>Human Handover Only</span>
            </label>

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700">
              <input
                type="checkbox"
                checked={optOutOnly}
                onChange={(e) => {
                  setOptOutOnly(e.target.checked);
                  setPage(1);
                }}
                className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
              />
              <span>Opt-Out Only</span>
            </label>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-slate-800"
            >
              <Search className="h-3.5 w-3.5" />
              Search
            </button>
            <button
              type="button"
              onClick={handleResetFilters}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Filters
            </button>
          </div>
        </div>
      </form>

      {/* Error State */}
      {errorMessage && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={loadCalls}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Call History Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="space-y-3 p-6" aria-label="Loading call history">
            <div className="h-4 w-40 animate-pulse rounded bg-slate-200" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
          </div>
        ) : calls.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-500">
              <PhoneCall className="h-6 w-6" />
            </div>
            <h2 className="mt-3 text-base font-semibold text-slate-900">
              No call history records found
            </h2>
            <p className="mt-1 max-w-md text-xs text-slate-500">
              No simulated call sessions match the current search or filter criteria. Adjust filters
              or reset to view permitted calls.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3">Student</th>
                  <th className="px-4 py-3">Campaign / Agent</th>
                  <th className="px-4 py-3">Status &amp; State</th>
                  <th className="px-4 py-3">Outcome &amp; Flags</th>
                  <th className="px-4 py-3">Timing &amp; Duration</th>
                  <th className="px-4 py-3">Follow-Up</th>
                  <th className="px-4 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {calls.map((call) => {
                  const sessionMeta = getCallSessionStatusMeta(call.status);
                  const telephonyMeta = getTelephonyStateMeta(call.telephonyState);
                  const followUpMeta = getFollowUpStatusMeta(call.followUpStatus);

                  return (
                    <tr key={call._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3.5 align-top">
                        <p className="font-medium text-slate-900">{call.studentName || '—'}</p>
                        <p className="mt-0.5 font-mono text-xs text-slate-600">
                          {call.maskedMobile || '—'}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <p className="font-medium text-slate-900">{call.campaignName || '—'}</p>
                        <p className="mt-0.5 text-xs text-slate-500">
                          {call.agentName || '—'}
                          {call.agentVersion ? ` (v${call.agentVersion})` : ''}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-col items-start gap-1.5">
                          <StatusBadge variant={sessionMeta.variant}>{sessionMeta.label}</StatusBadge>
                          <StatusBadge variant={telephonyMeta.variant}>
                            {telephonyMeta.label}
                          </StatusBadge>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <p className="text-xs font-medium text-slate-800">
                          {getCallOutcomeLabel(call.outcome)}
                        </p>
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {call.requiresHumanHandover ? (
                            <StatusBadge variant="warning">Handover Required</StatusBadge>
                          ) : (
                            <span className="text-[11px] text-slate-500">Handover: No</span>
                          )}
                          {call.optOutDetected ? (
                            <StatusBadge variant="danger">Opted Out</StatusBadge>
                          ) : (
                            <span className="text-[11px] text-slate-500">Opt-Out: No</span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-top text-xs text-slate-600">
                        <p>
                          <span className="text-slate-400">Start:</span>{' '}
                          {formatDateTime(call.startedAt)}
                        </p>
                        <p className="mt-0.5">
                          <span className="text-slate-400">End:</span> {formatDateTime(call.endedAt)}
                        </p>
                        <p className="mt-0.5 font-medium text-slate-800">
                          Duration: {formatDurationSeconds(call.durationSeconds)}
                        </p>
                      </td>

                      <td className="px-4 py-3.5 align-top">
                        <StatusBadge variant={followUpMeta.variant}>{followUpMeta.label}</StatusBadge>
                      </td>

                      <td className="px-4 py-3.5 text-right align-top">
                        <Link
                          to={`/calls/${call._id}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:border-indigo-300 hover:bg-indigo-50/40 hover:text-indigo-700"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          View Details
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <Pagination
          page={pagination.page}
          pages={pagination.pages}
          total={pagination.total}
          onPageChange={(nextPage) => setPage(nextPage)}
        />
      </div>
    </div>
  );
}
