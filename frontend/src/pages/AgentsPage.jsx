import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bot, Eye, Pencil, Plus, RotateCcw, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { createAgent, listAgents, updateAgent } from '../services/agentService';
import { extractApiErrorMessage } from '../services/api';
import {
  AGENT_LANGUAGE_OPTIONS,
  AGENT_STATUS_OPTIONS,
  formatDateTime,
  getAgentLanguageLabel,
  getAgentStatusMeta,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import AgentFormModal from '../components/agents/AgentFormModal';

export default function AgentsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canCreate = isAdmin && permissions.has('agents:create');
  const canUpdate = isAdmin && permissions.has('agents:update');

  const [agents, setAgents] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [languageFilter, setLanguageFilter] = useState('');

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const [formState, setFormState] = useState({ open: false, mode: 'create', target: null });
  const [formError, setFormError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const loadAgents = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const params = { page, limit: 20 };
      if (appliedSearch) params.search = appliedSearch;
      if (isAdmin && statusFilter) params.status = statusFilter;
      if (languageFilter) params.language = languageFilter;

      const data = await listAgents(params);
      setAgents(data.items || []);
      setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load AI Agents.'));
    } finally {
      setIsLoading(false);
    }
  }, [page, appliedSearch, statusFilter, languageFilter, isAdmin]);

  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (page === 1 && appliedSearch === trimmed) {
      loadAgents();
      return;
    }
    setPage(1);
    setAppliedSearch(trimmed);
  }

  function handleResetFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setStatusFilter('');
    setLanguageFilter('');
    setPage(1);
  }

  async function handleFormSubmit(payload) {
    setIsSubmitting(true);
    setFormError('');
    setSuccessMessage('');
    try {
      if (formState.mode === 'create') {
        const res = await createAgent(payload);
        setSuccessMessage(`AI Agent "${res.agent?.name || payload.name}" created in draft status.`);
      } else if (formState.mode === 'edit' && formState.target) {
        const res = await updateAgent(formState.target._id, payload);
        setSuccessMessage(
          `AI Agent "${res.agent?.name || payload.name}" updated cleanly (v${res.agent?.activeVersion ?? ''}).`
        );
      }
      setFormState({ open: false, mode: 'create', target: null });
      await loadAgents();
    } catch (err) {
      setFormError(extractApiErrorMessage(err, 'Failed to save AI Agent.'));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">AI Agents</h1>
          <p className="mt-1 text-sm text-slate-600">
            {isAdmin
              ? 'Configure Tamil, English, and Tanglish admissions AI agents linked to approved knowledge.'
              : 'View active, synchronized AI admissions agents authorized by administration.'}
          </p>
        </div>

        {canCreate && (
          <button
            type="button"
            onClick={() => {
              setFormError('');
              setFormState({ open: true, mode: 'create', target: null });
            }}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            <span>Create AI Agent</span>
          </button>
        )}
      </div>

      {successMessage && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">
          {successMessage}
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
            onClick={loadAgents}
            className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Search & Filters */}
      <form
        onSubmit={handleSearchSubmit}
        className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs sm:grid-cols-2 lg:grid-cols-4"
      >
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search agent name or identity..."
            aria-label="Search AI agents"
            className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
          />
        </div>

        {isAdmin && (
          <select
            aria-label="Filter by agent status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          >
            <option value="">All Statuses</option>
            {AGENT_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        )}

        <select
          aria-label="Filter by language"
          value={languageFilter}
          onChange={(e) => {
            setLanguageFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="">All Languages</option>
          {AGENT_LANGUAGE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

        <div className="flex gap-2">
          <button
            type="submit"
            className="flex-1 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800"
          >
            Search
          </button>
          <button
            type="button"
            onClick={handleResetFilters}
            aria-label="Reset agent filters"
            className="rounded-lg border border-slate-200 px-3 py-2 text-slate-600 hover:bg-slate-50"
          >
            <RotateCcw className="h-4 w-4" />
          </button>
        </div>
      </form>

      {/* Agents Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading AI Agents...</div>
        ) : agents.length === 0 ? (
          <div className="p-10 text-center">
            <Bot className="mx-auto h-8 w-8 text-slate-400" />
            <p className="mt-2 text-sm font-medium text-slate-800">No AI Agents found</p>
            <p className="mt-1 text-xs text-slate-500">
              {isAdmin
                ? 'Create an AI Agent and link approved knowledge to configure admissions workflows.'
                : 'No operational active AI Agents are currently available.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Agent</th>
                  <th className="px-4 py-3">Languages</th>
                  <th className="px-4 py-3">Lifecycle</th>
                  <th className="px-4 py-3">Operational / Sync</th>
                  <th className="px-4 py-3">Updated</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {agents.map((agent) => {
                  const statusMeta = getAgentStatusMeta(agent.status);
                  const needsRecovery = Boolean(agent.requiresRecovery);

                  return (
                    <tr key={agent._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <Link
                          to={`/agents/${agent._id}`}
                          className="font-medium text-indigo-700 hover:underline"
                        >
                          {agent.name}
                        </Link>
                        <p className="text-xs text-slate-500">
                          {agent.description || agent.identity}
                        </p>
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-700">
                        {(agent.supportedLanguages || [agent.primaryLanguage])
                          .map(getAgentLanguageLabel)
                          .join(', ')}
                      </td>
                      <td className="px-4 py-3">
                        <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                      </td>
                      <td className="px-4 py-3">
                        {needsRecovery ? (
                          <StatusBadge variant="danger">Recovery Required</StatusBadge>
                        ) : agent.isOperational ? (
                          <StatusBadge variant="success">Operational</StatusBadge>
                        ) : (
                          <StatusBadge variant="neutral">Not Operational</StatusBadge>
                        )}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {formatDateTime(agent.updatedAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-2">
                          <Link
                            to={`/agents/${agent._id}`}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            <span>View</span>
                          </Link>

                          {canUpdate && agent.status !== 'archived' && (
                            <button
                              type="button"
                              onClick={() => {
                                setFormError('');
                                setFormState({ open: true, mode: 'edit', target: agent });
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              <span>Edit</span>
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

        <Pagination
          page={pagination.page}
          pages={pagination.pages}
          total={pagination.total}
          onPageChange={setPage}
        />
      </div>

      <AgentFormModal
        isOpen={formState.open}
        mode={formState.mode}
        initialData={formState.target}
        isSubmitting={isSubmitting}
        serverError={formError}
        onSubmit={handleFormSubmit}
        onClose={() => setFormState({ open: false, mode: 'create', target: null })}
      />
    </div>
  );
}
