import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  GraduationCap,
  Phone,
  PhoneCall,
  RefreshCw,
  Users,
} from 'lucide-react';
import { getDashboardOverview } from '../services/dashboardService';
import { extractApiErrorMessage } from '../services/api';
import { formatDateTime } from '../utils/formatters';
import QuickActionsBar from '../components/dashboard/QuickActionsBar';
import KpiCard from '../components/dashboard/KpiCard';
import CallAnalyticsPanel from '../components/dashboard/CallAnalyticsPanel';
import LeadAnalyticsPanel from '../components/dashboard/LeadAnalyticsPanel';
import CampaignOverviewTable from '../components/dashboard/CampaignOverviewTable';
import AiAgentOverviewPanel from '../components/dashboard/AiAgentOverviewPanel';
import RecentActivitiesFeed from '../components/dashboard/RecentActivitiesFeed';
import TeamAndSecuritySummary from '../components/dashboard/TeamAndSecuritySummary';

const RANGE_OPTIONS = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: 'all', label: 'All Time' },
];

export default function DashboardPage() {
  const [range, setRange] = useState('7d');
  const [overview, setOverview] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState('');

  const fetchOverview = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage('');
    try {
      const data = await getDashboardOverview(range);
      setOverview(data);
    } catch (err) {
      setErrorMessage(extractApiErrorMessage(err, 'Failed to load dashboard overview.'));
    } finally {
      setIsLoading(false);
    }
  }, [range]);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  const currentRangeLabel =
    RANGE_OPTIONS.find((opt) => opt.value === range)?.label || 'Last 7 Days';

  const kpiCards = [
    { key: 'totalLeads', title: 'Total Student Leads', icon: Users },
    { key: 'totalCalls', title: 'Total Calls', icon: Phone },
    { key: 'connectedCalls', title: 'Connected Calls', icon: PhoneCall },
    { key: 'interestedStudents', title: 'Interested Students', icon: CheckCircle2 },
    { key: 'convertedAdmissions', title: 'Converted Admissions', icon: GraduationCap },
    { key: 'pendingFollowUps', title: 'Pending Follow-ups', icon: Clock },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Admin Dashboard
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            WeGrow Skill Campus operations, security activity, and module readiness overview.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <label htmlFor="dashboard-range" className="text-xs font-medium text-slate-600">
              Range
            </label>
            <select
              id="dashboard-range"
              value={range}
              onChange={(e) => setRange(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-indigo-500 focus:outline-none"
            >
              {RANGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={fetchOverview}
            disabled={isLoading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {overview?.generatedAt && (
        <p className="text-xs text-slate-500">
          Last updated: {formatDateTime(overview.generatedAt)}
        </p>
      )}

      {/* Error + Retry State */}
      {errorMessage && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 sm:flex-row sm:items-center"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={fetchOverview}
            className="inline-flex items-center justify-center rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            Retry
          </button>
        </div>
      )}

      {/* Quick Actions */}
      <QuickActionsBar moduleAvailability={overview?.moduleAvailability} />

      {/* 6 KPI Cards */}
      <section aria-label="Key Performance Indicators" className="space-y-3">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">
          Key Performance Indicators
        </h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          {kpiCards.map((card) => (
            <KpiCard
              key={card.key}
              title={card.title}
              icon={card.icon}
              metric={overview?.kpis?.[card.key]}
              isLoading={isLoading && !overview}
            />
          ))}
        </div>
      </section>

      {/* Live Team, Security & Module Readiness Summary */}
      <TeamAndSecuritySummary
        teamSummary={overview?.teamSummary}
        securitySummary={overview?.securitySummary}
        moduleAvailability={overview?.moduleAvailability}
        rangeLabel={currentRangeLabel}
        isLoading={isLoading && !overview}
      />

      {/* Call & Lead Analytics Panels */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <CallAnalyticsPanel
          callAnalytics={overview?.callAnalytics}
          isLoading={isLoading && !overview}
        />
        <LeadAnalyticsPanel
          leadAnalytics={overview?.leadAnalytics}
          isLoading={isLoading && !overview}
        />
      </div>

      {/* Campaign Overview & Recent Activities */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <CampaignOverviewTable
          campaignOverview={overview?.campaignOverview}
          isLoading={isLoading && !overview}
        />
        <RecentActivitiesFeed
          recentActivities={overview?.recentActivities}
          moduleAvailability={overview?.moduleAvailability}
          isLoading={isLoading && !overview}
        />
      </div>

      {/* Live AI Agents & Knowledge Base Overview */}
      <AiAgentOverviewPanel
        aiAgentOverview={overview?.aiAgentOverview}
        isLoading={isLoading && !overview}
      />
    </div>
  );
}
