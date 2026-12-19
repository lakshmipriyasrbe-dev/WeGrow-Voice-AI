import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  BookOpen,
  FlaskConical,
  History,
  Lock,
  Pencil,
  Play,
  Square,
  Wrench,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  activateAgent,
  archiveAgent,
  deactivateAgent,
  getAgent,
  getAgentVersions,
  recoverAgent,
  updateAgent,
} from '../services/agentService';
import { extractApiErrorMessage } from '../services/api';
import {
  createIdempotencyKey,
  formatDateTime,
  getAgentLanguageLabel,
  getAgentStatusMeta,
  getKnowledgeTypeLabel,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import ConfirmDialog from '../components/ConfirmDialog';
import AgentFormModal from '../components/agents/AgentFormModal';
import AgentTestPreviewModal from '../components/agents/AgentTestPreviewModal';

export default function AgentDetailPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canUpdate = isAdmin && permissions.has('agents:update');
  const canTest = isAdmin && permissions.has('agents:test');

  const [agent, setAgent] = useState(null);
  const [versions, setVersions] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [statusNotice, setStatusNotice] = useState('');

  const [editOpen, setEditOpen] = useState(false);
  const [editError, setEditError] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const [previewOpen, setPreviewOpen] = useState(false);

  const [confirmState, setConfirmState] = useState({
    open: false,
    action: null, // 'activate' | 'deactivate' | 'archive'
  });
  const [isLifecycleSubmitting, setIsLifecycleSubmitting] = useState(false);

  const loadAgentDetail = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const detailRes = await getAgent(id);
      setAgent(detailRes.agent);

      if (isAdmin) {
        const verRes = await getAgentVersions(id, { page: 1, limit: 20 });
        setVersions(verRes.items || []);
      } else {
        setVersions([]);
      }
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load AI Agent details.'));
    } finally {
      setIsLoading(false);
    }
  }, [id, isAdmin]);

  useEffect(() => {
    loadAgentDetail();
  }, [loadAgentDetail]);

  async function handleSaveEdit(payload) {
    setIsSavingEdit(true);
    setEditError('');
    setStatusNotice('');
    try {
      const res = await updateAgent(id, payload);
      setEditOpen(false);
      setStatusNotice(`AI Agent updated (v${res.agent?.activeVersion ?? ''}).`);
      await loadAgentDetail();
    } catch (err) {
      setEditError(extractApiErrorMessage(err, 'Failed to update AI Agent.'));
    } finally {
      setIsSavingEdit(false);
    }
  }

  async function handleConfirmLifecycle() {
    if (!confirmState.action) return;
    setIsLifecycleSubmitting(true);
    setErrorMessage('');
    setStatusNotice('');
    try {
      const idemPayload = { idempotencyKey: createIdempotencyKey(`ag_${confirmState.action}`) };
      if (confirmState.action === 'activate') {
        await activateAgent(id, idemPayload);
        setStatusNotice('AI Agent activated and marked operational.');
      } else if (confirmState.action === 'deactivate') {
        await deactivateAgent(id, idemPayload);
        setStatusNotice('AI Agent deactivated.');
      } else if (confirmState.action === 'archive') {
        await archiveAgent(id, { ...idemPayload, reason: 'Archived by Admin' });
        setStatusNotice('AI Agent archived.');
      }
      setConfirmState({ open: false, action: null });
      await loadAgentDetail();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to change AI Agent status.'));
      setConfirmState({ open: false, action: null });
    } finally {
      setIsLifecycleSubmitting(false);
    }
  }

  async function handleRecoverAgent() {
    setErrorMessage('');
    setStatusNotice('');
    try {
      await recoverAgent(id);
      setStatusNotice('AI Agent recovery reconciliation completed.');
      await loadAgentDetail();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to recover AI Agent.'));
    }
  }

  if (isLoading && !agent) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        Loading AI Agent...
      </div>
    );
  }

  if (!agent && errorMessage) {
    return (
      <div className="space-y-4">
        <Link to="/agents" className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600">
          <ArrowLeft className="h-3.5 w-3.5" /> Back to AI Agents
        </Link>
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {errorMessage}
        </div>
      </div>
    );
  }

  const statusMeta = getAgentStatusMeta(agent?.status);
  const needsRecovery = Boolean(isAdmin && agent?.requiresRecovery);
  const isArchived = agent?.status === 'archived';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Link
            to="/agents"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to AI Agents
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{agent?.name}</h1>
            <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
            <StatusBadge variant={agent?.isOperational ? 'success' : 'neutral'}>
              {agent?.isOperational ? 'Operational' : 'Not Operational'}
            </StatusBadge>
          </div>
          <p className="text-sm text-slate-600">
            {agent?.identity} • {agent?.roleTitle} • Primary:{' '}
            {getAgentLanguageLabel(agent?.primaryLanguage)}
          </p>
        </div>

        {/* Admin Actions */}
        {isAdmin && agent && (
          <div className="flex flex-wrap items-center gap-2">
            {canTest && !needsRecovery && (
              <button
                type="button"
                onClick={() => setPreviewOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-100"
              >
                <FlaskConical className="h-4 w-4" />
                <span>Test Preview</span>
              </button>
            )}

            {canUpdate && !isArchived && (
              <button
                type="button"
                onClick={() => {
                  setEditError('');
                  setEditOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                <Pencil className="h-4 w-4" />
                <span>Edit Config</span>
              </button>
            )}

            {canUpdate && (agent.status === 'draft' || agent.status === 'inactive') && (
              <button
                type="button"
                onClick={() => setConfirmState({ open: true, action: 'activate' })}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
              >
                <Play className="h-4 w-4" />
                <span>Activate</span>
              </button>
            )}

            {canUpdate && agent.status === 'active' && (
              <button
                type="button"
                onClick={() => setConfirmState({ open: true, action: 'deactivate' })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2 text-sm font-medium text-amber-800 hover:bg-amber-100"
              >
                <Square className="h-4 w-4" />
                <span>Deactivate</span>
              </button>
            )}

            {canUpdate && !isArchived && (
              <button
                type="button"
                onClick={() => setConfirmState({ open: true, action: 'archive' })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 px-3.5 py-2 text-sm font-medium text-rose-700 hover:bg-rose-50"
              >
                <Archive className="h-4 w-4" />
                <span>Archive</span>
              </button>
            )}
          </div>
        )}
      </div>

      {needsRecovery && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
            <span>
              Agent sync state is <strong>{agent.syncStatus}</strong> or has an outstanding ledger checkpoint. Explicit recovery is required before edits or activation.
            </span>
          </div>
          {canUpdate && (
            <button
              type="button"
              onClick={handleRecoverAgent}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800"
            >
              <Wrench className="h-3.5 w-3.5" />
              Recover Agent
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
            onClick={loadAgentDetail}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Configuration Summary */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 className="text-base font-semibold text-slate-900">Profile &amp; Languages</h2>
          <dl className="space-y-2.5 text-sm">
            <div>
              <dt className="text-xs font-medium text-slate-500">Description</dt>
              <dd className="text-slate-800">{agent?.description || '—'}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-slate-500">Personality Style</dt>
              <dd className="text-slate-800">{agent?.personalityStyle}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-slate-500">Greeting Message</dt>
              <dd className="mt-1 rounded-lg bg-slate-50 p-3 text-slate-800">{agent?.welcomeGreeting}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-slate-500">Supported Languages</dt>
              <dd className="text-slate-800">
                {(agent?.supportedLanguages || []).map(getAgentLanguageLabel).join(', ')}
              </dd>
            </div>
          </dl>
        </section>

        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center gap-2">
            <BookOpen className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">
              Linked Approved Knowledge ({agent?.linkedKnowledgeVersions?.length || 0})
            </h2>
          </div>

          {!agent?.linkedKnowledgeVersions?.length ? (
            <p className="text-sm text-amber-700">
              No approved Knowledge versions are currently linked. Link at least one before activation.
            </p>
          ) : (
            <ul className="divide-y divide-slate-100 text-sm">
              {agent.linkedKnowledgeVersions.map((ref) => (
                <li
                  key={String(ref.knowledgeBaseId)}
                  className="flex items-center justify-between py-2.5 first:pt-0 last:pb-0"
                >
                  <div>
                    <Link
                      to={`/knowledge/series/${ref.seriesId}`}
                      className="font-medium text-indigo-700 hover:underline"
                    >
                      {ref.title}
                    </Link>
                    <p className="text-xs text-slate-500">
                      {getKnowledgeTypeLabel(ref.type)} • {getAgentLanguageLabel(ref.language)}
                    </p>
                  </div>
                  <StatusBadge variant="success">v{ref.version}</StatusBadge>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Admin-only Instructions, Escalation, Locked Guardrails, and Version History */}
      {isAdmin && agent && (
        <>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <h2 className="text-base font-semibold text-slate-900">
                Conversation Objectives &amp; Instructions
              </h2>
              <div className="space-y-2 text-sm">
                <div>
                  <p className="text-xs font-medium text-slate-500">AI Disclosure Instructions</p>
                  <p className="text-slate-800">{agent.instructions?.introductionInstructions}</p>
                </div>
                <div>
                  <p className="text-xs font-medium text-slate-500">Objectives</p>
                  <ul className="list-disc pl-5 text-slate-700">
                    {(agent.instructions?.objectives || []).map((obj, idx) => (
                      <li key={idx}>{obj}</li>
                    ))}
                  </ul>
                </div>
                <div>
                  <p className="text-xs font-medium text-slate-500">Enquiry Handling</p>
                  <p className="text-slate-700">{agent.instructions?.enquiryHandlingInstructions}</p>
                </div>
              </div>
            </section>

            <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-emerald-700" />
                <h2 className="text-base font-semibold text-slate-900">
                  Escalation &amp; Locked Compliance Guardrails
                </h2>
              </div>
              <p className="text-xs text-slate-600">
                Escalation handover message: {agent.escalationRules?.escalationMessage}
              </p>
              <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3 text-xs text-emerald-900">
                Do-Not-Call protection, verified consent enforcement, immediate opt-out, unapproved fee blocking, and no-placement-guarantee rules are permanently enforced by the backend.
              </div>
            </section>
          </div>

          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
            <div className="flex items-center gap-2 border-b border-slate-200 px-5 py-4">
              <History className="h-4 w-4 text-indigo-600" />
              <h2 className="text-base font-semibold text-slate-900">Agent Version History</h2>
            </div>

            {versions.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500">
                No committed snapshots recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  <thead className="bg-slate-50 text-xs font-semibold uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-3">Version</th>
                      <th className="px-4 py-3">Status Snapshot</th>
                      <th className="px-4 py-3">Linked Knowledge</th>
                      <th className="px-4 py-3">Snapshot Hash</th>
                      <th className="px-4 py-3">Committed At</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {versions.map((ver) => {
                      const snapStatus = getAgentStatusMeta(ver.configSnapshot?.status);
                      return (
                        <tr key={ver._id}>
                          <td className="px-4 py-3 font-semibold text-slate-900">v{ver.version}</td>
                          <td className="px-4 py-3">
                            <StatusBadge variant={snapStatus.variant}>{snapStatus.label}</StatusBadge>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">
                            {(ver.configSnapshot?.linkedKnowledgeVersions || [])
                              .map((k) => `${k.title} (v${k.version})`)
                              .join(', ') || 'None'}
                          </td>
                          <td className="px-4 py-3 font-mono text-xs text-slate-500">
                            {String(ver.snapshotHash || '').slice(0, 12)}...
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500">
                            {formatDateTime(ver.committedAt || ver.createdAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      <AgentFormModal
        isOpen={editOpen}
        mode="edit"
        initialData={agent}
        isSubmitting={isSavingEdit}
        serverError={editError}
        onSubmit={handleSaveEdit}
        onClose={() => setEditOpen(false)}
      />

      <AgentTestPreviewModal
        isOpen={previewOpen}
        agent={agent}
        onClose={() => setPreviewOpen(false)}
      />

      <ConfirmDialog
        isOpen={confirmState.open}
        title={
          confirmState.action === 'activate'
            ? `Activate ${agent?.name || 'AI Agent'}?`
            : confirmState.action === 'deactivate'
              ? `Deactivate ${agent?.name || 'AI Agent'}?`
              : `Archive ${agent?.name || 'AI Agent'}?`
        }
        message={
          confirmState.action === 'activate'
            ? 'Activating verifies and reserves every linked approved Knowledge version before marking this Agent operational.'
            : confirmState.action === 'deactivate'
              ? 'Deactivating removes operational readiness and releases active Knowledge version locks.'
              : 'Archiving permanently locks this AI Agent against future edits or reactivation.'
        }
        confirmLabel={
          confirmState.action === 'activate'
            ? 'Activate Agent'
            : confirmState.action === 'deactivate'
              ? 'Deactivate Agent'
              : 'Archive Agent'
        }
        confirmVariant={confirmState.action === 'archive' ? 'danger' : 'primary'}
        isSubmitting={isLifecycleSubmitting}
        onConfirm={handleConfirmLifecycle}
        onCancel={() => setConfirmState({ open: false, action: null })}
      />
    </div>
  );
}
