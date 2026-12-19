import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BookOpen, Eye, FolderOpen, Plus, RotateCcw, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  createKnowledgeSeries,
  getKnowledgeVersion,
  listKnowledgeSeries,
  listKnowledgeVersions,
} from '../services/knowledgeService';
import { extractApiErrorMessage } from '../services/api';
import {
  AGENT_LANGUAGE_OPTIONS,
  KNOWLEDGE_STATUS_OPTIONS,
  KNOWLEDGE_TYPE_OPTIONS,
  formatDateTime,
  getAgentLanguageLabel,
  getKnowledgeStatusMeta,
  getKnowledgeTypeLabel,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import KnowledgeFormModal from '../components/knowledge/KnowledgeFormModal';
import KnowledgeDetailModal from '../components/knowledge/KnowledgeDetailModal';

export default function KnowledgePage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);
  const canCreate = isAdmin && permissions.has('knowledge:create');

  const [activeTab, setActiveTab] = useState(isAdmin ? 'series' : 'versions');
  const [seriesList, setSeriesList] = useState([]);
  const [versionsList, setVersionsList] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [languageFilter, setLanguageFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState(isAdmin ? '' : 'approved');

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  const [detailKnowledge, setDetailKnowledge] = useState(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const params = { page, limit: 20 };
      if (appliedSearch) params.search = appliedSearch;
      if (typeFilter) params.type = typeFilter;
      if (languageFilter) params.language = languageFilter;

      if (activeTab === 'series') {
        const data = await listKnowledgeSeries(params);
        setSeriesList(data.items || []);
        setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
      } else {
        if (isAdmin && statusFilter) {
          params.status = statusFilter;
        }
        const data = await listKnowledgeVersions(params);
        setVersionsList(data.items || []);
        setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
      }
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load knowledge base entries.'));
    } finally {
      setIsLoading(false);
    }
  }, [activeTab, page, appliedSearch, typeFilter, languageFilter, statusFilter, isAdmin]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (page === 1 && appliedSearch === trimmed) {
      loadData();
      return;
    }
    setPage(1);
    setAppliedSearch(trimmed);
  }

  function handleResetFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setTypeFilter('');
    setLanguageFilter('');
    setStatusFilter(isAdmin ? '' : 'approved');
    setPage(1);
  }

  async function handleCreateSeries(payload) {
    setIsCreating(true);
    setCreateError('');
    setSuccessMessage('');
    try {
      const result = await createKnowledgeSeries(payload);
      setCreateOpen(false);
      setSuccessMessage(`Knowledge Series "${result.series?.title || payload.title}" created with Draft v1.`);
      setActiveTab('series');
      setPage(1);
      await loadData();
    } catch (err) {
      setCreateError(extractApiErrorMessage(err, 'Failed to create Knowledge Series.'));
    } finally {
      setIsCreating(false);
    }
  }

  async function handleViewVersion(id) {
    try {
      const res = await getKnowledgeVersion(id);
      setDetailKnowledge(res.knowledge);
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load knowledge details.'));
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Knowledge Base</h1>
          <p className="mt-1 text-sm text-slate-600">
            {isAdmin
              ? 'Manage immutable versioned course, fee, FAQ, and admissions policy knowledge.'
              : 'Browse approved course, fee, FAQ, and policy knowledge entries.'}
          </p>
        </div>

        {canCreate && (
          <button
            type="button"
            onClick={() => {
              setCreateError('');
              setCreateOpen(true);
            }}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            <span>Create Knowledge Series</span>
          </button>
        )}
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-2">
        <button
          type="button"
          onClick={() => {
            setActiveTab('series');
            setPage(1);
          }}
          className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors ${
            activeTab === 'series'
              ? 'bg-indigo-600 text-white'
              : 'bg-white text-slate-700 hover:bg-slate-100'
          }`}
        >
          Knowledge Series
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab('versions');
            setPage(1);
          }}
          className={`rounded-lg px-4 py-2 text-sm font-medium transition-colors ${
            activeTab === 'versions'
              ? 'bg-indigo-600 text-white'
              : 'bg-white text-slate-700 hover:bg-slate-100'
          }`}
        >
          {isAdmin ? 'All Versions' : 'Approved Knowledge'}
        </button>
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
            onClick={loadData}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Search & Filters */}
      <form
        onSubmit={handleSearchSubmit}
        className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-xs sm:grid-cols-2 lg:grid-cols-5"
      >
        <div className="relative lg:col-span-2">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
          <input
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search title, summary, or keywords..."
            aria-label="Search knowledge base"
            className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <select
          aria-label="Filter by category"
          value={typeFilter}
          onChange={(e) => {
            setTypeFilter(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="">All Categories</option>
          {KNOWLEDGE_TYPE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>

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

        {activeTab === 'versions' && isAdmin ? (
          <select
            aria-label="Filter by version status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
          >
            <option value="">All Statuses</option>
            {KNOWLEDGE_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        ) : (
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
              aria-label="Reset filters"
              className="rounded-lg border border-slate-200 px-3 py-2 text-slate-600 hover:bg-slate-50"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </div>
        )}
      </form>

      {/* Content List */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="p-8 text-center text-sm text-slate-500">Loading knowledge entries...</div>
        ) : activeTab === 'series' ? (
          seriesList.length === 0 ? (
            <div className="p-10 text-center">
              <BookOpen className="mx-auto h-8 w-8 text-slate-400" />
              <p className="mt-2 text-sm font-medium text-slate-800">No Knowledge Series found</p>
              <p className="mt-1 text-xs text-slate-500">
                {canCreate
                  ? 'Create a Knowledge Series to add course, fee, FAQ, or policy content.'
                  : 'No approved knowledge series match the selected filters.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold uppercase text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Series Title</th>
                    <th className="px-4 py-3">Category</th>
                    <th className="px-4 py-3">Language</th>
                    <th className="px-4 py-3">Latest Approved</th>
                    {isAdmin && <th className="px-4 py-3">Draft Status</th>}
                    <th className="px-4 py-3">Updated</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {seriesList.map((series) => (
                    <tr key={series._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3">
                        <Link
                          to={`/knowledge/series/${series._id}`}
                          className="font-medium text-indigo-700 hover:underline"
                        >
                          {series.title}
                        </Link>
                        <p className="text-xs text-slate-500">{series.slug}</p>
                      </td>
                      <td className="px-4 py-3 text-slate-700">{getKnowledgeTypeLabel(series.type)}</td>
                      <td className="px-4 py-3 text-slate-700">{getAgentLanguageLabel(series.language)}</td>
                      <td className="px-4 py-3">
                        {series.latestApprovedVersion ? (
                          <StatusBadge variant="success">v{series.latestApprovedVersion} Approved</StatusBadge>
                        ) : (
                          <StatusBadge variant="neutral">None</StatusBadge>
                        )}
                      </td>
                      {isAdmin && (
                        <td className="px-4 py-3">
                          {series.currentDraftVersion ? (
                            <StatusBadge variant="warning">v{series.currentDraftVersion} Draft</StatusBadge>
                          ) : (
                            <span className="text-xs text-slate-500">No active draft</span>
                          )}
                        </td>
                      )}
                      <td className="px-4 py-3 text-xs text-slate-500">
                        {formatDateTime(series.updatedAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Link
                          to={`/knowledge/series/${series._id}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          <span>Open History</span>
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : versionsList.length === 0 ? (
          <div className="p-10 text-center">
            <BookOpen className="mx-auto h-8 w-8 text-slate-400" />
            <p className="mt-2 text-sm font-medium text-slate-800">No Knowledge versions found</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase text-slate-500">
                <tr>
                  <th className="px-4 py-3">Title</th>
                  <th className="px-4 py-3">Version</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Language</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {versionsList.map((kb) => {
                  const meta = getKnowledgeStatusMeta(kb.status);
                  return (
                    <tr key={kb._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 font-medium text-slate-900">{kb.title}</td>
                      <td className="px-4 py-3 text-slate-700">v{kb.version}</td>
                      <td className="px-4 py-3 text-slate-700">{getKnowledgeTypeLabel(kb.type)}</td>
                      <td className="px-4 py-3 text-slate-700">{getAgentLanguageLabel(kb.language)}</td>
                      <td className="px-4 py-3">
                        <StatusBadge variant={meta.variant}>{meta.label}</StatusBadge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleViewVersion(kb._id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            <span>View</span>
                          </button>
                          <Link
                            to={`/knowledge/series/${kb.seriesId}`}
                            className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-indigo-700 hover:bg-indigo-50"
                          >
                            Series
                          </Link>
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

      <KnowledgeFormModal
        isOpen={createOpen}
        mode="createSeries"
        isSubmitting={isCreating}
        serverError={createError}
        onSubmit={handleCreateSeries}
        onClose={() => setCreateOpen(false)}
      />

      <KnowledgeDetailModal
        isOpen={Boolean(detailKnowledge)}
        knowledge={detailKnowledge}
        onClose={() => setDetailKnowledge(null)}
      />
    </div>
  );
}
