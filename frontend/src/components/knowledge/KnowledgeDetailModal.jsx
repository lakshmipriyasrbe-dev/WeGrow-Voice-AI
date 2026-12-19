import { Lock, X } from 'lucide-react';
import StatusBadge from '../StatusBadge';
import {
  formatDateTime,
  getAgentLanguageLabel,
  getKnowledgeStatusMeta,
  getKnowledgeTypeLabel,
} from '../../utils/formatters';

export default function KnowledgeDetailModal({ isOpen, knowledge, onClose }) {
  if (!isOpen || !knowledge) return null;

  const statusMeta = getKnowledgeStatusMeta(knowledge.status);
  const isImmutable = knowledge.status !== 'draft';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="knowledge-detail-title"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="knowledge-detail-title" className="text-lg font-semibold text-slate-900">
                {knowledge.title}
              </h2>
              <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
              <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                v{knowledge.version}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              {getKnowledgeTypeLabel(knowledge.type)} • {getAgentLanguageLabel(knowledge.language)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close knowledge details"
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-4 p-6 text-sm">
          {isImmutable && (
            <div className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs text-slate-700">
              <Lock className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
              <span>
                Approved and archived Knowledge versions are immutable. To make updates, create a new draft revision on the Knowledge Series.
              </span>
            </div>
          )}

          {knowledge.summary && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Summary</h3>
              <p className="mt-1 text-slate-700">{knowledge.summary}</p>
            </div>
          )}

          <div>
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Content</h3>
            <p className="mt-1 whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-slate-800">
              {knowledge.content}
            </p>
          </div>

          {Array.isArray(knowledge.keywords) && knowledge.keywords.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Keywords</h3>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {knowledge.keywords.map((kw) => (
                  <span
                    key={kw}
                    className="rounded-md bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700"
                  >
                    {kw}
                  </span>
                ))}
              </div>
            </div>
          )}

          {knowledge.courseDetails && (
            <div className="rounded-lg border border-slate-200 p-4">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Course Metadata
              </h3>
              <dl className="mt-2 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                {knowledge.courseDetails.duration && (
                  <div>
                    <dt className="text-slate-500">Duration</dt>
                    <dd className="font-medium text-slate-900">{knowledge.courseDetails.duration}</dd>
                  </div>
                )}
                {knowledge.courseDetails.trainingMode && (
                  <div>
                    <dt className="text-slate-500">Mode</dt>
                    <dd className="font-medium text-slate-900">{knowledge.courseDetails.trainingMode}</dd>
                  </div>
                )}
                {knowledge.courseDetails.eligibility && (
                  <div className="sm:col-span-2">
                    <dt className="text-slate-500">Eligibility</dt>
                    <dd className="font-medium text-slate-900">{knowledge.courseDetails.eligibility}</dd>
                  </div>
                )}
                {knowledge.courseDetails.feesSummary && (
                  <div className="sm:col-span-2">
                    <dt className="text-slate-500">Approved Fees &amp; Payment Rules</dt>
                    <dd className="font-medium text-slate-900">{knowledge.courseDetails.feesSummary}</dd>
                  </div>
                )}
                {knowledge.courseDetails.placementGuidance && (
                  <div className="sm:col-span-2">
                    <dt className="text-slate-500">Placement Guidance</dt>
                    <dd className="font-medium text-slate-900">{knowledge.courseDetails.placementGuidance}</dd>
                  </div>
                )}
              </dl>
            </div>
          )}

          <div className="grid grid-cols-1 gap-2 border-t border-slate-200 pt-3 text-xs text-slate-500 sm:grid-cols-2">
            <div>Updated: {formatDateTime(knowledge.updatedAt)}</div>
            {knowledge.approvedAt && <div>Approved: {formatDateTime(knowledge.approvedAt)}</div>}
            {knowledge.archivedAt && <div>Archived: {formatDateTime(knowledge.archivedAt)}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
