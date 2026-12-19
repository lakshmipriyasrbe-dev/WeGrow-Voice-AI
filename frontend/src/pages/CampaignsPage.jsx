import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Eye, Megaphone, Pencil, Plus, RotateCcw, Search } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  createCampaign,
  listCampaigns,
  updateCampaign,
} from '../services/campaignService';
import { extractApiErrorMessage } from '../services/api';
import {
  CAMPAIGN_LANGUAGE_OPTIONS,
  CAMPAIGN_STATUS_OPTIONS,
  formatCalendarDateKey,
  getCampaignLanguageLabel,
  getCampaignStatusMeta,
  isFutureCalendarDateKey,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import CampaignFormModal from '../components/campaigns/CampaignFormModal';

export default function CampaignsPage() {
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);

  const canCreate = isAdmin && permissions.has('campaigns:create');
  const canUpdate = isAdmin && permissions.has('campaigns:update');

  const [campaigns, setCampaigns] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [languageFilter, setLanguageFilter] = useState('');

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [isForbidden, setIsForbidden] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');

  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState('create');
  const [editingCampaign, setEditingCampaign] = useState(null);
  const [formError, setFormError] = useState('');
  const [isSubmittingForm, setIsSubmittingForm] = useState(false);

  const loadCampaigns = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    setIsForbidden(false);
    try {
      const params = { page, limit: 20 };
      if (appliedSearch) params.search = appliedSearch;
      if (statusFilter) params.status = statusFilter;
      if (languageFilter) params.language = languageFilter;

      const data = await listCampaigns(params);
      setCampaigns(data.items || []);
      setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
    } catch (err) {
      if (err?.response?.status === 403) {
        setIsForbidden(true);
      }
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load campaigns.'));
    } finally {
      setIsLoading(false);
    }
  }, [page, appliedSearch, statusFilter, languageFilter]);

  useEffect(() => {
    loadCampaigns();
  }, [loadCampaigns]);

  useEffect(() => {
    if (canCreate && searchParams.get('create') === '1') {
      setFormMode('create');
      setEditingCampaign(null);
      setFormError('');
      setFormOpen(true);
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('create');
      setSearchParams(nextParams, { replace: true });
    }
  }, [canCreate, searchParams, setSearchParams]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (page === 1 && appliedSearch === trimmed) {
      loadCampaigns();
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

  function openCreateModal() {
    setFormMode('create');
    setEditingCampaign(null);
    setFormError('');
    setFormOpen(true);
  }

  function openEditModal(campaign) {
    setFormMode('edit');
    setEditingCampaign(campaign);
    setFormError('');
    setFormOpen(true);
  }

  async function handleFormSubmit(payload) {
    setIsSubmittingForm(true);
    setFormError('');
    setSuccessMessage('');
    try {
      if (formMode === 'create') {
        const res = await createCampaign(payload);
        setSuccessMessage(res.message || 'Campaign created successfully.');
      } else if (editingCampaign) {
        const res = await updateCampaign(editingCampaign._id, payload);
        setSuccessMessage(res.message || 'Campaign updated successfully.');
      }
      setFormOpen(false);
      await loadCampaigns();
    } catch (err) {
      setFormError(extractApiErrorMessage(err, 'Failed to save campaign.'));
    } finally {
      setIsSubmittingForm(false);
    }
  }

  if (isForbidden) {
    return (
      <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800">
        <h1 className="text-lg font-semibold">Access Restricted</h1>
        <p className="mt-1">{errorMessage || 'You do not have permission to view campaigns.'}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Campaign Management
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Organize target lead pools, calling schedules, and Staff assignments for upcoming AI
            voice outreach.
          </p>
        </div>

        {canCreate && (
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            Create Campaign
          </button>
        )}
      </div>

      {!isAdmin && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs font-medium text-indigo-900">
          Showing campaigns currently assigned to your Staff account. Contact an Administrator for
          campaign configuration or lead selection updates.
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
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
            onClick={loadCampaigns}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Search & Filters */}
      <form
        onSubmit={handleSearchSubmit}
        className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs"
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative lg:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search campaign name or objective..."
              aria-label="Search campaigns"
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by campaign status"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Statuses</option>
            {CAMPAIGN_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            value={languageFilter}
            onChange={(e) => {
              setLanguageFilter(e.target.value);
              setPage(1);
            }}
            aria-label="Filter by campaign language"
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">All Languages</option>
            {CAMPAIGN_LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={handleResetFilters}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset
          </button>
          <button
            type="submit"
            className="rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Apply Filters
          </button>
        </div>
      </form>

      {/* Campaigns Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="space-y-3 p-6">
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
            <div className="h-10 w-full animate-pulse rounded bg-slate-100" />
          </div>
        ) : campaigns.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-slate-100 text-slate-500">
              <Megaphone className="h-6 w-6" />
            </div>
            <h2 className="mt-3 text-base font-semibold text-slate-900">No campaigns found</h2>
            <p className="mt-1 max-w-md text-xs text-slate-500">
              {isAdmin
                ? 'Create a campaign to organize leads, calling schedules, and Staff assignments.'
                : 'No campaigns match your current filters or Staff assignments.'}
            </p>
            {canCreate && (
              <button
                type="button"
                onClick={openCreateModal}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <Plus className="h-3.5 w-3.5" />
                Create First Campaign
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  <tr>
                    <th className="px-4 py-3">Campaign</th>
                    <th className="px-4 py-3">Language</th>
                    <th className="px-4 py-3">Schedule</th>
                    <th className="px-4 py-3">Staff</th>
                    <th className="px-4 py-3">Leads (Selected / Eligible / Excluded)</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 bg-white">
                  {campaigns.map((campaign) => {
                    const statusMeta = getCampaignStatusMeta(campaign.status);
                    const analytics = campaign.analytics || {};
                    const isTerminal =
                      campaign.status === 'completed' || campaign.status === 'cancelled';
                    const isFutureDraft =
                      campaign.status === 'draft' &&
                      isFutureCalendarDateKey(
                        campaign.startDateKey || campaign.startDate,
                        campaign.callingWindow?.timezone
                      );

                    return (
                      <tr key={campaign._id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3">
                          <Link
                            to={`/campaigns/${campaign._id}`}
                            className="font-semibold text-indigo-700 hover:underline"
                          >
                            {campaign.name}
                          </Link>
                          <p className="mt-0.5 line-clamp-1 max-w-xs text-xs text-slate-500">
                            {campaign.objective}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-700">
                          {getCampaignLanguageLabel(campaign.language)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                          <div>
                            {formatCalendarDateKey(campaign.startDateKey || campaign.startDate)} –{' '}
                            {formatCalendarDateKey(campaign.endDateKey || campaign.endDate)}
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-400">
                            {campaign.callingWindow?.startTime}–{campaign.callingWindow?.endTime} (
                            {campaign.callingWindow?.timezone || 'Asia/Kolkata'})
                          </div>
                          {isFutureDraft && (
                            <span className="mt-1 inline-block rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                              Scheduled in Draft
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-slate-700">
                          {analytics.assignedStaffCount ?? campaign.assignedStaff?.length ?? 0}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-xs">
                          <span className="font-semibold text-slate-900">
                            {analytics.totalSelectedLeads ?? 0}
                          </span>{' '}
                          <span className="text-slate-400">/</span>{' '}
                          <span className="font-semibold text-emerald-700">
                            {analytics.eligibleLeads ?? 0}
                          </span>{' '}
                          <span className="text-slate-400">/</span>{' '}
                          <span className="font-semibold text-rose-700">
                            {analytics.excludedLeads ?? 0}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-2">
                            <Link
                              to={`/campaigns/${campaign._id}`}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              Details
                            </Link>
                            {canUpdate && !isTerminal && (
                              <button
                                type="button"
                                onClick={() => openEditModal(campaign)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                                Edit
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

            <Pagination
              page={pagination.page}
              pages={pagination.pages}
              total={pagination.total}
              onPageChange={(nextPage) => setPage(nextPage)}
            />
          </>
        )}
      </div>

      {canCreate || canUpdate ? (
        <CampaignFormModal
          isOpen={formOpen}
          mode={formMode}
          initialCampaign={editingCampaign}
          isSubmitting={isSubmittingForm}
          apiError={formError}
          onSubmit={handleFormSubmit}
          onClose={() => setFormOpen(false)}
        />
      ) : null}
    </div>
  );
}
