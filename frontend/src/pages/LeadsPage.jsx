import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Ban, Eye, Pencil, Plus, RotateCcw, Search, Upload } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  createLead,
  getLead,
  listLeads,
  markLeadOptOut,
  updateLead,
} from '../services/leadService';
import { extractApiErrorMessage } from '../services/api';
import {
  CONSENT_STATUS_OPTIONS,
  LEAD_LANGUAGE_OPTIONS,
  LEAD_SOURCE_OPTIONS,
  LEAD_STATUS_OPTIONS,
  getConsentStatusMeta,
  getLanguageLabel,
  getLeadStatusMeta,
  getSourceLabel,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import ConfirmDialog from '../components/ConfirmDialog';
import LeadFormModal from '../components/leads/LeadFormModal';
import LeadDetailModal from '../components/leads/LeadDetailModal';

export default function LeadsPage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);

  const canImport = isAdmin && permissions.has('leads:import');
  const canCreate = isAdmin && permissions.has('leads:create');
  const canEdit = isAdmin && permissions.has('leads:update');
  const canOptOut = permissions.has('leads:opt_out');

  const [leads, setLeads] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });
  const [page, setPage] = useState(1);

  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [courseInput, setCourseInput] = useState('');
  const [appliedCourse, setAppliedCourse] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [languageFilter, setLanguageFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [consentFilter, setConsentFilter] = useState('');
  const [dncFilter, setDncFilter] = useState('');

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  const [detailLead, setDetailLead] = useState(null);
  const [isDetailOpen, setIsDetailOpen] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [formMode, setFormMode] = useState('create');
  const [editingLead, setEditingLead] = useState(null);
  const [formError, setFormError] = useState('');
  const [isSubmittingForm, setIsSubmittingForm] = useState(false);

  const [optOutTarget, setOptOutTarget] = useState(null);
  const [isOptingOut, setIsOptingOut] = useState(false);

  const loadLeads = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const params = { page, limit: 20 };
      if (appliedSearch) params.search = appliedSearch;
      if (appliedCourse) params.course = appliedCourse;
      if (statusFilter) params.status = statusFilter;
      if (languageFilter) params.language = languageFilter;
      if (sourceFilter) params.source = sourceFilter;
      if (consentFilter) params.consentStatus = consentFilter;
      if (dncFilter) params.doNotCall = dncFilter;

      const data = await listLeads(params);
      setLeads(data.items || []);
      setPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load student leads.'));
    } finally {
      setIsLoading(false);
    }
  }, [
    page,
    appliedSearch,
    appliedCourse,
    statusFilter,
    languageFilter,
    sourceFilter,
    consentFilter,
    dncFilter,
  ]);

  useEffect(() => {
    loadLeads();
  }, [loadLeads]);

  function handleSearchSubmit(e) {
    e.preventDefault();
    setPage(1);
    setAppliedSearch(searchInput.trim());
    setAppliedCourse(courseInput.trim());
  }

  function handleResetFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setCourseInput('');
    setAppliedCourse('');
    setStatusFilter('');
    setLanguageFilter('');
    setSourceFilter('');
    setConsentFilter('');
    setDncFilter('');
    setPage(1);
  }

  async function handleViewLead(lead) {
    setDetailLead(lead);
    setIsDetailOpen(true);
    try {
      const fresh = await getLead(lead._id);
      if (fresh) setDetailLead(fresh);
    } catch {
      // Keep list snapshot if detail refresh fails
    }
  }

  function openCreateModal() {
    setFormMode('create');
    setEditingLead(null);
    setFormError('');
    setFormOpen(true);
  }

  function openEditModal(lead) {
    setIsDetailOpen(false);
    setFormMode('edit');
    setEditingLead(lead);
    setFormError('');
    setFormOpen(true);
  }

  async function handleFormSubmit(payload) {
    setIsSubmittingForm(true);
    setFormError('');
    setSuccessMessage('');
    try {
      if (formMode === 'create') {
        const res = await createLead(payload);
        setSuccessMessage(res.message || 'Lead created successfully.');
      } else if (editingLead) {
        const res = await updateLead(editingLead._id, payload);
        setSuccessMessage(res.message || 'Lead updated successfully.');
      }
      setFormOpen(false);
      await loadLeads();
    } catch (err) {
      setFormError(extractApiErrorMessage(err, 'Unable to save lead record.'));
    } finally {
      setIsSubmittingForm(false);
    }
  }

  async function handleConfirmOptOut() {
    if (!optOutTarget) return;
    setIsOptingOut(true);
    setErrorMessage('');
    setSuccessMessage('');
    try {
      const res = await markLeadOptOut(optOutTarget._id, 'Marked Do-Not-Call from Leads console');
      setSuccessMessage(res.message || `${optOutTarget.studentName} marked as Do-Not-Call.`);
      setOptOutTarget(null);
      setIsDetailOpen(false);
      await loadLeads();
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to mark lead as Do-Not-Call.'));
      setOptOutTarget(null);
    } finally {
      setIsOptingOut(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Student Leads
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Search, filter, inspect enquiries, and enforce Do-Not-Call preferences.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {canImport && (
            <Link
              to="/leads/import"
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 shadow-xs hover:bg-slate-50"
            >
              <Upload className="h-4 w-4 text-indigo-600" />
              <span>Import Leads</span>
            </Link>
          )}
          {canCreate && (
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-indigo-700"
            >
              <Plus className="h-4 w-4" />
              <span>Add Lead</span>
            </button>
          )}
        </div>
      </div>

      {successMessage && (
        <div
          role="status"
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          {successMessage}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 sm:flex-row sm:items-center"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={loadLeads}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <form onSubmit={handleSearchSubmit} className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="relative md:col-span-4">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search name, mobile, or course..."
              aria-label="Search leads"
              className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>

          <div className="md:col-span-2">
            <input
              type="text"
              value={courseInput}
              onChange={(e) => setCourseInput(e.target.value)}
              placeholder="Filter course..."
              aria-label="Filter by course"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            />
          </div>

          <div className="md:col-span-2">
            <select
              value={statusFilter}
              onChange={(e) => {
                setPage(1);
                setStatusFilter(e.target.value);
              }}
              aria-label="Filter by status"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Status</option>
              {LEAD_STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-2">
            <select
              value={languageFilter}
              onChange={(e) => {
                setPage(1);
                setLanguageFilter(e.target.value);
              }}
              aria-label="Filter by language"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Languages</option>
              {LEAD_LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex gap-2 md:col-span-2">
            <button
              type="submit"
              className="flex-1 rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-800"
            >
              Apply
            </button>
            <button
              type="button"
              onClick={handleResetFilters}
              aria-label="Reset lead filters"
              className="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 hover:bg-slate-50"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </div>

          <div className="md:col-span-3">
            <select
              value={sourceFilter}
              onChange={(e) => {
                setPage(1);
                setSourceFilter(e.target.value);
              }}
              aria-label="Filter by source"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Sources</option>
              {LEAD_SOURCE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3">
            <select
              value={consentFilter}
              onChange={(e) => {
                setPage(1);
                setConsentFilter(e.target.value);
              }}
              aria-label="Filter by consent"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Consent Status</option>
              {CONSENT_STATUS_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  Consent: {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="md:col-span-3">
            <select
              value={dncFilter}
              onChange={(e) => {
                setPage(1);
                setDncFilter(e.target.value);
              }}
              aria-label="Filter by Do-Not-Call"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              <option value="">All Do-Not-Call</option>
              <option value="false">Callable Only (Not DNC)</option>
              <option value="true">Do-Not-Call Only</option>
            </select>
          </div>
        </form>
      </div>

      {/* Leads Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        {isLoading ? (
          <div className="p-10 text-center text-sm text-slate-500">Loading student leads...</div>
        ) : leads.length === 0 ? (
          <div className="p-10 text-center">
            <p className="text-sm font-medium text-slate-700">No student leads found.</p>
            <p className="mt-1 text-xs text-slate-500">
              {canImport
                ? 'Import leads from Excel/CSV, add a lead manually, or adjust your filters.'
                : 'No leads match your current filters.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-4 py-3 sm:px-6">Student</th>
                  <th className="px-4 py-3">Course &amp; Qual.</th>
                  <th className="px-4 py-3">Language</th>
                  <th className="px-4 py-3">Source</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">DNC / Consent</th>
                  <th className="px-4 py-3 text-right sm:px-6">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 bg-white">
                {leads.map((lead) => {
                  const statusMeta = getLeadStatusMeta(lead.status);
                  const consentMeta = getConsentStatusMeta(lead.consentStatus);
                  const isOptedOut =
                    Boolean(lead.doNotCall) ||
                    lead.status === 'opted_out' ||
                    lead.consentStatus === 'opted_out';

                  return (
                    <tr key={lead._id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3.5 sm:px-6">
                        <p className="font-medium text-slate-900">{lead.studentName}</p>
                        <p className="font-mono text-xs text-slate-500">{lead.normalizedMobile}</p>
                      </td>
                      <td className="px-4 py-3.5 text-xs text-slate-700">
                        <p className="font-medium">{lead.course || '—'}</p>
                        <p className="text-slate-400">{lead.qualification || '—'}</p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-xs text-slate-600">
                        {getLanguageLabel(lead.preferredLanguage)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-xs text-slate-600">
                        {getSourceLabel(lead.source)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5">
                        <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5">
                        <div className="flex flex-col items-start gap-1">
                          {isOptedOut ? (
                            <StatusBadge variant="danger">DNC Active</StatusBadge>
                          ) : (
                            <StatusBadge variant={consentMeta.variant}>
                              Consent: {consentMeta.label}
                            </StatusBadge>
                          )}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 text-right sm:px-6">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleViewLead(lead)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            View
                          </button>
                          {canEdit && (
                            <button
                              type="button"
                              onClick={() => openEditModal(lead)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </button>
                          )}
                          {canOptOut && !isOptedOut && (
                            <button
                              type="button"
                              onClick={() => setOptOutTarget(lead)}
                              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100"
                            >
                              <Ban className="h-3.5 w-3.5" />
                              Do-Not-Call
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
          onPageChange={(nextPage) => setPage(nextPage)}
        />
      </div>

      <LeadDetailModal
        lead={detailLead}
        isOpen={isDetailOpen}
        canEdit={canEdit}
        canOptOut={canOptOut}
        onEdit={openEditModal}
        onRequestOptOut={(target) => setOptOutTarget(target)}
        onClose={() => setIsDetailOpen(false)}
      />

      {canCreate || canEdit ? (
        <LeadFormModal
          isOpen={formOpen}
          mode={formMode}
          initialLead={editingLead}
          isSubmitting={isSubmittingForm}
          apiError={formError}
          onSubmit={handleFormSubmit}
          onClose={() => setFormOpen(false)}
        />
      ) : null}

      <ConfirmDialog
        isOpen={Boolean(optOutTarget)}
        title="Mark Lead as Do-Not-Call"
        message={`Are you sure you want to mark ${optOutTarget?.studentName} (${optOutTarget?.normalizedMobile}) as Do-Not-Call? Opted-out leads are permanently protected from future calling and import overwrites.`}
        confirmLabel="Mark Do-Not-Call"
        confirmVariant="danger"
        isSubmitting={isOptingOut}
        onConfirm={handleConfirmOptOut}
        onCancel={() => setOptOutTarget(null)}
      />
    </div>
  );
}
