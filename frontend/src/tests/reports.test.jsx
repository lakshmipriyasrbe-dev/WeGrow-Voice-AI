import { StrictMode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import {
  extractReportExportError,
  parseContentDispositionFilename,
} from '../services/reportService';
import CallsTrendChart from '../components/reports/CallsTrendChart';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

const FULL_ADMIN_USER = {
  _id: 'admin-reports-1',
  name: 'Analytics Admin',
  email: 'analytics.admin@wegrow.local',
  role: 'admin',
  permissions: [
    'dashboard:read',
    'campaigns:read',
    'agents:read',
    'calls:read',
    'reports:read',
    'reports:export',
  ],
  isActive: true,
};

const READ_ONLY_REPORTS_ADMIN = {
  _id: 'admin-reports-ro',
  name: 'Read Only Report Admin',
  email: 'ro.admin@wegrow.local',
  role: 'admin',
  permissions: ['dashboard:read', 'reports:read'],
  isActive: true,
};

const NO_REPORT_ADMIN = {
  _id: 'admin-no-reports',
  name: 'No Reports Admin',
  email: 'norep.admin@wegrow.local',
  role: 'admin',
  permissions: ['dashboard:read', 'users:read'],
  isActive: true,
};

const STAFF_USER = {
  _id: 'staff-1',
  name: 'Staff Member',
  email: 'staff@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'calls:read', 'campaigns:read'],
  isActive: true,
};

function buildOverviewData(overrides = {}) {
  return {
    generatedAt: '2026-12-24T09:30:00.000Z',
    isSimulatedOnly: true,
    filters: {
      range: '7d',
      dateFrom: null,
      dateTo: null,
      campaignId: null,
      agentId: null,
      includeSimulated: true,
    },
    summary: {
      totalCalls: 12,
      totalCallAttempts: 16,
      connectedCalls: 7,
      eligibleTelephonySessions: 10,
      connectionRatePct: 70,
      dryRunCalls: 2,
      simulatedProviderCalls: 10,
      completedCalls: 5,
      noAnswerCalls: 2,
      busyCalls: 1,
      rejectedCalls: 0,
      failedCalls: 0,
      cancelledCalls: 0,
      interruptedCalls: 0,
      otherOrNotApplicableCalls: 2,
      avgDurationSec: 95,
      durationSampleCount: 7,
      interestedStudents: 4,
      pendingFollowUps: 3,
      actionablePendingFollowUps: 3,
      scheduledFollowUps: 1,
      rawPendingFollowUps: 6,
      completedFollowUps: 2,
      handoverCount: 2,
      optOutCount: 1,
    },
    callsByDay: [
      {
        dateKey: '2026-12-23',
        totalCalls: 5,
        connectedCalls: 3,
        noAnswerCalls: 1,
        failedCalls: 1,
        dryRunCalls: 0,
      },
      {
        dateKey: '2026-12-24',
        totalCalls: 7,
        connectedCalls: 4,
        noAnswerCalls: 1,
        failedCalls: 0,
        dryRunCalls: 2,
      },
    ],
    outcomeBreakdown: {
      buckets: [
        { key: 'connected', label: 'Connected', count: 7 },
        { key: 'no_answer', label: 'No Answer', count: 2 },
        { key: 'busy', label: 'Busy', count: 1 },
        { key: 'rejected', label: 'Rejected', count: 0 },
        { key: 'failed', label: 'Failed', count: 0 },
        { key: 'cancelled', label: 'Cancelled', count: 0 },
        { key: 'interrupted', label: 'Interrupted', count: 0 },
        { key: 'other_not_applicable', label: 'Other / Not Applicable', count: 2 },
      ],
      byTelephonyState: [
        { telephonyState: 'completed', count: 5 },
        { telephonyState: 'handover', count: 1 },
        { telephonyState: 'opted_out', count: 1 },
        { telephonyState: 'no_answer', count: 2 },
      ],
      byOutcome: [],
      bySessionStatus: [],
    },
    languageBreakdown: [
      { language: 'ta', count: 6, connectedCalls: 4 },
      { language: 'en', count: 4, connectedCalls: 2 },
      { language: 'unknown', count: 2, connectedCalls: 1 },
    ],
    handoverOptOutStats: {
      handoverCount: 2,
      optOutCount: 1,
      ambiguousRefusalCount: 0,
      callbackRequestedCount: 3,
    },
    followUpBreakdown: [
      { status: 'pending', count: 6 },
      { status: 'scheduled', count: 1 },
      { status: 'completed', count: 2 },
      { status: 'not_required', count: 3 },
    ],
    campaignComparison: [
      {
        campaignId: 'camp-1',
        campaignName: 'Full Stack Admissions Very Long Campaign Name For Truncation Check',
        status: 'active',
        language: 'ta-en',
        totalLeads: 20,
        eligibleLeads: 18,
        totalCalls: 8,
        totalAttempts: 11,
        completedQueueCalls: 5,
        remainingQueueCalls: 10,
        connectedCalls: 5,
        connectionRatePct: 62.5,
        noAnswerCalls: 2,
        busyCalls: 1,
        rejectedCalls: 0,
        failedOrInterruptedCalls: 0,
        avgDurationSec: 95,
      },
      {
        campaignId: 'camp-2',
        campaignName: 'Data Science Weekend Batch',
        status: 'paused',
        language: 'en',
        totalLeads: 12,
        eligibleLeads: 12,
        totalCalls: 4,
        totalAttempts: 5,
        completedQueueCalls: 2,
        remainingQueueCalls: 4,
        connectedCalls: 2,
        connectionRatePct: 100,
        noAnswerCalls: 0,
        busyCalls: 0,
        rejectedCalls: 0,
        failedOrInterruptedCalls: 0,
        avgDurationSec: null,
      },
    ],
    agentComparison: [
      {
        agentId: 'agent-1',
        agentName: 'Tamil Admissions Bot',
        status: 'active',
        primaryLanguage: 'ta',
        totalCalls: 12,
        connectedCalls: 7,
        connectionRatePct: 70,
        handoverCount: 2,
        optOutCount: 1,
        avgDurationSec: 95,
      },
    ],
    ...overrides,
  };
}

function renderAt(initialRoute = '/reports') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 9 Phase 3C Reports, Analytics & Export UI Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('enforces access control for reports:read, reports:export, and Staff isolation', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: READ_ONLY_REPORTS_ADMIN } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-ro' } };
      if (url === '/reports/overview') return { data: buildOverviewData() };
      throw new Error(`Unexpected GET ${url}`);
    });

    const { unmount } = renderAt('/reports');

    await screen.findByRole('heading', { name: /reports & analytics/i });
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getByRole('link', { name: /reports & analytics/i })).toHaveAttribute(
      'href',
      '/reports'
    );
    // Admin without reports:export sees overview, NOT export panel
    expect(screen.queryByRole('region', { name: /export reports/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /export calls/i })).not.toBeInTheDocument();
    unmount();

    // Admin without reports:read blocked on /reports
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: NO_REPORT_ADMIN } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-no' } };
      throw new Error(`Unexpected GET ${url}`);
    });
    const r2 = renderAt('/reports');
    expect(await screen.findByText(/access restricted|unauthorized/i)).toBeInTheDocument();
    r2.unmount();

    // Staff blocked on /reports
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-staff' } };
      throw new Error(`Unexpected GET ${url}`);
    });
    renderAt('/reports');
    expect(await screen.findByText(/access restricted|unauthorized/i)).toBeInTheDocument();
  });

  it('renders Simulation banner, KPIs, null duration N/A, distinct lead & follow-up analytics, language & comparison tables', async () => {
    const nullDurationOverview = buildOverviewData({
      summary: {
        ...buildOverviewData().summary,
        avgDurationSec: null,
        durationSampleCount: 0,
      },
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-1' } };
      if (url === '/campaigns') {
        return { data: { items: [{ _id: 'camp-1', name: 'Campaign Alpha' }] } };
      }
      if (url === '/agents') {
        return { data: { items: [{ _id: 'agent-1', name: 'Tamil Admissions Bot' }] } };
      }
      if (url === '/reports/overview') {
        return { data: nullDurationOverview };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/reports');

    await screen.findByText(
      /simulation mode – these analytics are generated from simulated call execution/i
    );
    await screen.findByText('Total Calls / Sessions');

    const kpiSection = screen.getByRole('region', { name: /report key metrics/i });
    expect(kpiSection).toHaveTextContent('Total Calls / Sessions');
    expect(kpiSection).toHaveTextContent('12');
    expect(kpiSection).toHaveTextContent('Total Call Attempts');
    expect(kpiSection).toHaveTextContent('16');
    expect(kpiSection).toHaveTextContent('Connected Calls');
    expect(kpiSection).toHaveTextContent('70.0%');
    // Null duration MUST render N/A, not 0
    expect(within(kpiSection).getByText('N/A')).toBeInTheDocument();

    const interestSection = screen.getByRole('region', { name: /student interest analytics/i });
    expect(interestSection).toHaveTextContent('4');
    expect(interestSection).toHaveTextContent(/repeated calls or retries for the same student do not increase/i);

    const followSection = screen.getByRole('region', { name: /follow-up analytics/i });
    expect(followSection).toHaveTextContent('Actionable Pending3');
    expect(followSection).toHaveTextContent('Raw Pending Status6');

    const langSection = screen.getByRole('region', { name: /language distribution/i });
    expect(langSection).toHaveTextContent('Tamil (ta)');
    expect(langSection).toHaveTextContent('English (en)');
    expect(langSection).toHaveTextContent('Unknown');

    const campSection = screen.getByRole('region', { name: /campaign comparison/i });
    expect(campSection).toHaveTextContent('Data Science Weekend Batch');
    expect(within(campSection).getByText('N/A')).toBeInTheDocument();

    const agentSection = screen.getByRole('region', { name: /agent comparison/i });
    expect(agentSection).toHaveTextContent('Tamil Admissions Bot');
  });

  it('handles filter changes, custom date validation, reset, refresh, and empty chart state', async () => {
    const user = userEvent.setup();
    const overviewQueries = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-2' } };
      if (url === '/campaigns') {
        return { data: { items: [{ _id: 'camp-1', name: 'Campaign Alpha' }] } };
      }
      if (url === '/agents') {
        return { data: { items: [{ _id: 'agent-1', name: 'Tamil Admissions Bot' }] } };
      }
      if (url === '/reports/overview') {
        overviewQueries.push(config?.params || {});
        if (config?.params?.range === 'today') {
          return {
            data: buildOverviewData({
              filters: { range: 'today', includeSimulated: true },
              summary: { ...buildOverviewData().summary, totalCalls: 0, connectedCalls: 0 },
              callsByDay: [],
              outcomeBreakdown: { buckets: [], byTelephonyState: [] },
              languageBreakdown: [],
              campaignComparison: [],
              agentComparison: [],
            }),
          };
        }
        return { data: buildOverviewData() };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/reports');
    await waitFor(() => expect(overviewQueries).toHaveLength(1));
    expect(overviewQueries[0]).toEqual({ range: '7d', includeSimulated: 'true' });

    // Range -> today renders empty chart state cleanly
    await user.selectOptions(screen.getByLabelText(/date range/i), 'today');
    await waitFor(() => expect(overviewQueries).toHaveLength(2));
    expect(overviewQueries[1]).toEqual({ range: 'today', includeSimulated: 'true' });
    expect(
      await screen.findAllByText(/no report data is available for the selected filters/i)
    ).not.toHaveLength(0);

    // Campaign + Agent + includeSimulated toggle
    const filterSection = screen.getByRole('region', { name: /report filters/i });
    await user.selectOptions(within(filterSection).getByLabelText(/^campaign$/i), 'camp-1');
    await waitFor(() =>
      expect(overviewQueries[overviewQueries.length - 1].campaignId).toBe('camp-1')
    );

    await user.selectOptions(within(filterSection).getByLabelText(/^ai agent$/i), 'agent-1');
    await waitFor(() =>
      expect(overviewQueries[overviewQueries.length - 1].agentId).toBe('agent-1')
    );

    await user.click(within(filterSection).getByLabelText(/include simulated data/i));
    await waitFor(() =>
      expect(overviewQueries[overviewQueries.length - 1].includeSimulated).toBe('false')
    );

    // Custom date validation blocks dateFrom > dateTo
    await user.selectOptions(screen.getByLabelText(/date range/i), 'custom');
    await user.type(screen.getByLabelText(/date from/i), '2026-12-20');
    await user.type(screen.getByLabelText(/date to/i), '2026-12-10');
    const countBeforeInvalid = overviewQueries.length;
    await user.click(screen.getByRole('button', { name: /apply custom dates/i }));
    expect(
      await screen.findByText(/cannot be later than end date/i)
    ).toBeInTheDocument();
    expect(overviewQueries).toHaveLength(countBeforeInvalid);

    // Fix dateTo -> sends dateFrom & dateTo WITHOUT conflicting range
    await user.clear(screen.getByLabelText(/date to/i));
    await user.type(screen.getByLabelText(/date to/i), '2026-12-24');
    await user.click(screen.getByRole('button', { name: /apply custom dates/i }));
    await waitFor(() => expect(overviewQueries).toHaveLength(countBeforeInvalid + 1));
    const customCall = overviewQueries[overviewQueries.length - 1];
    expect(customCall.range).toBeUndefined();
    expect(customCall.dateFrom).toBe('2026-12-20');
    expect(customCall.dateTo).toBe('2026-12-24');

    // Reset + Refresh
    await user.click(screen.getByRole('button', { name: /reset filters/i }));
    await waitFor(() =>
      expect(overviewQueries[overviewQueries.length - 1]).toEqual({
        range: '7d',
        includeSimulated: 'true',
      })
    );
    const countBeforeRefresh = overviewQueries.length;
    await user.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(overviewQueries).toHaveLength(countBeforeRefresh + 1));
  });

  it('supports CSV/XLSX exports with loading lock, filename cleanup, EXPORT_LIMIT_EXCEEDED, and API error handling', async () => {
    const user = userEvent.setup();
    const originalCreateObjectURL = window.URL.createObjectURL;
    const originalRevokeObjectURL = window.URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn().mockReturnValue('blob:mock-report-url');
    const revokeObjectUrlSpy = vi.fn();
    window.URL.createObjectURL = createObjectUrlSpy;
    window.URL.revokeObjectURL = revokeObjectUrlSpy;
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    let resolveExport;
    let exportMode = 'pending_csv';
    const exportCalls = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-3' } };
      if (url === '/campaigns') return { data: { items: [] } };
      if (url === '/agents') return { data: { items: [] } };
      if (url === '/reports/overview') return { data: buildOverviewData() };
      if (url === '/reports/export') {
        exportCalls.push(config);
        if (exportMode === 'pending_csv') {
          return new Promise((resolve) => {
            resolveExport = resolve;
          });
        }
        if (exportMode === 'limit_blob') {
          const err = new Error('Export limit exceeded');
          err.response = {
            status: 400,
            data: new Blob(
              [JSON.stringify({ code: 'EXPORT_LIMIT_EXCEEDED', message: 'Limit exceeded' })],
              { type: 'application/json' }
            ),
          };
          throw err;
        }
        if (exportMode === 'xlsx_ok') {
          return {
            data: new Blob(['xlsx-bytes']),
            headers: {
              'content-disposition': 'attachment; filename="wegrow-campaigns-report-2026-12-24.xlsx"',
              'x-report-row-count': '2',
            },
          };
        }
        if (exportMode === 'server_error') {
          const err = new Error('Server failure');
          err.response = {
            status: 500,
            data: { message: 'Temporary export service failure.' },
          };
          throw err;
        }
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/reports');

    const csvBtn = await screen.findByRole('button', { name: /export calls – csv/i });
    const xlsxBtn = screen.getByRole('button', { name: /export campaigns – xlsx/i });

    // Click CSV export: disables all export buttons & prevents duplicate clicks
    await user.click(csvBtn);
    expect(csvBtn).toBeDisabled();
    expect(xlsxBtn).toBeDisabled();
    expect(exportCalls).toHaveLength(1);
    expect(exportCalls[0].responseType).toBe('blob');

    resolveExport({
      data: new Blob(['Session ID\n1']),
      headers: {
        'content-disposition': 'attachment; filename="wegrow-calls-report-2026-12-24.csv"',
        'x-report-row-count': '12',
      },
    });

    expect(
      await screen.findByText(/downloaded wegrow-calls-report-2026-12-24\.csv \(12 rows\)/i)
    ).toBeInTheDocument();
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-report-url');

    // XLSX export
    exportMode = 'xlsx_ok';
    await user.click(screen.getByRole('button', { name: /export campaigns – xlsx/i }));
    expect(
      await screen.findByText(/downloaded wegrow-campaigns-report-2026-12-24\.xlsx \(2 rows\)/i)
    ).toBeInTheDocument();

    // 5,000-row limit exceeded error (Blob JSON error)
    exportMode = 'limit_blob';
    await user.click(screen.getByRole('button', { name: /export follow-ups – csv/i }));
    expect(
      await screen.findByText(
        /the selected report contains more than 5,000 rows\. please narrow your date range or filters and try again\./i
      )
    ).toBeInTheDocument();

    // Generic API error on export
    exportMode = 'server_error';
    await user.click(screen.getByRole('button', { name: /export calls – xlsx/i }));
    expect(await screen.findByText(/temporary export service failure\./i)).toBeInTheDocument();

    window.URL.createObjectURL = originalCreateObjectURL;
    window.URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('renders live CallAnalyticsPanel, RecentActivities calls tab, and CampaignAnalyticsCards when available is true', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-4' } };
      if (url === '/dashboard/overview') {
        return {
          data: {
            generatedAt: '2026-12-24T10:00:00.000Z',
            range: '7d',
            isSimulatedOnly: true,
            moduleAvailability: {
              auth: true,
              leads: true,
              campaigns: true,
              aiAgents: true,
              calls: true,
            },
            kpis: {
              totalLeads: { available: true, value: 25 },
              totalCalls: { available: true, value: 10 },
              connectedCalls: { available: true, value: 6 },
              interestedStudents: { available: true, value: 3 },
              convertedAdmissions: { available: true, value: 1 },
              pendingFollowUps: { available: true, value: 2 },
            },
            callAnalytics: {
              available: true,
              isSimulatedOnly: true,
              callsByDay: [
                { dateKey: '2026-12-24', totalCalls: 10, connectedCalls: 6 },
              ],
              connectionBreakdown: {
                connected: 6,
                unansweredOrFailed: 4,
                connectionRatePct: 60,
              },
              outcomes: [
                { key: 'connected', label: 'Connected', count: 6 },
                { key: 'no_answer', label: 'No Answer', count: 4 },
              ],
              avgDurationSec: 75,
              durationSampleCount: 6,
            },
            leadAnalytics: { available: true, byStatus: [], bySource: [], byCourse: [], conversionSummary: { totalLeads: 0 } },
            campaignOverview: { available: true, summary: {}, items: [] },
            aiAgentOverview: { available: true, summary: {}, knowledgeSummary: {} },
            recentActivities: {
              securityEvents: [],
              calls: [
                {
                  _id: 'call-sess-99',
                  studentName: 'Arun Prakash',
                  campaignName: 'Batch A',
                  maskedMobile: '+91XXXXXX3210',
                  telephonyState: 'completed',
                  isSimulated: true,
                  createdAt: '2026-12-24T09:50:00.000Z',
                },
              ],
              leads: [],
              campaigns: [],
              aiAgents: [],
            },
            teamSummary: {},
            securitySummary: {},
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await screen.findByText('1m 15s');
    expect(screen.getByText('60.0%')).toBeInTheDocument();
    const callAnalyticsSection = screen.getByRole('heading', { name: /call analytics/i }).closest('section');
    expect(within(callAnalyticsSection).getByText('Simulated Only')).toBeInTheDocument();
    expect(within(callAnalyticsSection).queryByText(/^live$/i)).not.toBeInTheDocument();

    // Switch RecentActivities tab to Latest Calls
    await user.click(screen.getByRole('button', { name: /latest calls/i }));
    const callLink = await screen.findByRole('link', { name: /arun prakash/i });
    expect(callLink).toHaveAttribute('href', '/calls/call-sess-99');
    expect(screen.getByText(/Batch A • \+91XXXXXX3210/)).toBeInTheDocument();
  });

  it('handles overview API error + Retry recovery, campaign table sorting, and live CampaignDetailPage callMetrics', async () => {
    const user = userEvent.setup();
    let failOverview = true;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-5' } };
      if (url === '/campaigns') return { data: { items: [] } };
      if (url === '/agents') return { data: { items: [] } };
      if (url === '/reports/overview') {
        if (failOverview) {
          const err = new Error('Overview failure');
          err.response = { status: 500, data: { message: 'Reports aggregation unavailable.' } };
          throw err;
        }
        return { data: buildOverviewData() };
      }
      if (url === '/campaigns/camp-live-1') {
        return {
          data: {
            campaign: {
              _id: 'camp-live-1',
              name: 'Live Call Metrics Campaign',
              objective: 'Admissions follow-up',
              language: 'ta-en',
              status: 'active',
              startDateKey: '2026-12-01',
              endDateKey: '2026-12-31',
              callingWindow: {
                startTime: '09:30',
                endTime: '19:30',
                timezone: 'Asia/Kolkata',
                allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
              },
              assignedStaff: [],
            },
            analytics: {
              totalSelectedLeads: 15,
              eligibleLeads: 12,
              excludedLeads: 3,
              assignedStaffCount: 0,
              authorizedForFutureCallingCount: 10,
              exclusionBreakdown: { doNotCall: 1, optedOut: 1, invalid: 1, converted: 0 },
              consentBreakdown: {
                unknown: 2,
                grantedWithEvidence: 10,
                grantedMissingEvidence: 0,
                optedOut: 3,
              },
              status: 'active',
              callMetrics: {
                available: true,
                isSimulatedOnly: true,
                totalCalls: 9,
                completedCalls: 4,
                remainingCalls: 8,
              },
            },
          },
        };
      }
      if (url === '/campaigns/camp-live-1/leads') {
        return {
          data: {
            items: [],
            pagination: { page: 1, limit: 20, total: 0, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const { unmount } = renderAt('/reports');

    expect(await screen.findByText(/reports aggregation unavailable\./i)).toBeInTheDocument();
    failOverview = false;
    await user.click(screen.getByRole('button', { name: /retry/i }));

    const campSection = await screen.findByRole('region', { name: /campaign comparison/i });
    await within(campSection).findByText('Data Science Weekend Batch');

    // Toggle sort by Campaign name ascending (D before F)
    await user.click(within(campSection).getByRole('button', { name: /campaign/i }));
    const rows = within(campSection).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Data Science Weekend Batch');
    unmount();

    // Verify CampaignDetailPage displays live simulated call metrics
    renderAt('/campaigns/camp-live-1');
    const callHeading = await screen.findByRole('heading', { name: /call execution metrics/i });
    const callSection = callHeading.closest('section');
    expect(callSection).toHaveTextContent('Simulated');
    expect(callSection).toHaveTextContent('Total Calls9');
    expect(callSection).toHaveTextContent('Completed4');
    expect(callSection).toHaveTextContent('Remaining8');
  });

  it('sanitizes dirty filenames, parses Blob validation errors, fixes SVG trend bar geometry, and drops stale overview responses', async () => {
    const user = userEvent.setup();

    // 1. Filename sanitization & malformed UTF-8 safety
    expect(
      parseContentDispositionFilename(
        "attachment; filename=\"../../etc/passwd?*:|<>\\evil.csv\"",
        'fallback.csv'
      )
    ).toBe('evil.csv');
    expect(
      parseContentDispositionFilename("attachment; filename*=UTF-8''%ZZinvalid", 'fallback.csv')
    ).toBe('_ZZinvalid');
    expect(
      parseContentDispositionFilename('attachment; filename=".."', 'fallback.csv')
    ).toBe('fallback.csv');
    expect(
      parseContentDispositionFilename('attachment; filename="rep\x00\x1fort?.csv"', 'fallback.csv')
    ).toBe('report_.csv');

    // 2. Blob errors[] validation message extraction
    const validationErr = new Error('Validation failed');
    validationErr.response = {
      status: 400,
      data: new Blob(
        [JSON.stringify({ errors: [{ message: 'dateFrom must be earlier than dateTo.' }] })],
        { type: 'application/json' }
      ),
    };
    expect(await extractReportExportError(validationErr)).toBe(
      'dateFrom must be earlier than dateTo.'
    );

    // 3. CallsTrendChart SVG baseline geometry + null dateKey handling
    const { container, unmount: unmountChart } = render(
      <CallsTrendChart
        callsByDay={[
          { dateKey: '2026-12-23', totalCalls: 1000, connectedCalls: 500, noAnswerCalls: 500, failedCalls: 0 },
          { dateKey: '2026-12-24', totalCalls: 1, connectedCalls: 1, noAnswerCalls: 0, failedCalls: 0 },
          { dateKey: null, totalCalls: 0, connectedCalls: 0, noAnswerCalls: 0, failedCalls: 0 },
        ]}
      />
    );
    const rects = Array.from(container.querySelectorAll('rect'));
    const smallTotalRect = rects[2]; // 2nd day totalCalls: 1
    expect(Number(smallTotalRect.getAttribute('height'))).toBe(4);
    expect(Number(smallTotalRect.getAttribute('y'))).toBe(156); // 160 - 4 === 156, never below baseline
    expect(screen.getByText('—')).toBeInTheDocument();
    unmountChart();

    // 4. Stale response rejection + StrictMode-safe filter/reset in ReportsPage
    const slow7dResolvers = [];
    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: FULL_ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-race' } };
      if (url === '/campaigns') return { data: { items: [] } };
      if (url === '/agents') return { data: { items: [] } };
      if (url === '/reports/overview') {
        if (config?.params?.range === '7d') {
          return new Promise((resolve) => {
            slow7dResolvers.push(resolve);
          });
        }
        return {
          data: buildOverviewData({
            summary: { ...buildOverviewData().summary, totalCalls: 77 },
          }),
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/reports']}>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </MemoryRouter>
      </StrictMode>
    );

    const rangeSelect = await screen.findByLabelText(/date range/i);
    await user.selectOptions(rangeSelect, '30d');

    await screen.findByText('Total Calls / Sessions');
    const kpiSection = screen.getByRole('region', { name: /report key metrics/i });
    await waitFor(() => expect(kpiSection).toHaveTextContent('77'));

    // Late resolutions from superseded 7d request(s) must NOT overwrite 30d totalCalls (77)
    for (const resolveSlow7d of slow7dResolvers) {
      resolveSlow7d({
        data: buildOverviewData({
          summary: { ...buildOverviewData().summary, totalCalls: 999 },
        }),
      });
    }
    await waitFor(() => expect(kpiSection).toHaveTextContent('77'));
    expect(kpiSection).not.toHaveTextContent('999');
  });
});
