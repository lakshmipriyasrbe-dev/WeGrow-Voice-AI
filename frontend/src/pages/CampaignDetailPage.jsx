import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  Calendar,
  CheckCircle2,
  Clock,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  activateCampaign,
  cancelCampaign,
  completeCampaign,
  getCampaign,
  listCampaignLeads,
  pauseCampaign,
  removeCampaignLead,
  resumeCampaign,
  updateCampaign,
} from '../services/campaignService';
import { extractApiErrorMessage } from '../services/api';
import {
  CONSENT_STATUS_OPTIONS,
  LEAD_STATUS_OPTIONS,
  formatCalendarDateKey,
  formatCallingDays,
  formatDateTime,
  getCampaignLanguageLabel,
  getCampaignStatusMeta,
  getConsentStatusMeta,
  getExclusionReasonLabel,
  getLanguageLabel,
  getLeadStatusMeta,
  isFutureCalendarDateKey,
} from '../utils/formatters';
import StatusBadge from '../components/StatusBadge';
import Pagination from '../components/Pagination';
import ConfirmDialog from '../components/ConfirmDialog';
import CampaignAnalyticsCards from '../components/campaigns/CampaignAnalyticsCards';
import CampaignFormModal from '../components/campaigns/CampaignFormModal';
import CampaignLeadSelectorModal from '../components/campaigns/CampaignLeadSelectorModal';

export default function CampaignDetailPage() {
  const { id } = useParams();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const permissions = new Set(user?.permissions || []);

  const canUpdate = isAdmin && permissions.has('campaigns:update');
  const canReadLeads = permissions.has('leads:read');

  const [campaign, setCampaign] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [isLoadingCampaign, setIsLoadingCampaign] = useState(true);
  const [campaignError, setCampaignError] = useState('');
  const [isForbidden, setIsForbidden] = useState(false);

  const [leads, setLeads] = useState([]);
  const [leadsPagination, setLeadsPagination] = useState({ page: 1, limit: 20, total: 0, pages: 1 });
  const [leadsPage, setLeadsPage] = useState(1);
  const [leadSearchInput, setLeadSearchInput] = useState('');
  const [leadSearchApplied, setLeadSearchApplied] = useState('');
  const [eligibilityFilter, setEligibilityFilter] = useState('all');
  const [leadStatusFilter, setLeadStatusFilter] = useState('');
  const [consentFilter, setConsentFilter] = useState('');
  const [isLoadingLeads, setIsLoadingLeads] = useState(false);
  const [leadsError, setLeadsError] = useState('');

  const [actionNotice, setActionNotice] = useState('');
  const [actionError, setActionError] = useState('');

  // Edit Campaign Modal
  const [editOpen, setEditOpen] = useState(false);
  const [editError, setEditError] = useState('');
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false);

  // Lead Selector Wizard
  const [selectorOpen, setSelectorOpen] = useState(false);

  // Lifecycle Confirm Dialog (activate / pause / resume / complete)
  const [lifecycleDialog, setLifecycleDialog] = useState(null);
  const [isTransitioning, setIsTransitioning] = useState(false);

  // Cancel Dialog (with optional reason)
  const [cancelModalOpen, setCancelModalOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');

  // Remove Lead Membership Confirm
  const [removeTarget, setRemoveTarget] = useState(null);
  const [isRemovingLead, setIsRemovingLead] = useState(false);

  const loadCampaignDetail = useCallback(async () => {
    setIsLoadingCampaign(true);
    setCampaignError('');
    setIsForbidden(false);
    try {
      const data = await getCampaign(id);
      setCampaign(data.campaign || null);
      setAnalytics(data.analytics || null);
    } catch (err) {
      if (err?.response?.status === 403) {
        setIsForbidden(true);
      }
      setCampaignError(extractApiErrorMessage(err, 'Failed to load campaign details.'));
    } finally {
      setIsLoadingCampaign(false);
    }
  }, [id]);

  const loadCampaignLeadRows = useCallback(async () => {
    if (!canReadLeads) return;
    setIsLoadingLeads(true);
    setLeadsError('');
    try {
      const params = {
        page: leadsPage,
        limit: 20,
        eligibility: eligibilityFilter,
      };
      if (leadSearchApplied) params.search = leadSearchApplied;
      if (leadStatusFilter) params.leadStatus = leadStatusFilter;
      if (consentFilter) params.consentStatus = consentFilter;

      const data = await listCampaignLeads(id, params);
      setLeads(data.items || []);
      setLeadsPagination(data.pagination || { page: 1, limit: 20, total: 0, pages: 1 });
    } catch (err) {
      setLeadsError(extractApiErrorMessage(err, 'Failed to load campaign leads.'));
    } finally {
      setIsLoadingLeads(false);
    }
  }, [
    id,
    canReadLeads,
    leadsPage,
    eligibilityFilter,
    leadSearchApplied,
    leadStatusFilter,
    consentFilter,
  ]);

  useEffect(() => {
    loadCampaignDetail();
  }, [loadCampaignDetail]);

  useEffect(() => {
    if (!isLoadingCampaign && campaign && !isForbidden && canReadLeads) {
      loadCampaignLeadRows();
    }
  }, [isLoadingCampaign, campaign, isForbidden, canReadLeads, loadCampaignLeadRows]);

  async function refreshAll() {
    await loadCampaignDetail();
    if (canReadLeads) {
      await loadCampaignLeadRows();
    }
  }

  async function handleEditSubmit(payload) {
    setIsSubmittingEdit(true);
    setEditError('');
    setActionNotice('');
    try {
      const res = await updateCampaign(id, payload);
      setCampaign(res.campaign);
      setAnalytics(res.analytics);
      setActionNotice(res.message || 'Campaign updated successfully.');
      setEditOpen(false);
    } catch (err) {
      setEditError(extractApiErrorMessage(err, 'Failed to update campaign.'));
    } finally {
      setIsSubmittingEdit(false);
    }
  }

  function requestActivate() {
    setActionError('');
    setActionNotice('');
    const eligibleCount = analytics?.eligibleLeads ?? 0;
    const isEmpty = eligibleCount === 0;

    setLifecycleDialog({
      action: 'activate',
      confirmEmpty: isEmpty,
      title: isEmpty ? 'Activate Campaign with 0 Eligible Leads?' : 'Activate Campaign',
      message: isEmpty
        ? 'No structurally eligible leads are currently selected for this campaign. Activating will not override Do-Not-Call or consent restrictions. Confirm explicitly to activate this empty campaign.'
        : `Activate "${campaign.name}" with ${eligibleCount} structurally eligible lead(s)?`,
      confirmLabel: isEmpty ? 'Confirm Empty Activation' : 'Activate',
      confirmVariant: isEmpty ? 'danger' : 'primary',
    });
  }

  function requestSimpleTransition(action, title, message, confirmLabel, confirmVariant = 'primary') {
    setActionError('');
    setActionNotice('');
    setLifecycleDialog({
      action,
      confirmEmpty: false,
      title,
      message,
      confirmLabel,
      confirmVariant,
    });
  }

  async function handleConfirmLifecycle() {
    if (!lifecycleDialog) return;
    setIsTransitioning(true);
    setActionError('');
    try {
      let res;
      if (lifecycleDialog.action === 'activate') {
        res = await activateCampaign(id, lifecycleDialog.confirmEmpty);
      } else if (lifecycleDialog.action === 'pause') {
        res = await pauseCampaign(id);
      } else if (lifecycleDialog.action === 'resume') {
        res = await resumeCampaign(id);
      } else if (lifecycleDialog.action === 'complete') {
        res = await completeCampaign(id);
      }
      if (res) {
        setCampaign(res.campaign);
        setAnalytics(res.analytics);
        setActionNotice(res.message || 'Campaign status updated.');
      }
      setLifecycleDialog(null);
    } catch (err) {
      setActionError(extractApiErrorMessage(err, 'Failed to change campaign status.'));
      setLifecycleDialog(null);
      await loadCampaignDetail();
    } finally {
      setIsTransitioning(false);
    }
  }

  async function handleCancelSubmit(e) {
    e.preventDefault();
    setIsTransitioning(true);
    setActionError('');
    try {
      const res = await cancelCampaign(id, cancelReason.trim());
      setCampaign(res.campaign);
      setAnalytics(res.analytics);
      setActionNotice(res.message || 'Campaign cancelled successfully.');
      setCancelModalOpen(false);
      setCancelReason('');
    } catch (err) {
      setActionError(extractApiErrorMessage(err, 'Failed to cancel campaign.'));
      setCancelModalOpen(false);
      await loadCampaignDetail();
    } finally {
      setIsTransitioning(false);
    }
  }

  async function handleConfirmRemoveLead() {
    if (!removeTarget) return;
    setIsRemovingLead(true);
    setActionError('');
    try {
      const res = await removeCampaignLead(id, removeTarget.leadId);
      setAnalytics(res.analytics);
      setActionNotice(
        `Removed "${removeTarget.studentName}" from campaign membership. Original Lead record was not modified.`
      );
      setRemoveTarget(null);
      await loadCampaignLeadRows();
    } catch (err) {
      setActionError(extractApiErrorMessage(err, 'Failed to remove lead from campaign.'));
      setRemoveTarget(null);
    } finally {
      setIsRemovingLead(false);
    }
  }

  function handleLeadSearchSubmit(e) {
    e.preventDefault();
    setLeadsPage(1);
    setLeadSearchApplied(leadSearchInput.trim());
  }

  if (isLoadingCampaign) {
    return (
      <div className="space-y-4">
        <div className="h-10 w-64 animate-pulse rounded bg-slate-200" />
        <div className="h-32 w-full animate-pulse rounded-xl bg-slate-200" />
        <div className="h-64 w-full animate-pulse rounded-xl bg-slate-200" />
      </div>
    );
  }

  if (isForbidden) {
    return (
      <div className="space-y-4">
        <Link
          to="/campaigns"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Campaigns
        </Link>
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800">
          <h1 className="text-lg font-semibold">Access Restricted</h1>
          <p className="mt-1">
            {campaignError || 'You are not assigned to this campaign or lack required permissions.'}
          </p>
        </div>
      </div>
    );
  }

  if (campaignError && !campaign) {
    return (
      <div className="space-y-4">
        <Link
          to="/campaigns"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-700"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Campaigns
        </Link>
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800 sm:flex-row sm:items-center"
        >
          <span>{campaignError}</span>
          <button
            type="button"
            onClick={loadCampaignDetail}
            className="rounded-lg bg-rose-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!campaign) return null;

  const statusMeta = getCampaignStatusMeta(campaign.status);
  const isTerminal = campaign.status === 'completed' || campaign.status === 'cancelled';
  const isFutureDraft =
    campaign.status === 'draft' &&
    isFutureCalendarDateKey(
      campaign.startDateKey || campaign.startDate,
      campaign.callingWindow?.timezone
    );

  return (
    <div className="space-y-6">
      {/* Top Bar */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div>
          <Link
            to="/campaigns"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Campaigns
          </Link>

          <div className="mt-2 flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              {campaign.name}
            </h1>
            <StatusBadge variant={statusMeta.variant}>{statusMeta.label}</StatusBadge>
            <StatusBadge variant="info">{getCampaignLanguageLabel(campaign.language)}</StatusBadge>
            {isFutureDraft && (
              <StatusBadge variant="warning">
                Scheduled in Draft (Starts {formatCalendarDateKey(campaign.startDateKey)})
              </StatusBadge>
            )}
          </div>

          <p className="mt-1 text-sm text-slate-600">{campaign.objective}</p>
          {campaign.description && (
            <p className="mt-1 text-xs text-slate-500">{campaign.description}</p>
          )}
        </div>

        {/* Admin Lifecycle & Edit Controls */}
        {canUpdate && (
          <div className="flex flex-wrap items-center gap-2">
            {!isTerminal && (
              <button
                type="button"
                onClick={() => {
                  setEditError('');
                  setEditOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Pencil className="h-3.5 w-3.5" />
                Edit Campaign
              </button>
            )}

            {campaign.status === 'draft' && (
              <button
                type="button"
                onClick={requestActivate}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                <Play className="h-3.5 w-3.5" />
                Activate
              </button>
            )}

            {campaign.status === 'active' && (
              <button
                type="button"
                onClick={() =>
                  requestSimpleTransition(
                    'pause',
                    'Pause Campaign',
                    `Pause "${campaign.name}"? You can resume it later before its end date.`,
                    'Pause Campaign'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-700"
              >
                <Pause className="h-3.5 w-3.5" />
                Pause
              </button>
            )}

            {campaign.status === 'paused' && (
              <button
                type="button"
                onClick={() =>
                  requestSimpleTransition(
                    'resume',
                    'Resume Campaign',
                    `Resume "${campaign.name}" back to Active status?`,
                    'Resume Campaign'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                <Play className="h-3.5 w-3.5" />
                Resume
              </button>
            )}

            {(campaign.status === 'active' || campaign.status === 'paused') && (
              <button
                type="button"
                onClick={() =>
                  requestSimpleTransition(
                    'complete',
                    'Complete Campaign',
                    `Mark "${campaign.name}" as Completed? Completed campaigns become read-only.`,
                    'Mark Completed'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Complete
              </button>
            )}

            {!isTerminal && (
              <button
                type="button"
                onClick={() => {
                  setActionError('');
                  setCancelReason('');
                  setCancelModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700 hover:bg-rose-100"
              >
                <XCircle className="h-3.5 w-3.5" />
                Cancel
              </button>
            )}
          </div>
        )}
      </div>

      {actionNotice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800"
        >
          {actionNotice}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {actionError}
        </div>
      )}

      {campaign.status === 'cancelled' && campaign.cancellationReason && (
        <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-4 py-3 text-xs text-rose-800">
          <strong>Cancellation Reason:</strong> {campaign.cancellationReason}
        </div>
      )}

      {/* Analytics Cards */}
      <CampaignAnalyticsCards
        analytics={analytics}
        isAdmin={isAdmin}
        isLoading={isLoadingCampaign}
      />

      {/* Schedule & Assigned Staff */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center gap-2">
            <Calendar className="h-4 w-4 text-indigo-600" />
            <h2 className="text-base font-semibold text-slate-900">
              Schedule &amp; Calling Window
            </h2>
          </div>

          <dl className="mt-4 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-slate-500">Campaign Dates</dt>
              <dd className="mt-1 font-semibold text-slate-900">
                {formatCalendarDateKey(campaign.startDateKey || campaign.startDate)} –{' '}
                {formatCalendarDateKey(campaign.endDateKey || campaign.endDate)}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-slate-500">Timezone</dt>
              <dd className="mt-1 font-mono font-semibold text-slate-900">
                {campaign.callingWindow?.timezone || 'Asia/Kolkata'}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-slate-500">Calling Hours</dt>
              <dd className="mt-1 font-semibold text-slate-900">
                <Clock className="mr-1 inline h-3.5 w-3.5 text-slate-400" />
                {campaign.callingWindow?.startTime || '09:30'} –{' '}
                {campaign.callingWindow?.endTime || '19:30'}
              </dd>
            </div>
            <div className="rounded-lg bg-slate-50 p-3">
              <dt className="text-slate-500">Allowed Calling Days</dt>
              <dd className="mt-1 font-semibold text-slate-900">
                {formatCallingDays(campaign.callingWindow?.allowedDays)}
              </dd>
            </div>
          </dl>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-indigo-600" />
              <h2 className="text-base font-semibold text-slate-900">
                Assigned Staff ({(campaign.assignedStaff || []).length})
              </h2>
            </div>
          </div>

          {(campaign.assignedStaff || []).length === 0 ? (
            <p className="mt-4 text-xs text-slate-500">
              No Staff members are currently assigned to this campaign.
            </p>
          ) : (
            <ul className="mt-4 divide-y divide-slate-100">
              {campaign.assignedStaff.map((staff) => (
                <li
                  key={staff._id || staff}
                  className="flex items-center justify-between py-2.5 text-xs first:pt-0 last:pb-0"
                >
                  <div>
                    <p className="font-semibold text-slate-900">{staff.name || 'Staff Member'}</p>
                    <p className="text-slate-500">{staff.email || ''}</p>
                  </div>
                  <StatusBadge variant={staff.isActive !== false ? 'success' : 'neutral'}>
                    {staff.isActive !== false ? 'Active' : 'Inactive'}
                  </StatusBadge>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Campaign Leads Section */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Campaign Leads</h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Live eligibility and consent state evaluated against Lead Management records.
            </p>
          </div>

          {canUpdate && !isTerminal && (
            <button
              type="button"
              onClick={() => setSelectorOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-700"
            >
              <Plus className="h-3.5 w-3.5" />
              Select / Add Leads
            </button>
          )}
        </div>

        {!canReadLeads ? (
          <div className="p-6 text-center text-xs text-slate-600">
            Viewing student leads in a campaign requires both{' '}
            <span className="font-mono font-semibold">campaigns:read</span> and{' '}
            <span className="font-mono font-semibold">leads:read</span> permissions.
          </div>
        ) : (
          <>
            {/* Lead Filters */}
            <form
              onSubmit={handleLeadSearchSubmit}
              className="grid grid-cols-1 gap-3 border-b border-slate-200 bg-slate-50/70 p-4 sm:grid-cols-2 lg:grid-cols-5"
            >
              <div className="relative lg:col-span-2">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  type="text"
                  value={leadSearchInput}
                  onChange={(e) => setLeadSearchInput(e.target.value)}
                  placeholder="Search student name, course, or qualification..."
                  aria-label="Search campaign leads"
                  className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 focus:border-indigo-500 focus:outline-none"
                />
              </div>

              <select
                value={eligibilityFilter}
                onChange={(e) => {
                  setEligibilityFilter(e.target.value);
                  setLeadsPage(1);
                }}
                aria-label="Filter campaign leads by eligibility"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              >
                <option value="all">All Eligibility States</option>
                <option value="eligible">Structurally Eligible</option>
                <option value="excluded">Excluded</option>
              </select>

              <select
                value={leadStatusFilter}
                onChange={(e) => {
                  setLeadStatusFilter(e.target.value);
                  setLeadsPage(1);
                }}
                aria-label="Filter campaign leads by lead status"
                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              >
                <option value="">All Lead Statuses</option>
                {LEAD_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>

              <div className="flex gap-1.5">
                <select
                  value={consentFilter}
                  onChange={(e) => {
                    setConsentFilter(e.target.value);
                    setLeadsPage(1);
                  }}
                  aria-label="Filter campaign leads by consent"
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                >
                  <option value="">All Consent</option>
                  {CONSENT_STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button
                  type="submit"
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  Search
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLeadSearchInput('');
                    setLeadSearchApplied('');
                    setEligibilityFilter('all');
                    setLeadStatusFilter('');
                    setConsentFilter('');
                    setLeadsPage(1);
                  }}
                  aria-label="Reset campaign lead filters"
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
              </div>
            </form>

            {leadsError ? (
              <div className="flex items-center justify-between bg-rose-50 px-5 py-4 text-xs text-rose-800">
                <span>{leadsError}</span>
                <button
                  type="button"
                  onClick={loadCampaignLeadRows}
                  className="rounded bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-700"
                >
                  Retry
                </button>
              </div>
            ) : isLoadingLeads ? (
              <div className="space-y-2 p-5">
                <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
                <div className="h-8 w-full animate-pulse rounded bg-slate-100" />
              </div>
            ) : leads.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No leads are currently selected in this campaign matching your filters.
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 font-semibold uppercase tracking-wide text-slate-500">
                      <tr>
                        <th className="px-4 py-3">Student</th>
                        <th className="px-4 py-3">Mobile</th>
                        <th className="px-4 py-3">Course / Qual.</th>
                        <th className="px-4 py-3">Language</th>
                        <th className="px-4 py-3">Lead Status</th>
                        <th className="px-4 py-3">Consent</th>
                        <th className="px-4 py-3">Eligibility</th>
                        <th className="px-4 py-3">Added</th>
                        {canUpdate && !isTerminal && (
                          <th className="px-4 py-3 text-right">Actions</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 bg-white">
                      {leads.map((row) => {
                        const leadMeta = getLeadStatusMeta(row.status);
                        const consentMeta = getConsentStatusMeta(row.consentStatus);
                        return (
                          <tr key={row._id || row.leadId} className="hover:bg-slate-50/70">
                            <td className="px-4 py-3 font-medium text-slate-900">
                              {row.studentName}
                              {row.doNotCall && (
                                <span className="ml-1.5 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700">
                                  DNC
                                </span>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 font-mono text-slate-700">
                              {isAdmin ? row.normalizedMobile || row.maskedMobile : row.maskedMobile}
                            </td>
                            <td className="px-4 py-3 text-slate-600">
                              <div>{row.course || '—'}</div>
                              <div className="text-[11px] text-slate-400">
                                {row.qualification || '—'}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-slate-600">
                              {getLanguageLabel(row.preferredLanguage)}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3">
                              <StatusBadge variant={leadMeta.variant}>{leadMeta.label}</StatusBadge>
                            </td>
                            <td className="whitespace-nowrap px-4 py-3">
                              <div className="flex flex-col gap-1">
                                <StatusBadge variant={consentMeta.variant}>
                                  {consentMeta.label}
                                </StatusBadge>
                                {isAdmin && row.hasVerifiedCallingConsent && (
                                  <span className="text-[10px] font-medium text-emerald-700">
                                    Evidence Verified
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3">
                              {row.isEligible ? (
                                <StatusBadge variant="success">Eligible</StatusBadge>
                              ) : (
                                <div className="space-y-1">
                                  <StatusBadge variant="danger">Excluded</StatusBadge>
                                  <div className="text-[11px] text-rose-700">
                                    {(row.exclusionReasons || [])
                                      .map((r) => getExclusionReasonLabel(r))
                                      .join(', ')}
                                  </div>
                                </div>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-slate-500">
                              <div>{formatDateTime(row.addedAt)}</div>
                              <div className="text-[10px] capitalize text-slate-400">
                                {row.selectionMode}
                              </div>
                            </td>
                            {canUpdate && !isTerminal && (
                              <td className="whitespace-nowrap px-4 py-3 text-right">
                                <button
                                  type="button"
                                  onClick={() => setRemoveTarget(row)}
                                  aria-label={`Remove ${row.studentName} from campaign`}
                                  className="inline-flex items-center gap-1 rounded border border-rose-200 bg-white px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Remove
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <Pagination
                  page={leadsPagination.page}
                  pages={leadsPagination.pages}
                  total={leadsPagination.total}
                  onPageChange={(nextPage) => setLeadsPage(nextPage)}
                />
              </>
            )}
          </>
        )}
      </section>

      {/* Modals */}
      {canUpdate && (
        <>
          <CampaignFormModal
            isOpen={editOpen}
            mode="edit"
            initialCampaign={campaign}
            isSubmitting={isSubmittingEdit}
            apiError={editError}
            onSubmit={handleEditSubmit}
            onClose={() => setEditOpen(false)}
          />

          <CampaignLeadSelectorModal
            isOpen={selectorOpen}
            campaignId={id}
            campaignName={campaign.name}
            onLeadsAdded={refreshAll}
            onClose={() => setSelectorOpen(false)}
          />

          <ConfirmDialog
            isOpen={Boolean(lifecycleDialog)}
            title={lifecycleDialog?.title || ''}
            message={lifecycleDialog?.message || ''}
            confirmLabel={lifecycleDialog?.confirmLabel || 'Confirm'}
            confirmVariant={lifecycleDialog?.confirmVariant || 'primary'}
            isSubmitting={isTransitioning}
            onConfirm={handleConfirmLifecycle}
            onCancel={() => setLifecycleDialog(null)}
          />

          <ConfirmDialog
            isOpen={Boolean(removeTarget)}
            title="Remove Lead from Campaign"
            message={`Remove "${removeTarget?.studentName || ''}" from this campaign? The original student Lead record will NOT be deleted or modified.`}
            confirmLabel="Remove Membership"
            confirmVariant="danger"
            isSubmitting={isRemovingLead}
            onConfirm={handleConfirmRemoveLead}
            onCancel={() => setRemoveTarget(null)}
          />

          {cancelModalOpen && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
              role="dialog"
              aria-modal="true"
              aria-labelledby="cancel-campaign-title"
            >
              <form
                onSubmit={handleCancelSubmit}
                className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl"
              >
                <h3 id="cancel-campaign-title" className="text-base font-semibold text-slate-900">
                  Cancel Campaign
                </h3>
                <p className="mt-1 text-xs text-slate-600">
                  Cancelling &ldquo;{campaign.name}&rdquo; is permanent. Cancelled campaigns become
                  read-only and cannot be resumed.
                </p>

                <div className="mt-4">
                  <label
                    htmlFor="cancel-reason"
                    className="block text-xs font-medium text-slate-700"
                  >
                    Cancellation Reason (Optional)
                  </label>
                  <input
                    id="cancel-reason"
                    type="text"
                    maxLength={300}
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder="e.g., Batch postponed"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900"
                  />
                </div>

                <div className="mt-6 flex justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setCancelModalOpen(false)}
                    disabled={isTransitioning}
                    className="rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Keep Campaign
                  </button>
                  <button
                    type="submit"
                    disabled={isTransitioning}
                    className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
                  >
                    {isTransitioning ? 'Cancelling...' : 'Confirm Cancel'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  );
}
