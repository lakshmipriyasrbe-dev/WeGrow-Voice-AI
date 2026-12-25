import { Filter, RefreshCw, RotateCcw } from 'lucide-react';
import { REPORT_RANGE_OPTIONS } from '../../services/reportService';
import { formatDateTime } from '../../utils/formatters';

export default function ReportsFilterBar({
  draftFilters,
  validationError = '',
  campaigns = [],
  agents = [],
  generatedAt = null,
  appliedFilters = null,
  isLoading = false,
  onFilterChange,
  onApplyCustomDates,
  onReset,
  onRefresh,
}) {
  const isCustom = draftFilters.range === 'custom';

  return (
    <section
      aria-label="Report Filters"
      className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="flex items-center gap-2">
          <Filter className="h-4 w-4 text-indigo-600" />
          <h2 className="text-sm font-semibold text-slate-900">Filters &amp; Reporting Period</h2>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500">
          {appliedFilters?.dateFrom || appliedFilters?.dateTo ? (
            <span className="rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700">
              Period: {appliedFilters.dateFrom ? formatDateTime(appliedFilters.dateFrom) : 'Start'} –{' '}
              {appliedFilters.dateTo ? formatDateTime(appliedFilters.dateTo) : 'Now'}
            </span>
          ) : (
            <span className="rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700">
              Range:{' '}
              {REPORT_RANGE_OPTIONS.find((opt) => opt.value === (appliedFilters?.range || draftFilters.range))
                ?.label || 'Last 7 Days'}
            </span>
          )}
          {generatedAt && <span>Generated: {formatDateTime(generatedAt)}</span>}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <label htmlFor="report-range" className="block text-xs font-medium text-slate-700">
            Date Range
          </label>
          <select
            id="report-range"
            value={draftFilters.range}
            onChange={(e) => onFilterChange('range', e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            {REPORT_RANGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="report-campaign" className="block text-xs font-medium text-slate-700">
            Campaign
          </label>
          <select
            id="report-campaign"
            value={draftFilters.campaignId}
            onChange={(e) => onFilterChange('campaignId', e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Campaigns</option>
            {campaigns.map((camp) => (
              <option key={camp._id} value={camp._id}>
                {camp.name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="report-agent" className="block text-xs font-medium text-slate-700">
            AI Agent
          </label>
          <select
            id="report-agent"
            value={draftFilters.agentId}
            onChange={(e) => onFilterChange('agentId', e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All AI Agents</option>
            {agents.map((agent) => (
              <option key={agent._id} value={agent._id}>
                {agent.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col justify-end gap-2">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700">
            <input
              id="report-include-simulated"
              type="checkbox"
              checked={draftFilters.includeSimulated}
              onChange={(e) => onFilterChange('includeSimulated', e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
            Include simulated data
          </label>
        </div>
      </div>

      {isCustom && (
        <div className="mt-3 grid grid-cols-1 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3 sm:grid-cols-3">
          <div>
            <label htmlFor="report-date-from" className="block text-xs font-medium text-slate-700">
              Date From (IST)
            </label>
            <input
              id="report-date-from"
              type="date"
              value={draftFilters.dateFrom}
              onChange={(e) => onFilterChange('dateFrom', e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="report-date-to" className="block text-xs font-medium text-slate-700">
              Date To (IST)
            </label>
            <input
              id="report-date-to"
              type="date"
              value={draftFilters.dateTo}
              onChange={(e) => onFilterChange('dateTo', e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <div className="flex items-end">
            <button
              type="button"
              onClick={onApplyCustomDates}
              disabled={isLoading}
              className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              Apply Custom Dates
            </button>
          </div>
        </div>
      )}

      {validationError && (
        <p role="alert" className="mt-2 text-xs font-medium text-rose-700">
          {validationError}
        </p>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={onReset}
          disabled={isLoading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Reset Filters
        </button>
        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>
    </section>
  );
}
