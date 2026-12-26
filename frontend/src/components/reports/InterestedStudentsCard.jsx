import { UserCheck } from 'lucide-react';
import { formatInteger } from '../../services/reportService';

export default function InterestedStudentsCard({
  summary,
  handoverOptOutStats,
  isLoading = false,
}) {
  const interestedCount = summary?.interestedStudents ?? 0;
  const highCount = summary?.interestedHighCount ?? null;
  const mediumCount = summary?.interestedMediumCount ?? null;
  const hasTierBreakdown = highCount !== null || mediumCount !== null;
  const callbackRequestedCount = handoverOptOutStats?.callbackRequestedCount ?? 0;

  return (
    <section
      aria-label="Student Interest Analytics"
      className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div>
        <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
          <UserCheck className="h-4 w-4 text-emerald-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Student Interest Analytics</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Distinct-lead qualification metric (`distinct_lead`)
            </p>
          </div>
        </div>

        {isLoading ? (
          <div className="mt-4 h-28 animate-pulse rounded-lg bg-slate-100" />
        ) : (
          <div className="mt-4 space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                <p className="text-xs font-medium text-emerald-800">Distinct Interested Leads</p>
                <p className="mt-1 text-2xl font-semibold text-emerald-950">
                  {formatInteger(interestedCount)}
                </p>
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <p className="text-xs font-medium text-slate-600">Callback Requested Sessions</p>
                <p className="mt-1 text-2xl font-semibold text-slate-900">
                  {formatInteger(callbackRequestedCount)}
                </p>
              </div>
            </div>

            {hasTierBreakdown && (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg bg-slate-50 px-3 py-2">
                  <span className="text-slate-500">High Interest:</span>{' '}
                  <strong className="text-slate-900">{formatInteger(highCount ?? 0)}</strong>
                </div>
                <div className="rounded-lg bg-slate-50 px-3 py-2">
                  <span className="text-slate-500">Medium Interest:</span>{' '}
                  <strong className="text-slate-900">{formatInteger(mediumCount ?? 0)}</strong>
                </div>
              </div>
            )}

            <p className="rounded-lg border border-slate-200 bg-slate-50/80 px-3 py-2 text-xs text-slate-600">
              Counts each distinct student lead once whose latest applicable conversation outcome is{' '}
              <strong className="text-slate-800">high</strong> or{' '}
              <strong className="text-slate-800">medium</strong> interest. Repeated calls or retries
              for the same student do not increase this count.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
