import { Ban, Pencil, X } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import {
  formatDate,
  formatDateTime,
  getConsentStatusMeta,
  getLanguageLabel,
  getLeadStatusMeta,
  getSourceLabel,
} from '../../utils/formatters';

export default function LeadDetailModal({
  lead,
  isOpen,
  canEdit = false,
  canOptOut = false,
  onEdit,
  onRequestOptOut,
  onClose,
}) {
  if (!isOpen || !lead) return null;

  const statusMeta = getLeadStatusMeta(lead.status);
  const consentMeta = getConsentStatusMeta(lead.consentStatus);
  const isOptedOut =
    Boolean(lead.doNotCall) || lead.status === 'opted_out' || lead.consentStatus === 'opted_out';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lead-detail-title"
    >
      <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="lead-detail-title" className="text-lg font-semibold text-slate-900">
              {lead.studentName}
            </h2>
            <p className="mt-0.5 font-mono text-xs text-slate-500">{lead.normalizedMobile}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close lead details"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-5 px-6 py-5 text-sm">
          <div className="flex flex-wrap gap-2">
            <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
            <StatusBadge variant={consentMeta.variant}>
              Consent: {consentMeta.label}
            </StatusBadge>
            {isOptedOut && <StatusBadge variant="danger">Do Not Call</StatusBadge>}
          </div>

          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Course</dt>
              <dd className="mt-0.5 font-medium text-slate-900">{lead.course || '—'}</dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Qualification</dt>
              <dd className="mt-0.5 font-medium text-slate-900">{lead.qualification || '—'}</dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Preferred Language</dt>
              <dd className="mt-0.5 font-medium text-slate-900">
                {getLanguageLabel(lead.preferredLanguage)}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Source</dt>
              <dd className="mt-0.5 font-medium text-slate-900">{getSourceLabel(lead.source)}</dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Enquiry Date</dt>
              <dd className="mt-0.5 font-medium text-slate-900">{formatDate(lead.enquiryDate)}</dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-500">Raw Mobile</dt>
              <dd className="mt-0.5 font-mono text-xs font-medium text-slate-800">
                {lead.rawMobile || '—'}
              </dd>
            </div>
          </dl>

          <section className="rounded-lg border border-slate-200 p-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Consent &amp; Opt-Out Record
            </h3>
            <dl className="mt-2.5 space-y-1.5 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Consent Source</dt>
                <dd className="font-medium text-slate-800">{lead.consentSource || '—'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Consent Recorded</dt>
                <dd className="font-medium text-slate-800">
                  {formatDateTime(lead.consentRecordedAt)}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Evidence Ref</dt>
                <dd className="font-mono text-slate-800">{lead.consentEvidenceRef || '—'}</dd>
              </div>
              {isOptedOut && (
                <>
                  <div className="flex justify-between gap-2 pt-1 text-rose-700">
                    <dt>Opted Out At</dt>
                    <dd className="font-medium">{formatDateTime(lead.optedOutAt)}</dd>
                  </div>
                  <div className="flex justify-between gap-2 text-rose-700">
                    <dt>Reason</dt>
                    <dd className="font-medium">{lead.optOutReason || 'Marked Do-Not-Call'}</dd>
                  </div>
                </>
              )}
            </dl>
          </section>

          {lead.notes && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Notes</h3>
              <p className="mt-1 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                {lead.notes}
              </p>
            </div>
          )}

          <div className="flex flex-wrap justify-between gap-2 border-t border-slate-200 pt-4 text-xs text-slate-500">
            <span>Created: {formatDateTime(lead.createdAt)}</span>
            <span>Updated: {formatDateTime(lead.updatedAt)}</span>
          </div>
        </div>

        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 bg-slate-50 px-6 py-3.5">
          {canOptOut && !isOptedOut && (
            <button
              type="button"
              onClick={() => onRequestOptOut(lead)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
            >
              <Ban className="h-3.5 w-3.5" />
              Mark Do-Not-Call
            </button>
          )}
          {canEdit && (
            <button
              type="button"
              onClick={() => onEdit(lead)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit Lead
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
