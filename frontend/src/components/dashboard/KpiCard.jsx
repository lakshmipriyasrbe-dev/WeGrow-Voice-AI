import StatusBadge from '../StatusBadge';

export default function KpiCard({ title, metric, icon: Icon, isLoading = false }) {
  if (isLoading) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="h-4 w-28 animate-pulse rounded bg-slate-200" />
        <div className="mt-4 h-8 w-16 animate-pulse rounded bg-slate-200" />
        <div className="mt-3 h-4 w-24 animate-pulse rounded bg-slate-100" />
      </div>
    );
  }

  const isAvailable = Boolean(metric?.available);
  const displayValue = isAvailable && metric?.value !== null && metric?.value !== undefined
    ? metric.value.toLocaleString('en-IN')
    : '—';

  return (
    <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-slate-500">{title}</p>
        {Icon && (
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
            <Icon className="h-4 w-4" />
          </div>
        )}
      </div>

      <div className="mt-3">
        <p className="text-2xl font-semibold tracking-tight text-slate-900">{displayValue}</p>
      </div>

      <div className="mt-3">
        {isAvailable ? (
          <StatusBadge variant="success">Live Data</StatusBadge>
        ) : (
          <StatusBadge variant="neutral">
            Upcoming: {metric?.requiredModule || 'Future Module'}
          </StatusBadge>
        )}
      </div>
    </div>
  );
}
