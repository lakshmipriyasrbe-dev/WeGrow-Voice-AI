import { useMemo, useState } from 'react';
import { ArrowUpDown, Megaphone } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import {
  formatInteger,
  formatPercent,
  formatReportDuration,
} from '../../services/reportService';
import { getCampaignLanguageLabel, getCampaignStatusMeta } from '../../utils/formatters';

export default function CampaignComparisonTable({ campaignComparison = [], isLoading = false }) {
  const [sortBy, setSortBy] = useState('totalCalls');
  const [sortDir, setSortDir] = useState('desc');

  const handleSort = (column) => {
    if (sortBy === column) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(column);
      setSortDir(column === 'campaignName' ? 'asc' : 'desc');
    }
  };

  const sortedRows = useMemo(() => {
    const copy = [...campaignComparison];
    copy.sort((a, b) => {
      if (sortBy === 'campaignName') {
        const cmp = String(a.campaignName || '').localeCompare(String(b.campaignName || ''));
        return sortDir === 'asc' ? cmp : -cmp;
      }
      const valA = Number(a?.[sortBy] ?? 0);
      const valB = Number(b?.[sortBy] ?? 0);
      return sortDir === 'asc' ? valA - valB : valB - valA;
    });
    return copy;
  }, [campaignComparison, sortBy, sortDir]);

  const sortButton = (column, label) => (
    <button
      type="button"
      onClick={() => handleSort(column)}
      className="inline-flex items-center gap-1 font-semibold hover:text-slate-900"
    >
      <span>{label}</span>
      <ArrowUpDown className="h-3 w-3 text-slate-400" />
    </button>
  );

  return (
    <section
      aria-label="Campaign Comparison"
      className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-2">
          <Megaphone className="h-4 w-4 text-indigo-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Campaign Comparison</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Separates CallSession execution volume, CallAttempt dials, and CallQueue progress
            </p>
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="p-5">
          <div className="h-36 animate-pulse rounded-lg bg-slate-100" />
        </div>
      ) : sortedRows.length === 0 ? (
        <div className="p-8 text-center">
          <p className="text-sm font-medium text-slate-700">
            No report data is available for the selected filters.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">{sortButton('campaignName', 'Campaign')}</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">{sortButton('totalCalls', 'Sessions')}</th>
                <th className="px-4 py-3">Attempts</th>
                <th className="px-4 py-3">{sortButton('connectedCalls', 'Connected')}</th>
                <th className="px-4 py-3">{sortButton('completedQueueCalls', 'Queue Done')}</th>
                <th className="px-4 py-3">{sortButton('remainingQueueCalls', 'Queue Left')}</th>
                <th className="px-4 py-3">No Answer</th>
                <th className="px-4 py-3">Busy</th>
                <th className="px-4 py-3">Failed / Rej.</th>
                <th className="px-4 py-3">Avg Dur.</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {sortedRows.map((row) => {
                const statusMeta = getCampaignStatusMeta(row.status);
                const failedRejected =
                  (row.rejectedCalls || 0) + (row.failedOrInterruptedCalls || 0);
                return (
                  <tr key={row.campaignId} className="hover:bg-slate-50/70">
                    <td className="max-w-[220px] px-4 py-3">
                      <p className="truncate font-semibold text-slate-900" title={row.campaignName}>
                        {row.campaignName}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {getCampaignLanguageLabel(row.language)} •{' '}
                        {formatInteger(row.eligibleLeads ?? 0)} eligible leads
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                    </td>
                    <td className="px-4 py-3 font-semibold text-slate-900">
                      {formatInteger(row.totalCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.totalAttempts)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      <span className="font-semibold text-emerald-700">
                        {formatInteger(row.connectedCalls)}
                      </span>{' '}
                      <span className="text-[11px] text-slate-500">
                        ({formatPercent(row.connectionRatePct)})
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.completedQueueCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.remainingQueueCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.noAnswerCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">{formatInteger(row.busyCalls)}</td>
                    <td className="px-4 py-3 text-slate-700">{formatInteger(failedRejected)}</td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatReportDuration(row.avgDurationSec)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
