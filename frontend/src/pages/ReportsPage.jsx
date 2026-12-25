import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { listCampaigns } from '../services/campaignService';
import { listAgents } from '../services/agentService';
import {
  DEFAULT_REPORT_FILTERS,
  buildReportQueryParams,
  exportReportFile,
  extractReportExportError,
  getReportsOverview,
  validateReportFilters,
} from '../services/reportService';
import { extractApiErrorMessage } from '../services/api';
import SimulationModeBanner from '../components/reports/SimulationModeBanner';
import ReportsFilterBar from '../components/reports/ReportsFilterBar';
import ReportsKpiGrid from '../components/reports/ReportsKpiGrid';
import CallsTrendChart from '../components/reports/CallsTrendChart';
import CallOutcomeChart from '../components/reports/CallOutcomeChart';
import LanguageBreakdown from '../components/reports/LanguageBreakdown';
import InterestedStudentsCard from '../components/reports/InterestedStudentsCard';
import FollowUpAnalytics from '../components/reports/FollowUpAnalytics';
import CampaignComparisonTable from '../components/reports/CampaignComparisonTable';
import AgentComparisonTable from '../components/reports/AgentComparisonTable';
import ReportsExportPanel from '../components/reports/ReportsExportPanel';

export default function ReportsPage() {
  const { user } = useAuth();
  const permissions = new Set(user?.permissions || []);
  const isAdmin = user?.role === 'admin';
  const canReadReports = isAdmin && permissions.has('reports:read');
  const canExportReports = isAdmin && permissions.has('reports:export');
  const canReadCampaigns = permissions.has('campaigns:read');
  const canReadAgents = permissions.has('agents:read');

  const [draftFilters, setDraftFilters] = useState({ ...DEFAULT_REPORT_FILTERS });
  const [appliedFilters, setAppliedFilters] = useState({ ...DEFAULT_REPORT_FILTERS });
  const [filterValidationError, setFilterValidationError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  const [campaigns, setCampaigns] = useState([]);
  const [agents, setAgents] = useState([]);

  const [report, setReport] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const [downloadingKey, setDownloadingKey] = useState('');
  const [exportSuccess, setExportSuccess] = useState('');
  const [exportError, setExportError] = useState('');

  const requestSeqRef = useRef(0);
  const draftFiltersRef = useRef({ ...DEFAULT_REPORT_FILTERS });
  const appliedFiltersRef = useRef({ ...DEFAULT_REPORT_FILTERS });

  // Load real Campaign & Agent filter options once if permitted
  useEffect(() => {
    if (!canReadReports) return;
    let active = true;

    async function loadOptions() {
      const [campRes, agentRes] = await Promise.allSettled([
        canReadCampaigns ? listCampaigns({ limit: 100 }) : Promise.resolve({ items: [] }),
        canReadAgents ? listAgents({ limit: 100 }) : Promise.resolve({ items: [] }),
      ]);
      if (!active) return;

      if (campRes.status === 'fulfilled') {
        setCampaigns(campRes.value?.items || []);
      }
      if (agentRes.status === 'fulfilled') {
        setAgents(agentRes.value?.items || []);
      }
    }

    loadOptions();
    return () => {
      active = false;
    };
  }, [canReadReports, canReadCampaigns, canReadAgents]);

  // Fetch report overview cleanly with request sequence & AbortController guard
  useEffect(() => {
    if (!canReadReports) {
      setIsLoading(false);
      return undefined;
    }

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const controller = new AbortController();

    async function fetchReport() {
      setIsLoading(true);
      setErrorMessage('');
      try {
        const data = await getReportsOverview(appliedFilters, {
          signal: controller.signal,
        });
        if (requestSeqRef.current !== seq) return;
        setReport(data);
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') {
          return;
        }
        if (requestSeqRef.current !== seq) return;
        const status = err?.response?.status;
        if (status === 403) {
          setErrorMessage('You do not have permission to view reports.');
        } else if (status === 401) {
          setErrorMessage('Your session has expired. Please sign in again.');
        } else {
          setErrorMessage(
            extractApiErrorMessage(err, 'Failed to load reports analytics. Please try again.')
          );
        }
      } finally {
        if (requestSeqRef.current === seq) {
          setIsLoading(false);
        }
      }
    }

    fetchReport();
    return () => {
      controller.abort();
    };
  }, [canReadReports, appliedFilters, refreshTick]);

  const applyIfDifferent = useCallback((nextFilters) => {
    const prevParams = JSON.stringify(buildReportQueryParams(appliedFiltersRef.current));
    const nextParams = JSON.stringify(buildReportQueryParams(nextFilters));
    if (prevParams !== nextParams) {
      const cloned = { ...nextFilters };
      appliedFiltersRef.current = cloned;
      setAppliedFilters(cloned);
    }
  }, []);

  const handleFilterChange = (field, value) => {
    setExportSuccess('');
    setExportError('');
    setFilterValidationError('');

    const next = { ...draftFiltersRef.current, [field]: value };

    if (field === 'range' && value !== 'custom') {
      next.dateFrom = '';
      next.dateTo = '';
      draftFiltersRef.current = next;
      setDraftFilters(next);
      applyIfDifferent(next);
      return;
    }

    draftFiltersRef.current = next;
    setDraftFilters(next);

    if (field === 'range' || field === 'dateFrom' || field === 'dateTo') {
      return;
    }

    if (next.range !== 'custom') {
      applyIfDifferent(next);
    } else {
      const validationErr = validateReportFilters(next);
      if (!validationErr) {
        applyIfDifferent(next);
      }
    }
  };

  const handleApplyCustomDates = () => {
    const currentDraft = draftFiltersRef.current;
    const err = validateReportFilters(currentDraft);
    if (err) {
      setFilterValidationError(err);
      return;
    }
    setFilterValidationError('');
    applyIfDifferent(currentDraft);
  };

  const handleReset = () => {
    setFilterValidationError('');
    setExportSuccess('');
    setExportError('');
    const nextDefault = { ...DEFAULT_REPORT_FILTERS };
    draftFiltersRef.current = nextDefault;
    setDraftFilters(nextDefault);

    const prevParams = JSON.stringify(buildReportQueryParams(appliedFiltersRef.current));
    const defParams = JSON.stringify(buildReportQueryParams(nextDefault));
    if (prevParams === defParams) {
      setRefreshTick((n) => n + 1);
    } else {
      appliedFiltersRef.current = nextDefault;
      setAppliedFilters(nextDefault);
    }
  };

  const handleRefresh = () => {
    if (draftFilters.range === 'custom') {
      const err = validateReportFilters(draftFilters);
      if (err) {
        setFilterValidationError(err);
        return;
      }
    }
    setRefreshTick((n) => n + 1);
  };

  const handleExport = async (type, format) => {
    if (!canExportReports || downloadingKey) return;
    const key = `${type}:${format}`;
    setDownloadingKey(key);
    setExportSuccess('');
    setExportError('');

    try {
      const result = await exportReportFile({
        format,
        type,
        filters: appliedFilters,
      });
      const countText =
        result.rowCount !== null && result.rowCount !== undefined
          ? ` (${result.rowCount.toLocaleString('en-IN')} rows)`
          : '';
      setExportSuccess(
        `Downloaded ${result.filename}${countText}. Export contains simulation-only data with masked mobile numbers.`
      );
    } catch (err) {
      const message = await extractReportExportError(err);
      setExportError(message);
    } finally {
      setDownloadingKey('');
    }
  };

  if (!canReadReports) {
    return (
      <div
        role="alert"
        className="rounded-xl border border-rose-200 bg-rose-50 p-6 text-sm text-rose-800"
      >
        Access Denied: Admin access with `reports:read` permission is required to view Reports &amp;
        Analytics.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
            <BarChart3 className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Reports &amp; Analytics
            </h1>
            <p className="mt-0.5 text-sm text-slate-600">
              Campaign performance, call outcomes, student interest, follow-ups, and compliant
              exports.
            </p>
          </div>
        </div>
      </div>

      <SimulationModeBanner isSimulatedOnly={report?.isSimulatedOnly ?? true} />

      <ReportsFilterBar
        draftFilters={draftFilters}
        validationError={filterValidationError}
        campaigns={campaigns}
        agents={agents}
        generatedAt={report?.generatedAt || null}
        appliedFilters={report?.filters || appliedFilters}
        isLoading={isLoading}
        onFilterChange={handleFilterChange}
        onApplyCustomDates={handleApplyCustomDates}
        onReset={handleReset}
        onRefresh={handleRefresh}
      />

      {errorMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={handleRefresh}
            className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-800"
          >
            Retry
          </button>
        </div>
      )}

      <ReportsKpiGrid
        summary={report?.summary}
        isSimulatedOnly={report?.isSimulatedOnly ?? true}
        isLoading={isLoading}
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <CallsTrendChart callsByDay={report?.callsByDay || []} isLoading={isLoading} />
        <CallOutcomeChart
          outcomeBreakdown={report?.outcomeBreakdown}
          totalCalls={report?.summary?.totalCalls ?? 0}
          isLoading={isLoading}
        />
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <LanguageBreakdown
          languageBreakdown={report?.languageBreakdown || []}
          isLoading={isLoading}
        />
        <InterestedStudentsCard
          summary={report?.summary}
          handoverOptOutStats={report?.handoverOptOutStats}
          isLoading={isLoading}
        />
      </div>

      <FollowUpAnalytics
        summary={report?.summary}
        followUpBreakdown={report?.followUpBreakdown || []}
        isLoading={isLoading}
      />

      <CampaignComparisonTable
        campaignComparison={report?.campaignComparison || []}
        isLoading={isLoading}
      />

      <AgentComparisonTable
        agentComparison={report?.agentComparison || []}
        isLoading={isLoading}
      />

      <ReportsExportPanel
        canExport={canExportReports}
        isSimulatedOnly={report?.isSimulatedOnly ?? true}
        downloadingKey={downloadingKey}
        successMessage={exportSuccess}
        errorMessage={exportError}
        onExport={handleExport}
      />
    </div>
  );
}
