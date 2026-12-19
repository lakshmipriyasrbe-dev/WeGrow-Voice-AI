import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  CheckCircle2,
  Eye,
  Lock,
  Pencil,
  Plus,
  Wrench,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  approveKnowledgeVersion,
  archiveKnowledgeVersion,
  createKnowledgeRevision,
  getKnowledgeSeries,
  recoverKnowledgeSeries,
  recoverKnowledgeVersion,
  updateKnowledgeDraft,
} from '../services/knowledgeService';
import { extractApiErrorMessage } from '../services/api';
import {
  createIdempotencyKey,
  formatDateTime,
  getAgentLanguageLabel,
  getKnowledgeStatusMeta,
  getKnowledgeTypeLabel,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import ConfirmDialog from '../components/ConfirmDialog';
import KnowledgeFormModal from '../components/knowledge/KnowledgeFormModal';
import KnowledgeDetailModal from '../components/knowledge/KnowledgeDetailModal';

export default function KnowledgeSeriesDetailPage() {
  const { seriesId } = useParams();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canCreateRevision = isAdmin && permissions.has('knowledge:create');
  const canUpdateKnowledge = isAdmin && permissions.has('knowledge:update');

  const [series, setSeries] = useState(null);
  const [versions, setVersions] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [formState, setFormState] = useState({ open: false, mode: 'createRevision', target: null });
  const [formError, setFormError] = useState('');
  const [isSubmittingForm, setIsSubmittingForm] = useState(false);

  const [detailKnowledge, setDetailKnowledge] = useState(null);

  const [confirmState, setConfirmState] = useState({
    open: false,
    action: null, // 'approve' | 'archive'
    target: null,
  });
  const [isConfirming, setIsConfirming] = useState(false);

  const loadSeries = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const data = await getKnowledgeSeries(seriesId);
      setSeries(data.series);
      setVersions(data.versions || []);
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load Knowledge Series.'));
    } finally {
      setIsLoading(false);
    }
  }, [seriesId]);

  useEffect(() => {
    loadSeries();
  }, [loadSeries]);

  const seriesNeedsRecovery = Boolean(
    isAdmin &&
      series &&
      (series.syncStatus !== 'synced' ||
        series.allocationState !== 'ready' ||
        series.pendingLedgerOutbox)
  );
  const hasActiveDraft = Boolean(series?.currentDraftId || versions.some((v) => v.status === 'draft'));

  async function handleFormSubmit(payload) {
    setIsSubmittingForm(true);
    setFormError('');
    setStatusNotice('');
    try {
      if (formState.mode === 'createRevision') {
        const res = await createKnowledgeRevision(seriesId, payload);
        setStatusNotice(`Draft revision v${res.draft?.version || ''} created.`);
      } else if (formState.mode === 'editDraft' && formState.target) {
        await updateKnowledgeDraft(formState.target._id, payload);
        setStatusNotice(`Draft v${formState.target.version} saved.`);
      }
      setFormState({ open: false, mode: 'createRevision', target: null });
      await loadSeries();
    } catch (err) {
      setFormError(extractApiErrorMessage(err, 'Knowledge operation failed.'));
    } finally {
      setIsSubmittingForm(false);
    }
  }

  async function handleConfirmLifecycle() {
    if (!confirmState.target) return;
    setIsConfirming(true);
    setErrorMessage('');
    setStatusNotice('');
    try {
      if (confirmState.action === 'approve') {
        await approveKnowledgeVersion(confirmState.target._id, {
          idempotencyKey: createIdempotencyKey('kbapp'),
        });
        setStatusNotice(
          `Knowledge v${confirmState.target.version} approved and locked as immutable.`
        );
      } else if (confirmState.action === 'archive') {
        await archiveKnowledgeVersion(confirmState.target._id, {
          idempotencyKey: createIdempotencyKey('kbarc'),
          reason: 'Archived via Admin portal',
        });
        setStatusNotice(`Knowledge v${confirmState.target.version} archived.`);
      }
      setConfirmState({ open: false, action: null, target: null });
      await loadSeries();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Unable to update knowledge version lifecycle.'));
      setConfirmState({ open: false, action: null, target: null });
    } finally {
      setIsConfirming(false);
    }
  }

  async function handleRecoverSeries() {
    setErrorMessage('');
    setStatusNotice('');
    try {
      await recoverKnowledgeSeries(seriesId);
      setStatusNotice('Knowledge Series recovery completed.');
      await loadSeries();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to recover Knowledge Series.'));
    }
  }

  async function handleRecoverVersion(versionDoc) {
    setErrorMessage('');
    setStatusNotice('');
    try {
      await recoverKnowledgeVersion(versionDoc._id);
      setStatusNotice(`Knowledge v${versionDoc.version} ledger checkpoint recovered.`);
      await loadSeries();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to recover Knowledge version.'));
    }
  }

  if (isLoading && !series) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        Loading Knowledge Series...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <Link
            to="/knowledge"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Knowledge Base
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {series?.title || 'Knowledge Series'}
          </h1>
          {series && (
            <p className="text-sm text-slate-600">
              {getKnowledgeTypeLabel(series.type)} • {getAgentLanguageLabel(series.language)} •{' '}
              {series.latestApprovedVersion
                ? `Latest Approved: v${series.latestApprovedVersion}`
                : 'No approved version yet'}
            </p>
          )}
        </div>

        {canCreateRevision && series && (
          <button
            type="button"
            disabled={hasActiveDraft}
            onClick={() => {
              setFormError('');
              setFormState({ open: true, mode: 'createRevision', target: null });
            }}
            title={
              hasActiveDraft
                ? 'Only one draft revision is allowed per series at a time.'
                : 'Create a new editable draft version'
            }
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            <span>{hasActiveDraft ? 'Draft Already Exists' : 'Create Draft Revision'}</span>
          </button>
        )}
      </div>

      {seriesNeedsRecovery && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <span>
              This series has a pending allocation or commit ledger checkpoint requiring recovery before new revisions can be created.
            </span>
          </div>
          {canUpdateKnowledge && (
            <button
              type="button"
              onClick={handleRecoverSeries}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
            >
              <Wrench className="h-3.5 w-3.5" />
              Recover Series
            </button>
          )}
        </div>
      )}

      {statusNotice && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {statusNotice}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={loadSeries}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Version History */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="border-b border-slate-200 px-5 py-4">
          <h2 className="text-base font-semibold text-slate-900">Version History</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Approved versions are immutable. Draft versions must be approved before an AI Agent can link them.
          </p>
        </div>

        {versions.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500">
            No versions available in this Knowledge Series.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Version</th>
                  <th className="px-4 py-3">Title</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Language</th>
                  <th className="px-4 py-3">Updated</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {versions.map((kb) => {
                  const statusMeta = getKnowledgeStatusMeta(kb.status);
                  const isDraft = kb.status === 'draft';
                  const isApproved = kb.status === 'approved';
                  const kbNeedsRecovery =
                    isAdmin && (kb.syncStatus !== 'synced' || Boolean(kb.pendingLedgerOutbox));

                  return (
                    <tr key={kb._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-semibold text-slate-900">
                        v{kb.version}
                        {kb.sourceVersion ? (
                          <span className="ml-1.5 text-xs font-normal text-slate-500">
                            (from v{kb.sourceVersion})
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-slate-800">{kb.title}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                          {!isDraft && (
                            <span title="Immutable version" className="text-slate-400">
                              <Lock className="h-3.5 w-3.5" />
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-700">{getAgentLanguageLabel(kb.language)}</td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {formatDateTime(kb.updatedAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setDetailKnowledge(kb)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            <span>View</span>
                          </button>

                          {canUpdateKnowledge && isDraft && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setFormError('');
                                  setFormState({ open: true, mode: 'editDraft', target: kb });
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                <span>Edit Draft</span>
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setConfirmState({ open: true, action: 'approve', target: kb })
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                              >
                                <CheckCircle2 className="h-3.5 w-3.5" />
                                <span>Approve</span>
                              </button>
                            </>
                          )}

                          {canUpdateKnowledge && isApproved && (
                            <button
                              type="button"
                              onClick={() =>
                                setConfirmState({ open: true, action: 'archive', target: kb })
                              }
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
                            >
                              <Archive className="h-3.5 w-3.5" />
                              <span>Archive</span>
                            </button>
                          )}

                          {canUpdateKnowledge && kbNeedsRecovery && (
                            <button
                              type="button"
                              onClick={() => handleRecoverVersion(kb)}
                              className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                            >
                              <Wrench className="h-3.5 w-3.5" />
                              <span>Recover</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <KnowledgeFormModal
        isOpen={formState.open}
        mode={formState.mode}
        initialData={
          formState.mode === 'editDraft'
            ? formState.target
            : versions.find((v) => v.status === 'approved') || versions[0] || null
        }
        series={series}
        isSubmitting={isSubmittingForm}
        serverError={formError}
        onSubmit={handleFormSubmit}
        onClose={() => setFormState({ open: false, mode: 'createRevision', target: null })}
      />

      <KnowledgeDetailModal
        isOpen={Boolean(detailKnowledge)}
        knowledge={detailKnowledge}
        onClose={() => setDetailKnowledge(null)}
      />

      <ConfirmDialog
        isOpen={confirmState.open}
        title={
          confirmState.action === 'approve'
            ? `Approve Knowledge v${confirmState.target?.version ?? ''}?`
            : `Archive Knowledge v${confirmState.target?.version ?? ''}?`
        }
        message={
          confirmState.action === 'approve'
            ? 'Approving locks this version as immutable. Any future edits will require creating a new draft revision.'
            : 'Archiving prevents new AI Agents from linking this version. Versions referenced by active Agents cannot be archived.'
        }
        confirmLabel={confirmState.action === 'approve' ? 'Approve Version' : 'Archive Version'}
        confirmVariant={confirmState.action === 'approve' ? 'primary' : 'danger'}
        isSubmitting={isConfirming}
        onConfirm={handleConfirmLifecycle}
        onCancel={() => setConfirmState({ open: false, action: null, target: null })}
      />
    </div>
  );
}
