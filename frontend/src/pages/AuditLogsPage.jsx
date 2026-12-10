import { useCallback, useEffect, useState } from 'react';
import { Filter, RotateCcw } from 'lucide-react';
import { listAuditLogs } from '../services/auditLogService';
import { extractApiErrorMessage } from '../services/api';
import { formatDateTime } from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';

const ACTION_OPTIONS = [
  'LOGIN_SUCCESS',
  'LOGIN_FAILED',
  'LOGIN_RATE_LIMITED',
  'LOGOUT',
  'USER_CREATED',
  'USER_UPDATED',
  'USER_DEACTIVATED',
  'ACCESS_DENIED',
  'CSRF_VALIDATION_FAILED',
  'CSRF_ORIGIN_BLOCKED',
  'INITIAL_ADMIN_CREATED',
];

export default function AuditLogsPage() {
  const [logs, setLogs] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });

  const [actionFilter, setActionFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [actorEmailInput, setActorEmailInput] = useState('');
  const [appliedActorEmail, setAppliedActorEmail] = useState('');
  const [page, setPage] = useState(1);

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const loadLogs = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const params = { page, limit: 20 };
      if (actionFilter) params.action = actionFilter;
      if (statusFilter) params.status = statusFilter;
      if (appliedActorEmail) params.actorEmail = appliedActorEmail;

      const data = await listAuditLogs(params);
      setLogs(data.items || []);
      setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load audit logs.'));
    } finally {
      setIsLoading(false);
    }
  }, [page, actionFilter, statusFilter, appliedActorEmail]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  function handleFilterSubmit(e) {
    e.preventDefault();
    setPage(1);
    setAppliedActorEmail(actorEmailInput.trim().toLowerCase());
  }

  function handleReset() {
    setActionFilter('');
    setStatusFilter('');
    setActorEmailInput('');
    setAppliedActorEmail('');
    setPage(1);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Audit Logs</h1>
        <p className="mt-1 text-sm text-slate-600">
          Security events, authentication activity, and administrative changes.
        </p>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {errorMessage}
        </div>
      )}

      {/* Filters */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <form onSubmit={handleFilterSubmit} className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="md:col-span-4">
            <label htmlFor="audit-action-filter" className="mb-1 block text-xs font-medium text-slate-600">
              Action
            </label>
            <select
              id="audit-action-filter"
              value={actionFilter}
              onChange={(e) => {
                setPage(1);
                setActionFilter(e.target.value);
              }}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Actions</option>
              {ACTION_OPTIONS.map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-2">
            <label htmlFor="audit-status-filter" className="mb-1 block text-xs font-medium text-slate-600">
              Status
            </label>
            <select
              id="audit-status-filter"
              value={statusFilter}
              onChange={(e) => {
                setPage(1);
                setStatusFilter(e.target.value);
              }}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Status</option>
              <option value="success">Success</option>
              <option value="failure">Failure</option>
            </select>
          </div>

          <div className="md:col-span-4">
            <label htmlFor="audit-actor-filter" className="mb-1 block text-xs font-medium text-slate-600">
              Actor Email
            </label>
            <input
              id="audit-actor-filter"
              type="text"
              value={actorEmailInput}
              onChange={(e) => setActorEmailInput(e.target.value)}
              placeholder="e.g., admin@wegrow.local"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>

          <div className="flex items-end gap-2 md:col-span-2">
            <button
              type="submit"
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800"
            >
              <Filter className="h-3.5 w-3.5" />
              Apply
            </button>
            <button
              type="button"
              onClick={handleReset}
              aria-label="Reset filters"
              className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </div>
        </form>
      </div>

      {/* Audit Logs Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="p-10 text-center text-sm text-slate-500">Loading audit logs...</div>
        ) : logs.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-700">No matching audit records found.</p>
            <p className="mt-1 text-xs text-slate-500">Try clearing or changing your filters.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 sm:px-6">Date &amp; Time</th>
                  <th className="px-4 py-3">Action</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Actor</th>
                  <th className="px-4 py-3">Resource</th>
                  <th className="px-4 py-3 sm:px-6">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {logs.map((log) => (
                  <tr key={log._id} className="hover:bg-slate-50/70">
                    <td className="whitespace-nowrap px-4 py-3.5 text-xs text-slate-600 sm:px-6">
                      {formatDateTime(log.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 font-mono text-xs font-medium text-slate-900">
                      {log.action}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5">
                      <StatusBadge variant={log.status === 'success' ? 'success' : 'danger'}>
                        {log.status}
                      </StatusBadge>
                    </td>
                    <td className="px-4 py-3.5">
                      <p className="text-xs font-medium text-slate-800">{log.actorEmail || '—'}</p>
                      {log.actorRole && (
                        <p className="text-[11px] uppercase text-slate-500">{log.actorRole}</p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3.5 text-xs text-slate-600">
                      {log.resourceType}
                    </td>
                    <td className="max-w-xs truncate px-4 py-3.5 font-mono text-xs text-slate-500 sm:px-6">
                      {log.details && Object.keys(log.details).length > 0
                        ? JSON.stringify(log.details)
                        : '—'}
                    </td>
                  </tr>
                ))}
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
