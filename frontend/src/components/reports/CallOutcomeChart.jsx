import { formatInteger, formatPercent } from '../../services/reportService';
import { getTelephonyStateMeta } from '../../utils/formatters';

const BUCKET_COLORS = {
  connected: 'bg-emerald-500',
  no_answer: 'bg-amber-500',
  busy: 'bg-orange-400',
  rejected: 'bg-rose-500',
  failed: 'bg-red-600',
  cancelled: 'bg-slate-400',
  interrupted: 'bg-yellow-500',
  other_not_applicable: 'bg-slate-300',
};

export default function CallOutcomeChart({
  outcomeBreakdown,
  totalCalls = 0,
  isLoading = false,
}) {
  const buckets = outcomeBreakdown?.buckets || [];
  const byTelephonyState = outcomeBreakdown?.byTelephonyState || [];
  const hasAny = buckets.some((b) => (b.count || 0) > 0);

  return (
    <section
      aria-label="Call Outcome Analytics"
      className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="border-b border-slate-100 pb-3">
        <h2 className="text-base font-semibold text-slate-900">Call Outcome Analytics</h2>
        <p className="mt-0.5 text-xs text-slate-500">
          Mutually exclusive CallSession outcome classification (Connected prioritized)
        </p>
      </div>

      {isLoading ? (
        <div className="mt-4 h-48 animate-pulse rounded-lg bg-slate-100" />
      ) : !hasAny && totalCalls === 0 ? (
        <div className="mt-4 flex min-h-44 items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
          <p className="text-sm font-medium text-slate-600">
            No report data is available for the selected filters.
          </p>
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          <ul className="space-y-2.5">
            {buckets.map((bucket) => {
              const count = bucket.count || 0;
              const pct = totalCalls > 0 ? Number(((count / totalCalls) * 100).toFixed(1)) : 0;
              const barColor = BUCKET_COLORS[bucket.key] || 'bg-slate-400';

              return (
                <li key={bucket.key} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between text-slate-700">
                    <span className="font-medium">{bucket.label}</span>
                    <span className="font-semibold text-slate-900">
                      {formatInteger(count)} ({formatPercent(pct)})
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                    <div
                      className={`h-full rounded-full ${barColor}`}
                      style={{ width: `${Math.min(100, pct)}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>

          {byTelephonyState.length > 0 && (
            <div className="border-t border-slate-100 pt-3">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Raw Stored Telephony States
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {byTelephonyState.map((item) => {
                  const meta = getTelephonyStateMeta(item.telephonyState);
                  return (
                    <span
                      key={item.telephonyState}
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700"
                    >
                      {meta.label}: <strong className="text-slate-900">{formatInteger(item.count)}</strong>
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
