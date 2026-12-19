import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Filter,
  ListChecks,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import { listLeads } from '../../services/leadService';
import {
  addCampaignLeads,
  previewCampaignLeadSelection,
} from '../../services/campaignService';
import { extractApiErrorMessage } from '../../services/api';
import {
  CONSENT_STATUS_OPTIONS,
  LEAD_LANGUAGE_OPTIONS,
  LEAD_SOURCE_OPTIONS,
  LEAD_STATUS_OPTIONS,
  getConsentStatusMeta,
  getExclusionReasonLabel,
  getLanguageLabel,
  getLeadStatusMeta,
} from '../../utils/formatters';
import StatusBadge from '../StatusBadge';
import Pagination from '../Pagination';

const MAX_INDIVIDUAL_IDS = 500;
const MAX_BULK_LEADS = 10000;

export default function CampaignLeadSelectorModal({
  isOpen,
  campaignId,
  campaignName = '',
  onLeadsAdded,
  onClose,
}) {
  const [stage, setStage] = useState('select'); // 'select' | 'preview' | 'result'
  const [mode, setMode] = useState('individual'); // 'individual' | 'filter'

  // Mode A: Individual selection state
  const [leadRows, setLeadRows] = useState([]);
  const [leadPage, setLeadPage] = useState(1);
  const [leadPagination, setLeadPagination] = useState({ page: 1, limit: 12, total: 0, pages: 1 });
  const [indSearchInput, setIndSearchInput] = useState('');
  const [indSearchApplied, setIndSearchApplied] = useState('');
  const [indStatusFilter, setIndStatusFilter] = useState('');
  const [indLanguageFilter, setIndLanguageFilter] = useState('');
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [isLoadingLeads, setIsLoadingLeads] = useState(false);
  const [leadsError, setLeadsError] = useState('');

  // Mode B: Filter-based selection state
  const [filterSearch, setFilterSearch] = useState('');
  const [filterCourse, setFilterCourse] = useState('');
  const [filterStatus, setFilterStatus] = useState('');
  const [filterLanguage, setFilterLanguage] = useState('');
  const [filterSource, setFilterSource] = useState('');
  const [filterConsentStatus, setFilterConsentStatus] = useState('');
  const [filterDoNotCall, setFilterDoNotCall] = useState('');

  // Preview, confirmation & partial failure states
  const [committedPayload, setCommittedPayload] = useState(null);
  const [previewData, setPreviewData] = useState(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [isCommitLoading, setIsCommitLoading] = useState(false);
  const [wizardError, setWizardError] = useState('');
  const [commitResult, setCommitResult] = useState(null);
  const [partialFailureSummary, setPartialFailureSummary] = useState(null);

  const loadIndividualLeads = useCallback(async () => {
    if (!isOpen) return;
    setIsLoadingLeads(true);
    setLeadsError('');
    try {
      const params = { page: leadPage, limit: 12 };
      if (indSearchApplied) params.search = indSearchApplied;
      if (indStatusFilter) params.status = indStatusFilter;
      if (indLanguageFilter) params.language = indLanguageFilter;

      const data = await listLeads(params);
      setLeadRows(data.items || []);
      setLeadPagination(data.pagination || { page: 1, limit: 12, total: 0, pages: 1 });
    } catch (err) {
      setLeadsError(extractApiErrorMessage(err, 'Failed to load student leads.'));
    } finally {
      setIsLoadingLeads(false);
    }
  }, [isOpen, leadPage, indSearchApplied, indStatusFilter, indLanguageFilter]);

  useEffect(() => {
    if (!isOpen) return;
    setStage('select');
    setMode('individual');
    setLeadPage(1);
    setIndSearchInput('');
    setIndSearchApplied('');
    setIndStatusFilter('');
    setIndLanguageFilter('');
    setSelectedIds(new Set());
    setFilterSearch('');
    setFilterCourse('');
    setFilterStatus('');
    setFilterLanguage('');
    setFilterSource('');
    setFilterConsentStatus('');
    setFilterDoNotCall('');
    setCommittedPayload(null);
    setPreviewData(null);
    setConfirmChecked(false);
    setWizardError('');
    setCommitResult(null);
    setPartialFailureSummary(null);
  }, [isOpen, campaignId]);

  useEffect(() => {
    if (isOpen && mode === 'individual' && stage === 'select') {
      loadIndividualLeads();
    }
  }, [isOpen, mode, stage, loadIndividualLeads]);

  if (!isOpen) return null;

  function invalidatePreviewOnChange() {
    setPreviewData(null);
    setCommittedPayload(null);
    setConfirmChecked(false);
    setPartialFailureSummary(null);
    setCommitResult(null);
    setWizardError('');
  }

  function handleModeChange(nextMode) {
    setMode(nextMode);
    invalidatePreviewOnChange();
  }

  function toggleLeadId(leadId) {
    setWizardError('');
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(leadId)) {
        next.delete(leadId);
      } else {
        if (next.size >= MAX_INDIVIDUAL_IDS) {
          setWizardError(`Maximum ${MAX_INDIVIDUAL_IDS} leads can be selected individually per request.`);
          return prev;
        }
        next.add(leadId);
      }
      return next;
    });
    setPreviewData(null);
    setCommittedPayload(null);
    setPartialFailureSummary(null);
  }

  function toggleSelectAllVisible() {
    setWizardError('');
    if (leadRows.length === 0) return;
    const allSelected = leadRows.every((r) => selectedIds.has(r._id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const row of leadRows) {
          next.delete(row._id);
        }
        return next;
      }
      for (const row of leadRows) {
        if (!next.has(row._id)) {
          if (next.size >= MAX_INDIVIDUAL_IDS) {
            setWizardError(
              `Maximum ${MAX_INDIVIDUAL_IDS} leads can be selected individually per request.`
            );
            break;
          }
          next.add(row._id);
        }
      }
      return next;
    });
    setPreviewData(null);
    setCommittedPayload(null);
    setPartialFailureSummary(null);
  }

  function buildSelectionPayload() {
    if (mode === 'individual') {
      return {
        mode: 'individual',
        leadIds: [...selectedIds],
        includeExcluded: false,
      };
    }

    const filters = {};
    if (filterSearch.trim()) filters.search = filterSearch.trim();
    if (filterCourse.trim()) filters.course = filterCourse.trim();
    if (filterStatus) filters.status = filterStatus;
    if (filterLanguage) filters.language = filterLanguage;
    if (filterSource) filters.source = filterSource;
    if (filterConsentStatus) filters.consentStatus = filterConsentStatus;
    if (filterDoNotCall) filters.doNotCall = filterDoNotCall;

    return {
      mode: 'filter',
      filters,
      includeExcluded: false,
    };
  }

  async function handleRunPreview(e) {
    e.preventDefault();
    setWizardError('');

    if (mode === 'individual' && selectedIds.size === 0) {
      setWizardError('Select at least one student lead to preview.');
      return;
    }
    if (mode === 'individual' && selectedIds.size > MAX_INDIVIDUAL_IDS) {
      setWizardError(`Maximum ${MAX_INDIVIDUAL_IDS} lead IDs allowed for individual selection.`);
      return;
    }

    const payload = buildSelectionPayload();
    setIsPreviewLoading(true);
    try {
      const preview = await previewCampaignLeadSelection(campaignId, payload);
      setPreviewData(preview);
      setCommittedPayload(payload);
      setConfirmChecked(false);
      setPartialFailureSummary(null);
      setCommitResult(null);
      setStage('preview');
    } catch (err) {
      setWizardError(extractApiErrorMessage(err, 'Failed to preview lead selection.'));
    } finally {
      setIsPreviewLoading(false);
    }
  }

  async function handleCommitSelection() {
    if (!committedPayload || isCommitLoading) return;
    setWizardError('');
    setIsCommitLoading(true);
    setPartialFailureSummary(null);

    try {
      const res = await addCampaignLeads(campaignId, committedPayload);
      setCommitResult(res);
      setPartialFailureSummary(null);
      setStage('result');
      if (typeof onLeadsAdded === 'function') {
        await onLeadsAdded(res);
      }
    } catch (err) {
      const data = err?.response?.data;
      if (data?.partialFailure && data?.summary) {
        setPartialFailureSummary({
          message:
            data.message ||
            'Partial failure occurred while adding leads. Completed batches were preserved.',
          summary: data.summary,
        });
        setStage('result');
        if (typeof onLeadsAdded === 'function') {
          await onLeadsAdded(data);
        }
      } else {
        setWizardError(extractApiErrorMessage(err, 'Failed to add selected leads to campaign.'));
      }
    } finally {
      setIsCommitLoading(false);
    }
  }

  function handleBackToSelection() {
    invalidatePreviewOnChange();
    setStage('select');
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="lead-selector-title"
    >
      <div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-xl border border-slate-200 bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-6 py-4">
          <div>
            <h2 id="lead-selector-title" className="text-lg font-semibold text-slate-900">
              Select Leads for Campaign
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {campaignName ? `Campaign: ${campaignName} • ` : ''}Stage:{' '}
              <span className="font-semibold capitalize text-slate-700">{stage}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isCommitLoading || isPreviewLoading}
            aria-label="Close lead selection wizard"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-6 py-5">
          {wizardError && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700"
            >
              {wizardError}
            </div>
          )}

          {/* STAGE 1: SELECT */}
          {stage === 'select' && (
            <form onSubmit={handleRunPreview} className="space-y-4">
              {/* Mode Switch */}
              <div className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-slate-50 p-1.5">
                <button
                  type="button"
                  onClick={() => handleModeChange('individual')}
                  className={`inline-flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
                    mode === 'individual'
                      ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <ListChecks className="h-4 w-4" />
                  Individual Selection (Max {MAX_INDIVIDUAL_IDS})
                </button>
                <button
                  type="button"
                  onClick={() => handleModeChange('filter')}
                  className={`inline-flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-xs font-semibold transition-colors ${
                    mode === 'filter'
                      ? 'bg-white text-indigo-700 shadow-xs ring-1 ring-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Filter className="h-4 w-4" />
                  Filter-Based Selection (Max {MAX_BULK_LEADS.toLocaleString('en-IN')})
                </button>
              </div>

              {mode === 'individual' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs">
                    <span>
                      Selected Leads:{' '}
                      <strong className="text-indigo-700">
                        {selectedIds.size} / {MAX_INDIVIDUAL_IDS}
                      </strong>
                    </span>
                    {selectedIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedIds(new Set())}
                        className="font-medium text-rose-600 hover:underline"
                      >
                        Clear Selection
                      </button>
                    )}
                  </div>

                  {/* Individual Lead Search & Filters */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
                    <div className="relative sm:col-span-2">
                      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                      <input
                        type="text"
                        value={indSearchInput}
                        onChange={(e) => setIndSearchInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            setLeadPage(1);
                            setIndSearchApplied(indSearchInput.trim());
                          }
                        }}
                        placeholder="Search name, mobile, or course..."
                        aria-label="Search leads for selection"
                        className="w-full rounded-lg border border-slate-300 py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                      />
                    </div>
                    <select
                      value={indStatusFilter}
                      onChange={(e) => {
                        setIndStatusFilter(e.target.value);
                        setLeadPage(1);
                      }}
                      aria-label="Filter selectable leads by status"
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                    >
                      <option value="">All Statuses</option>
                      {LEAD_STATUS_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <div className="flex gap-1.5">
                      <select
                        value={indLanguageFilter}
                        onChange={(e) => {
                          setIndLanguageFilter(e.target.value);
                          setLeadPage(1);
                        }}
                        aria-label="Filter selectable leads by language"
                        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                      >
                        <option value="">All Languages</option>
                        {LEAD_LANGUAGE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          setLeadPage(1);
                          setIndSearchApplied(indSearchInput.trim());
                        }}
                        className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
                      >
                        Find
                      </button>
                    </div>
                  </div>

                  {/* Table */}
                  <div className="overflow-hidden rounded-lg border border-slate-200">
                    {isLoadingLeads ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        Loading student leads...
                      </div>
                    ) : leadsError ? (
                      <div className="flex items-center justify-between bg-rose-50 px-4 py-3 text-xs text-rose-700">
                        <span>{leadsError}</span>
                        <button
                          type="button"
                          onClick={loadIndividualLeads}
                          className="font-semibold underline"
                        >
                          Retry
                        </button>
                      </div>
                    ) : leadRows.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No matching student leads found.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                          <thead className="bg-slate-50 font-semibold text-slate-600">
                            <tr>
                              <th className="w-10 px-3 py-2.5">
                                <input
                                  type="checkbox"
                                  checked={
                                    leadRows.length > 0 &&
                                    leadRows.every((row) => selectedIds.has(row._id))
                                  }
                                  onChange={toggleSelectAllVisible}
                                  aria-label="Select all visible leads"
                                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                />
                              </th>
                              <th className="px-3 py-2.5">Student</th>
                              <th className="px-3 py-2.5">Mobile</th>
                              <th className="px-3 py-2.5">Course</th>
                              <th className="px-3 py-2.5">Status &amp; Consent</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200 bg-white">
                            {leadRows.map((lead) => {
                              const statusMeta = getLeadStatusMeta(lead.status);
                              const consentMeta = getConsentStatusMeta(lead.consentStatus);
                              const checked = selectedIds.has(lead._id);
                              return (
                                <tr
                                  key={lead._id}
                                  className={checked ? 'bg-indigo-50/40' : 'hover:bg-slate-50'}
                                >
                                  <td className="px-3 py-2">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => toggleLeadId(lead._id)}
                                      aria-label={`Select ${lead.studentName}`}
                                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                                    />
                                  </td>
                                  <td className="px-3 py-2 font-medium text-slate-900">
                                    {lead.studentName}
                                  </td>
                                  <td className="px-3 py-2 font-mono text-slate-700">
                                    {lead.normalizedMobile}
                                  </td>
                                  <td className="px-3 py-2 text-slate-600">
                                    {lead.course || '—'} •{' '}
                                    {getLanguageLabel(lead.preferredLanguage)}
                                  </td>
                                  <td className="px-3 py-2">
                                    <div className="flex flex-wrap gap-1">
                                      <StatusBadge variant={statusMeta.variant}>
                                        {statusMeta.label}
                                      </StatusBadge>
                                      <StatusBadge variant={consentMeta.variant}>
                                        {consentMeta.label}
                                      </StatusBadge>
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
                      page={leadPagination.page}
                      pages={leadPagination.pages}
                      total={leadPagination.total}
                      onPageChange={(nextPage) => setLeadPage(nextPage)}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 px-3.5 py-2.5 text-xs text-indigo-900">
                    Filter-based selection matches up to{' '}
                    <strong>{MAX_BULK_LEADS.toLocaleString('en-IN')} leads</strong> and executes on
                    the backend in bounded 500-record batches. Opted-out, Do-Not-Call, invalid, and
                    converted leads are excluded automatically.
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    <div>
                      <label htmlFor="wizard-filter-search" className="block text-xs font-medium text-slate-700">Search</label>
                      <input
                        id="wizard-filter-search"
                        type="text"
                        value={filterSearch}
                        onChange={(e) => {
                          setFilterSearch(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        placeholder="Name, mobile, or course"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-course" className="block text-xs font-medium text-slate-700">Course</label>
                      <input
                        id="wizard-filter-course"
                        type="text"
                        value={filterCourse}
                        onChange={(e) => {
                          setFilterCourse(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        placeholder="e.g., Full Stack Web"
                        className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs text-slate-900"
                      />
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-status" className="block text-xs font-medium text-slate-700">
                        Lead Status
                      </label>
                      <select
                        id="wizard-filter-status"
                        value={filterStatus}
                        onChange={(e) => {
                          setFilterStatus(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      >
                        <option value="">All Statuses</option>
                        {LEAD_STATUS_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-language" className="block text-xs font-medium text-slate-700">
                        Preferred Language
                      </label>
                      <select
                        id="wizard-filter-language"
                        value={filterLanguage}
                        onChange={(e) => {
                          setFilterLanguage(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      >
                        <option value="">All Languages</option>
                        {LEAD_LANGUAGE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-source" className="block text-xs font-medium text-slate-700">
                        Lead Source
                      </label>
                      <select
                        id="wizard-filter-source"
                        value={filterSource}
                        onChange={(e) => {
                          setFilterSource(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      >
                        <option value="">All Sources</option>
                        {LEAD_SOURCE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-consent" className="block text-xs font-medium text-slate-700">
                        Consent Status
                      </label>
                      <select
                        id="wizard-filter-consent"
                        value={filterConsentStatus}
                        onChange={(e) => {
                          setFilterConsentStatus(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      >
                        <option value="">All Consent States</option>
                        {CONSENT_STATUS_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="wizard-filter-dnc" className="block text-xs font-medium text-slate-700">
                        Do-Not-Call
                      </label>
                      <select
                        id="wizard-filter-dnc"
                        value={filterDoNotCall}
                        onChange={(e) => {
                          setFilterDoNotCall(e.target.value);
                          invalidatePreviewOnChange();
                        }}
                        className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900"
                      >
                        <option value="">All</option>
                        <option value="false">Callable (DNC False)</option>
                        <option value="true">Do-Not-Call Only</option>
                      </select>
                    </div>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isPreviewLoading}
                  className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {isPreviewLoading ? 'Generating Preview...' : 'Preview Eligibility'}
                </button>
              </div>
            </form>
          )}

          {/* STAGE 2: NON-MUTATING PREVIEW */}
          {stage === 'preview' && previewData && (
            <div className="space-y-4">
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
                <p className="font-semibold">
                  <ShieldAlert className="mr-1.5 inline h-4 w-4 text-amber-700" />
                  Important Compliance Notice (Non-Mutating Preview)
                </p>
                <p className="mt-1">
                  Campaign eligibility does not mean permission to make a phone call. Actual calling
                  requires independently verified consent and all applicable calling restrictions.
                </p>
              </div>

              {/* Preview Stats Grid */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                  <p className="text-[11px] text-slate-500">Matched Leads</p>
                  <p className="mt-1 text-xl font-semibold text-slate-900">
                    {previewData.matchedCount ?? 0}
                  </p>
                </div>
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3">
                  <p className="text-[11px] text-emerald-800">Structurally Eligible</p>
                  <p className="mt-1 text-xl font-semibold text-emerald-900">
                    {previewData.eligibleCount ?? 0}
                  </p>
                </div>
                <div className="rounded-lg border border-rose-200 bg-rose-50/70 p-3">
                  <p className="text-[11px] text-rose-800">Excluded</p>
                  <p className="mt-1 text-xl font-semibold text-rose-900">
                    {previewData.excludedCount ?? 0}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 bg-white p-3">
                  <p className="text-[11px] text-slate-500">Already in Campaign</p>
                  <p className="mt-1 text-xl font-semibold text-slate-700">
                    {previewData.alreadyInCampaignCount ?? 0}
                  </p>
                </div>
                <div className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-3">
                  <p className="text-[11px] text-indigo-800">Newly Selectable</p>
                  <p className="mt-1 text-xl font-semibold text-indigo-900">
                    {previewData.newlySelectableCount ?? 0}
                  </p>
                </div>
                <div className="rounded-lg border border-indigo-200 bg-white p-3">
                  <p className="text-[11px] text-slate-500">Verified Calling Consent</p>
                  <p className="mt-1 text-xl font-semibold text-indigo-700">
                    {previewData.authorizedForFutureCallingCount ?? 0}
                  </p>
                </div>
              </div>

              {/* Exclusion & Consent Breakdown */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <p className="font-semibold text-slate-800">Exclusion Breakdown</p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 text-slate-600">
                    <span>
                      Do-Not-Call: <strong>{previewData.exclusionBreakdown?.doNotCall ?? 0}</strong>
                    </span>
                    <span>
                      Opted Out: <strong>{previewData.exclusionBreakdown?.optedOut ?? 0}</strong>
                    </span>
                    <span>
                      Invalid: <strong>{previewData.exclusionBreakdown?.invalid ?? 0}</strong>
                    </span>
                    <span>
                      Converted: <strong>{previewData.exclusionBreakdown?.converted ?? 0}</strong>
                    </span>
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                  <p className="font-semibold text-slate-800">Consent Status Breakdown</p>
                  <div className="mt-2 grid grid-cols-2 gap-1.5 text-slate-600">
                    <span>
                      Unknown: <strong>{previewData.consentBreakdown?.unknown ?? 0}</strong>
                    </span>
                    <span>
                      Granted (Evidence):{' '}
                      <strong>{previewData.consentBreakdown?.grantedWithEvidence ?? 0}</strong>
                    </span>
                    <span>
                      Granted (No Evidence):{' '}
                      <strong>{previewData.consentBreakdown?.grantedMissingEvidence ?? 0}</strong>
                    </span>
                    <span>
                      Opted Out: <strong>{previewData.consentBreakdown?.optedOut ?? 0}</strong>
                    </span>
                  </div>
                </div>
              </div>

              {previewData.limits && (
                <p className="text-xs text-slate-500">
                  Selection Limits: Batch size {previewData.limits.batchSize} rows • Maximum bulk
                  selection {previewData.limits.maxBulkLeads.toLocaleString('en-IN')} leads.
                </p>
              )}

              {/* Sample Preview Rows */}
              {Array.isArray(previewData.sampleRows) && previewData.sampleRows.length > 0 && (
                <div className="overflow-hidden rounded-lg border border-slate-200">
                  <div className="bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700">
                    Preview Sample (First {previewData.sampleRows.length} matched rows)
                  </div>
                  <div className="max-h-48 overflow-y-auto">
                    <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                      <thead className="bg-slate-50 font-semibold text-slate-600">
                        <tr>
                          <th className="px-3 py-2">Student</th>
                          <th className="px-3 py-2">Mobile</th>
                          <th className="px-3 py-2">Eligibility</th>
                          <th className="px-3 py-2">Consent</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 bg-white">
                        {previewData.sampleRows.map((row) => (
                          <tr key={row.leadId}>
                            <td className="px-3 py-1.5 font-medium text-slate-900">
                              {row.studentName}
                              {row.alreadyInCampaign && (
                                <span className="ml-1.5 text-[10px] text-slate-500">
                                  (Already Added)
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-1.5 font-mono text-slate-700">
                              {row.normalizedMobile || row.maskedMobile}
                            </td>
                            <td className="px-3 py-1.5">
                              {row.isEligible ? (
                                <StatusBadge variant="success">Eligible</StatusBadge>
                              ) : (
                                <StatusBadge variant="danger">
                                  {(row.exclusionReasons || [])
                                    .map((r) => getExclusionReasonLabel(r))
                                    .join(', ') || 'Excluded'}
                                </StatusBadge>
                              )}
                            </td>
                            <td className="px-3 py-1.5">
                              {getConsentStatusMeta(row.consentStatus).label}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Explicit Confirmation Checkbox */}
              <label className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={confirmChecked}
                  disabled={isCommitLoading}
                  onChange={(e) => setConfirmChecked(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span>
                  I have reviewed the eligibility and consent breakdown. Confirm adding{' '}
                  <strong>{previewData.newlySelectableCount ?? 0}</strong> newly selectable lead(s)
                  (excluded and already-present leads will be skipped without modifying Lead records).
                </span>
              </label>

              <div className="flex flex-wrap justify-between gap-3 border-t border-slate-200 pt-4">
                <button
                  type="button"
                  onClick={handleBackToSelection}
                  disabled={isCommitLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  <ArrowLeft className="h-4 w-4" />
                  Modify Selection
                </button>

                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={onClose}
                    disabled={isCommitLoading}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleCommitSelection}
                    disabled={!confirmChecked || isCommitLoading || (previewData.matchedCount ?? 0) === 0}
                    className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {isCommitLoading ? 'Adding Leads...' : 'Confirm & Add Leads'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* STAGE 3: RESULT OR PARTIAL FAILURE RECOVERY */}
          {stage === 'result' && (commitResult || partialFailureSummary) && (
            <div className="space-y-4">
              {partialFailureSummary ? (
                <div className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" />
                    <div>
                      <h3 className="font-semibold">Partial Failure While Adding Leads</h3>
                      <p className="mt-1 text-xs">{partialFailureSummary.message}</p>
                      <p className="mt-1 text-xs font-medium">
                        Completed batches were preserved. Retry now to safely process only the
                        remaining leads without creating duplicate campaign memberships.
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
                  <div className="flex items-start gap-2.5">
                    <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                    <div>
                      <h3 className="font-semibold">
                        {commitResult?.message || 'Campaign lead selection completed.'}
                      </h3>
                      <p className="mt-1 text-xs">
                        Lead records and consent statuses remain unchanged.
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {(() => {
                const s = partialFailureSummary?.summary || commitResult?.summary || {};
                return (
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-3">
                      <p className="text-[11px] text-emerald-800">Added</p>
                      <p className="mt-1 text-lg font-semibold text-emerald-900">
                        {s.addedCount ?? 0}
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <p className="text-[11px] text-slate-600">Already in Campaign</p>
                      <p className="mt-1 text-lg font-semibold text-slate-900">
                        {s.alreadyInCampaignCount ?? 0}
                      </p>
                    </div>
                    <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                      <p className="text-[11px] text-amber-800">Excluded Skipped</p>
                      <p className="mt-1 text-lg font-semibold text-amber-900">
                        {s.excludedSkippedCount ?? 0}
                      </p>
                    </div>
                    <div className="rounded-lg border border-rose-200 bg-rose-50/60 p-3">
                      <p className="text-[11px] text-rose-700">Failed</p>
                      <p className="mt-1 text-lg font-semibold text-rose-900">
                        {s.failedCount ?? 0}
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 bg-white p-3">
                      <p className="text-[11px] text-slate-500">Processed</p>
                      <p className="mt-1 text-lg font-semibold text-slate-900">
                        {s.processedCount ?? 0}
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 bg-white p-3">
                      <p className="text-[11px] text-slate-500">Batches Completed</p>
                      <p className="mt-1 text-lg font-semibold text-slate-900">
                        {s.batchesProcessed ?? 0}
                      </p>
                    </div>
                  </div>
                );
              })()}

              <div className="flex flex-wrap justify-between gap-3 border-t border-slate-200 pt-4">
                {partialFailureSummary ? (
                  <>
                    <button
                      type="button"
                      onClick={handleBackToSelection}
                      disabled={isCommitLoading}
                      className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      Change Selection (Requires New Preview)
                    </button>
                    <div className="flex gap-3">
                      <button
                        type="button"
                        onClick={onClose}
                        disabled={isCommitLoading}
                        className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Close
                      </button>
                      <button
                        type="button"
                        onClick={handleCommitSelection}
                        disabled={isCommitLoading}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <RefreshCw className={`h-4 w-4 ${isCommitLoading ? 'animate-spin' : ''}`} />
                        {isCommitLoading ? 'Retrying...' : 'Retry Same Selection'}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="ml-auto flex gap-3">
                    <button
                      type="button"
                      onClick={handleBackToSelection}
                      className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Select More Leads
                    </button>
                    <button
                      type="button"
                      onClick={onClose}
                      className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"
                    >
                      Done
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
