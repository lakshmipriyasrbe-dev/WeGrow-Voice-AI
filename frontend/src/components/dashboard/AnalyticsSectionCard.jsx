import StatusBadge from '../StatusBadge';

export default function AnalyticsSectionCard({
  title,
  subtitle,
  available = false,
  requiredModule = 'Upcoming Module',
  badgeText = '',
  badgeVariant = '',
  isLoading = false,
  emptyTitle,
  emptyDescription,
  children,
}) {
  const resolvedVariant = badgeVariant || (available ? 'success' : 'neutral');
  const resolvedBadgeText = badgeText || (available ? 'Live' : `Upcoming: ${requiredModule}`);

  return (
    <section className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
        </div>
        <StatusBadge variant={resolvedVariant}>{resolvedBadgeText}</StatusBadge>
      </div>

      <div className="flex-1 p-5">
        {isLoading ? (
          <div className="space-y-3">
            <div className="h-4 w-1/2 animate-pulse rounded bg-slate-200" />
            <div className="h-32 w-full animate-pulse rounded-lg bg-slate-100" />
          </div>
        ) : available ? (
          children
        ) : (
          <div className="flex h-full min-h-40 flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
            <p className="text-sm font-medium text-slate-700">
              {emptyTitle || 'Analytics awaiting module activation'}
            </p>
            <p className="mt-1 max-w-sm text-xs text-slate-500">
              {emptyDescription ||
                `Real data will populate automatically once the ${requiredModule} module is implemented.`}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
