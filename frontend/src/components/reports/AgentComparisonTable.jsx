import { Bot } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import {
  formatInteger,
  formatPercent,
  formatReportDuration,
  formatReportLanguageLabel,
} from '../../services/reportService';
import { getAgentStatusMeta } from '../../utils/formatters';

export default function AgentComparisonTable({ agentComparison = [], isLoading = false }) {
  return (
    <section
      aria-label="Agent Comparison"
      className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-indigo-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">AI Agent Comparison</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Operational volume and outcome counts only (no quality scores, CSAT, or cost metrics)
            </p>
          </div>
        </div>
      </div>

      {isLoading ? (
        <div className="p-5">
          <div className="h-32 animate-pulse rounded-lg bg-slate-100" />
        </div>
      ) : agentComparison.length === 0 ? (
        <div className="p-8 text-center">
          <p className="text-sm font-medium text-slate-700">
            No AI agent call data is available for the selected filters.
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Agent</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Language</th>
                <th className="px-4 py-3">Total Sessions</th>
                <th className="px-4 py-3">Connected</th>
                <th className="px-4 py-3">Conn. Rate</th>
                <th className="px-4 py-3">Handovers</th>
                <th className="px-4 py-3">Opt-outs</th>
                <th className="px-4 py-3">Avg Duration</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {agentComparison.map((row) => {
                const statusMeta = getAgentStatusMeta(row.status);
                return (
                  <tr key={row.agentId || row.agentName} className="hover:bg-slate-50/70">
                    <td className="px-4 py-3 font-semibold text-slate-900">{row.agentName}</td>
                    <td className="px-4 py-3">
                      <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      {formatReportLanguageLabel(row.primaryLanguage)}
                    </td>
                    <td className="px-4 py-3 font-semibold text-slate-900">
                      {formatInteger(row.totalCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.connectedCalls)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatPercent(row.connectionRatePct)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">
                      {formatInteger(row.handoverCount)}
                    </td>
                    <td className="px-4 py-3 text-slate-700">{formatInteger(row.optOutCount)}</td>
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
