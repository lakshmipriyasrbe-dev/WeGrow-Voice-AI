import { Clock } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import { formatInteger } from '../../services/reportService';
import { getFollowUpStatusMeta } from '../../utils/formatters';

export default function FollowUpAnalytics({
  summary,
  followUpBreakdown = [],
  isLoading = false,
}) {
  const actionablePending = summary?.actionablePendingFollowUps ?? summary?.pendingFollowUps ?? 0;
  const scheduledCount = summary?.scheduledFollowUps ?? 0;
  const rawPendingCount = summary?.rawPendingFollowUps ?? 0;
  const completedCount = summary?.completedFollowUps ?? 0;

  return (
    <section
      aria-label="Follow-up Analytics"
      className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
        <Clock className="h-4 w-4 text-amber-600" />
        <div>
          <h2 className="text-base font-semibold text-slate-900">Follow-up Analytics</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Actionable pending follow-ups vs raw CallSession follow-up statuses
          </p>
        </div>
      </div>

      {isLoading ? (
        <div className="mt-4 h-36 animate-pulse rounded-lg bg-slate-100" />
      ) : (
        <div className="mt-4 space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
              <p className="text-[11px] font-medium text-amber-800">Actionable Pending</p>
              <p className="mt-1 text-xl font-semibold text-amber-950">
                {formatInteger(actionablePending)}
              </p>
            </div>
            <div className="rounded-lg bg-indigo-50/60 p-3">
              <p className="text-[11px] font-medium text-indigo-800">Scheduled</p>
              <p className="mt-1 text-xl font-semibold text-indigo-950">
                {formatInteger(scheduledCount)}
              </p>
            </div>
            <div className="rounded-lg bg-slate-100/80 p-3">
              <p className="text-[11px] font-medium text-slate-600">Raw Pending Status</p>
              <p className="mt-1 text-xl font-semibold text-slate-900">
                {formatInteger(rawPendingCount)}
              </p>
            </div>
            <div className="rounded-lg bg-emerald-50/60 p-3">
              <p className="text-[11px] font-medium text-emerald-800">Completed</p>
              <p className="mt-1 text-xl font-semibold text-emerald-950">
                {formatInteger(completedCount)}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Raw Follow-up Status Breakdown
            </p>
            {followUpBreakdown.length === 0 ? (
              <p className="text-xs text-slate-500">No follow-up records in this range.</p>
            ) : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {followUpBreakdown.map((item) => {
                  const meta = getFollowUpStatusMeta(item.status);
                  return (
                    <div
                      key={item.status}
                      className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-xs"
                    >
                      <StatusBadge variant={meta.variant}>{meta.label}</StatusBadge>
                      <span className="font-semibold text-slate-900">
                        {formatInteger(item.count)}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <strong>Actionable Pending</strong> includes all <em>scheduled</em> follow-ups plus{' '}
            <em>pending</em> follow-ups only on connected calls or human-handover sessions. Raw
            default pending rows on unreached/dry-run sessions are shown separately in Raw Pending.
            Due-date and overdue SLA metrics are not tracked.
          </p>
        </div>
      )}
    </section>
  );
}
