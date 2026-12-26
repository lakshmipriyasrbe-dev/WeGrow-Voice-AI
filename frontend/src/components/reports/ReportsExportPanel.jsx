import { Download, FileSpreadsheet } from 'lucide-react';
import StatusBadge from '../StatusBadge';

const EXPORT_ACTIONS = [
  { type: 'calls', format: 'csv', label: 'Export Calls – CSV' },
  { type: 'calls', format: 'xlsx', label: 'Export Calls – XLSX' },
  { type: 'followups', format: 'csv', label: 'Export Follow-ups – CSV' },
  { type: 'followups', format: 'xlsx', label: 'Export Follow-ups – XLSX' },
  { type: 'campaigns', format: 'csv', label: 'Export Campaigns – CSV' },
  { type: 'campaigns', format: 'xlsx', label: 'Export Campaigns – XLSX' },
];

export default function ReportsExportPanel({
  canExport = false,
  isSimulatedOnly = true,
  downloadingKey = '',
  successMessage = '',
  errorMessage = '',
  onExport,
}) {
  if (!canExport) {
    return null;
  }

  const isBusy = Boolean(downloadingKey);

  return (
    <section
      aria-label="Export Reports"
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
        <div className="flex items-center gap-2">
          <FileSpreadsheet className="h-4 w-4 text-indigo-600" />
          <div>
            <h2 className="text-base font-semibold text-slate-900">Export Reports</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Downloads formula-escaped, masked-mobile spreadsheets using active report filters
              (max 5,000 rows per export).
            </p>
          </div>
        </div>
        {isSimulatedOnly && <StatusBadge variant="warning">Simulation-Only Export</StatusBadge>}
      </div>

      {successMessage && (
        <div
          role="status"
          className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900"
        >
          {successMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800"
        >
          {errorMessage}
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {EXPORT_ACTIONS.map((action) => {
          const key = `${action.type}:${action.format}`;
          const isCurrent = downloadingKey === key;

          return (
            <button
              key={key}
              type="button"
              disabled={isBusy}
              onClick={() => onExport(action.type, action.format)}
              className="inline-flex items-center justify-between rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-xs font-semibold text-slate-800 transition-colors hover:border-indigo-300 hover:bg-indigo-50/40 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>{isCurrent ? `Preparing ${action.format.toUpperCase()}...` : action.label}</span>
              <Download className="h-3.5 w-3.5 text-indigo-600" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
