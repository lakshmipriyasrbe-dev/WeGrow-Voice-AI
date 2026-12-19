import { useState } from 'react';
import StatusBadge from '../StatusBadge';
import { getLanguageLabel } from '../../utils/formatters';

const FILTER_TABS = [
  { key: 'all', label: 'All Preview Rows' },
  { key: 'valid_new', label: 'Valid New' },
  { key: 'duplicate_db', label: 'DB Duplicates' },
  { key: 'duplicate_file', label: 'In-File Duplicates' },
  { key: 'invalid', label: 'Invalid Rows' },
];

const CLASSIFICATION_META = {
  valid_new: { label: 'Valid New', variant: 'success' },
  duplicate_db: { label: 'DB Duplicate', variant: 'warning' },
  duplicate_file: { label: 'File Duplicate', variant: 'neutral' },
  invalid: { label: 'Invalid', variant: 'danger' },
};

export default function ImportPreviewTable({ previewRows = [], summary = {} }) {
  const [activeTab, setActiveTab] = useState('all');

  const counts = {
    all: previewRows.length,
    valid_new: summary.validNewRows ?? previewRows.filter((r) => r.classification === 'valid_new').length,
    duplicate_db:
      summary.duplicateInDbRows ?? previewRows.filter((r) => r.classification === 'duplicate_db').length,
    duplicate_file:
      summary.duplicateInFileRows ??
      previewRows.filter((r) => r.classification === 'duplicate_file').length,
    invalid: summary.invalidRows ?? previewRows.filter((r) => r.classification === 'invalid').length,
  };

  const filteredRows =
    activeTab === 'all'
      ? previewRows
      : previewRows.filter((row) => row.classification === activeTab);

  return (
    <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-5 py-4">
        <div>
          <h3 className="text-base font-semibold text-slate-900">Import Preview</h3>
          <p className="text-xs text-slate-500">
            Showing {previewRows.length} of {summary.totalRows ?? previewRows.length} row(s). No
            leads are saved until you confirm in Stage 3.
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-slate-200 bg-slate-50 px-4 py-2">
        {FILTER_TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            onClick={() => setActiveTab(tab.key)}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === tab.key
                ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab.label} ({counts[tab.key] ?? 0})
          </button>
        ))}
      </div>

      {filteredRows.length === 0 ? (
        <div className="p-8 text-center text-sm text-slate-500">
          No rows match this preview category.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Row</th>
                <th className="px-4 py-3">Classification</th>
                <th className="px-4 py-3">Uploaded Student</th>
                <th className="px-4 py-3">Mobile</th>
                <th className="px-4 py-3">Course / Lang</th>
                <th className="px-4 py-3">Duplicate Comparison / Validation</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 bg-white">
              {filteredRows.map((row) => {
                const meta = CLASSIFICATION_META[row.classification] || {
                  label: row.classification,
                  variant: 'neutral',
                };
                return (
                  <tr key={`${row.rowNumber}-${row.rawMobile}`} className="hover:bg-slate-50/70">
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-500">
                      #{row.rowNumber}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <StatusBadge variant={meta.variant}>{meta.label}</StatusBadge>
                    </td>
                    <td className="px-4 py-3 font-medium text-slate-900">
                      {row.studentName || <span className="italic text-rose-600">Missing</span>}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <p className="font-mono text-slate-900">{row.normalizedMobile || '—'}</p>
                      {row.rawMobile && row.rawMobile !== row.normalizedMobile && (
                        <p className="font-mono text-[11px] text-slate-400">Raw: {row.rawMobile}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-slate-600">
                      <p>{row.course || '—'}</p>
                      <p className="text-[11px] text-slate-400">
                        {getLanguageLabel(row.preferredLanguage)}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      {row.classification === 'duplicate_db' && row.existingLead ? (
                        <div className="space-y-1 rounded-md border border-amber-200 bg-amber-50/70 p-2 text-[11px] text-amber-900">
                          <p>
                            Existing DB: <span className="font-semibold">{row.existingLead.studentName}</span>{' '}
                            ({row.existingLead.course || 'No course'}) —{' '}
                            <span className="uppercase">{row.existingLead.status}</span>
                          </p>
                          {row.existingLeadOptedOut && (
                            <p className="font-semibold text-rose-700">
                              Opted Out (Do-Not-Call): Protected — will NOT be overwritten or reactivated.
                            </p>
                          )}
                        </div>
                      ) : row.validationErrors && row.validationErrors.length > 0 ? (
                        <p className="text-rose-700">{row.validationErrors.join(' ')}</p>
                      ) : (
                        <span className="text-emerald-700">Ready to import</span>
                      )}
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
