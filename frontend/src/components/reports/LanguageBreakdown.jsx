import { Languages } from 'lucide-react';
import {
  formatInteger,
  formatPercent,
  formatReportLanguageLabel,
} from '../../services/reportService';

export default function LanguageBreakdown({ languageBreakdown = [], isLoading = false }) {
  const totalCount = languageBreakdown.reduce((sum, item) => sum + (item.count || 0), 0);

  return (
    <section
      aria-label="Language Distribution"
      className="flex flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex items-center gap-2 border-b border-slate-100 pb-3">
        <Languages className="h-4 w-4 text-indigo-600" />
        <div>
          <h2 className="text-base font-semibold text-slate-900">Language Distribution</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Session language breakdown using backend fallback order
          </p>
        </div>
      </div>

      {isLoading ? (
        <div className="mt-4 h-36 animate-pulse rounded-lg bg-slate-100" />
      ) : languageBreakdown.length === 0 ? (
        <div className="mt-4 flex min-h-36 items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-6 text-center">
          <p className="text-sm font-medium text-slate-600">
            No language data recorded for the selected filters.
          </p>
        </div>
      ) : (
        <ul className="mt-4 space-y-3">
          {languageBreakdown.map((item) => {
            const count = item.count || 0;
            const sharePct = totalCount > 0 ? Number(((count / totalCount) * 100).toFixed(1)) : 0;
            return (
              <li key={item.language} className="space-y-1 text-xs">
                <div className="flex items-center justify-between text-slate-700">
                  <span className="font-medium">{formatReportLanguageLabel(item.language)}</span>
                  <span className="text-slate-600">
                    <strong className="text-slate-900">{formatInteger(count)}</strong> ({formatPercent(sharePct)}) •{' '}
                    {formatInteger(item.connectedCalls ?? 0)} connected
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-indigo-500"
                    style={{ width: `${Math.min(100, sharePct)}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
