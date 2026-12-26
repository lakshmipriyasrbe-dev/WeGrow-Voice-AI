import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import { buildCallHistoryQueryParams, listCalls } from '../services/callService';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

const ADMIN_CALLS_USER = {
  _id: 'admin-calls-1',
  name: 'WeGrow Admin',
  email: 'admin@wegrow.local',
  role: 'admin',
  permissions: ['dashboard:read', 'campaigns:read', 'calls:read', 'calls:dispatch', 'followups:update'],
  isActive: true,
};

const STAFF_CALLS_WITH_CAMPAIGN = {
  _id: 'staff-calls-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'campaigns:read', 'calls:read', 'followups:update'],
  isActive: true,
};

const STAFF_CALLS_ONLY = {
  _id: 'staff-calls-2',
  name: 'Karthik CallsOnly',
  email: 'karthik@wegrow.local',
  role: 'staff',
  permissions: ['calls:read'],
  isActive: true,
};

const STAFF_NO_CALLS_PERM = {
  _id: 'staff-no-calls',
  name: 'Meera LeadsOnly',
  email: 'meera@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read'],
  isActive: true,
};

const SAMPLE_CAMPAIGNS = [
  { _id: 'camp-101', name: 'Tamil Admissions Drive' },
  { _id: 'camp-102', name: 'Full Stack Evening Cohort' },
];

const SAMPLE_CALL_ITEMS = [
  {
    _id: 'call-sess-1',
    callQueueId: 'queue-1',
    campaignId: 'camp-101',
    campaignName: 'Tamil Admissions Drive',
    leadId: 'lead-1',
    studentName: 'Aravind Kumar',
    maskedMobile: '+91XXXXXX3210',
    agentId: 'agent-1',
    agentName: 'Priya Admissions AI',
    agentVersion: 2,
    attemptNumber: 1,
    direction: 'outbound',
    executionMode: 'simulated_fastapi',
    telephonyProvider: 'simulated_local_adapter',
    telephonyState: 'completed',
    status: 'completed',
    outcome: 'simulated_completed',
    conversationStage: 'closing',
    conversationLanguage: 'ta-en',
    simulatedTurnCount: 4,
    requiresHumanHandover: false,
    handoverReason: '',
    optOutDetected: false,
    ambiguousRefusalDetected: false,
    followUpStatus: 'scheduled',
    followUpNotes: '',
    durationSeconds: 75,
    hangupCause: 'normal_clearing',
    failureCode: '',
    isSimulated: true,
    liveCallingEnabled: false,
    recordingEnabled: false,
    startedAt: '2026-12-20T09:00:00.000Z',
    answeredAt: '2026-12-20T09:00:05.000Z',
    endedAt: '2026-12-20T09:01:20.000Z',
    createdAt: '2026-12-20T09:00:00.000Z',
  },
  {
    _id: 'call-sess-2',
    callQueueId: 'queue-2',
    campaignId: 'camp-102',
    campaignName: 'Full Stack Evening Cohort',
    leadId: 'lead-2',
    studentName: 'Divya Priya',
    maskedMobile: '+91XXXXXX9876',
    agentId: 'agent-2',
    agentName: 'Kavya Counsellor AI',
    agentVersion: 1,
    attemptNumber: 2,
    direction: 'outbound',
    executionMode: 'simulated_fastapi',
    telephonyProvider: 'simulated_local_adapter',
    telephonyState: 'handover',
    status: 'cancelled',
    outcome: 'cancelled',
    conversationStage: 'handover',
    conversationLanguage: 'ta',
    simulatedTurnCount: 2,
    requiresHumanHandover: true,
    handoverReason: 'Fee installment question',
    optOutDetected: true,
    ambiguousRefusalDetected: false,
    followUpStatus: 'pending',
    followUpNotes: '',
    durationSeconds: 42,
    hangupCause: 'opt_out',
    failureCode: '',
    isSimulated: true,
    liveCallingEnabled: false,
    recordingEnabled: false,
    startedAt: '2026-12-21T10:15:00.000Z',
    answeredAt: '2026-12-21T10:15:04.000Z',
    endedAt: '2026-12-21T10:15:46.000Z',
    createdAt: '2026-12-21T10:15:00.000Z',
  },
];

function CallDetailRouteProbe() {
  const { id } = useParams();
  return <div data-testid="call-detail-probe">Call Detail Route Probe: {id}</div>;
}

function renderCallsApp(initialRoute = '/calls', { withDetailProbe = false } = {}) {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        {withDetailProbe ? (
          <Routes>
            <Route path="/calls/:id" element={<CallDetailRouteProbe />} />
            <Route path="*" element={<AppRoutes />} />
          </Routes>
        ) : (
          <AppRoutes />
        )}
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 8 Phase 2A – Call History Page & API Service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('1 & 12. Admin with calls:read can access /calls, see simulation banner, maskedMobile, and safe columns', async () => {
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_CALLS_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-admin' } };
      if (url === '/campaigns') return { data: { items: SAMPLE_CAMPAIGNS } };
      if (url === '/calls') {
        return {
          data: {
            items: SAMPLE_CALL_ITEMS,
            pagination: { page: 1, limit: 20, total: 2, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallsApp('/calls');

    expect(await screen.findByRole('heading', { name: 'Call History' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(
      /Simulated Mode – Live Calling and Recording Disabled/i
    );

    const table = await screen.findByRole('table');
    expect(within(table).getByText('Aravind Kumar')).toBeInTheDocument();
    expect(within(table).getByText('+91XXXXXX3210')).toBeInTheDocument();
    expect(within(table).getByText('Tamil Admissions Drive')).toBeInTheDocument();
    expect(within(table).getByText(/Priya Admissions AI \(v2\)/)).toBeInTheDocument();
    expect(within(table).getByText('Simulated Completed')).toBeInTheDocument();
    expect(within(table).getByText(/Duration:\s*1m 15s/i)).toBeInTheDocument();
    expect(within(table).getByText('Scheduled')).toBeInTheDocument();

    expect(within(table).getByText('Divya Priya')).toBeInTheDocument();
    expect(within(table).getByText('+91XXXXXX9876')).toBeInTheDocument();
    expect(within(table).getByText('Handover Required')).toBeInTheDocument();
    expect(within(table).getByText('Opted Out')).toBeInTheDocument();
    expect(screen.getByText('Showing 2 total record(s)')).toBeInTheDocument();
    expect(getSpy).toHaveBeenCalledWith('/calls', { params: { page: 1, limit: 20 } });
  });

  it('2 & 4. Authorized Staff with calls:read accesses Call History cleanly even without campaigns:read; sidebar respects calls:read', async () => {
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_CALLS_ONLY } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-staff' } };
      if (url === '/calls') {
        return {
          data: {
            items: [SAMPLE_CALL_ITEMS[0]],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallsApp('/calls');

    expect(await screen.findByRole('heading', { name: 'Call History' })).toBeInTheDocument();
    expect(
      screen.getByText(/campaigns assigned to your Staff account/i)
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Filter by campaign')).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith('/campaigns', expect.anything());

    const nav = screen.getByRole('navigation', { name: 'Primary Navigation' });
    expect(within(nav).getByRole('link', { name: 'Call History' })).toHaveAttribute('href', '/calls');
  });

  it('3 & 4b. Users without calls:read are blocked from /calls and do not see Call History in sidebar', async () => {
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_NO_CALLS_PERM } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-staff-denied' } };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallsApp('/calls');

    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith('/calls', expect.anything());

    // Confirm sidebar omits Call History on /home when calls:read is missing
    renderCallsApp('/home');
    expect(await screen.findByRole('heading', { name: /welcome, meera leadsonly/i })).toBeInTheDocument();
    const navs = screen.getAllByRole('navigation', { name: 'Primary Navigation' });
    expect(within(navs[navs.length - 1]).queryByRole('link', { name: 'Call History' })).not.toBeInTheDocument();
  });

  it('5, 6, 7 & 8. callService strips empty filters, UI search/filters reset page to 1, and pagination requests next page', async () => {
    expect(
      buildCallHistoryQueryParams({
        page: 2,
        limit: 20,
        search: '  Aravind  ',
        status: '',
        telephonyState: '   ',
        campaignId: null,
        agentId: undefined,
        requiresHumanHandover: true,
        optOutDetected: false,
      })
    ).toEqual({
      page: 2,
      limit: 20,
      search: 'Aravind',
      requiresHumanHandover: true,
      optOutDetected: false,
    });

    const user = userEvent.setup();
    const callsRequests = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: STAFF_CALLS_WITH_CAMPAIGN } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-staff-camp' } };
      if (url === '/campaigns') return { data: { items: SAMPLE_CAMPAIGNS } };
      if (url === '/calls') {
        const params = config?.params || {};
        callsRequests.push(params);
        return {
          data: {
            items: SAMPLE_CALL_ITEMS,
            pagination: {
              page: params.page || 1,
              limit: 20,
              total: 42,
              pages: 3,
            },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    // Direct service serialization test
    const serviceData = await listCalls({ page: 1, limit: 10, search: ' ', followUpStatus: 'scheduled' });
    expect(serviceData.pagination.total).toBe(42);
    expect(callsRequests[0]).toEqual({ page: 1, limit: 10, followUpStatus: 'scheduled' });
    callsRequests.length = 0;

    renderCallsApp('/calls');
    await screen.findByText('Aravind Kumar');
    expect(callsRequests[0]).toEqual({ page: 1, limit: 20 });

    // Move to page 2
    await user.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(callsRequests[callsRequests.length - 1]).toEqual({ page: 2, limit: 20 });
    });

    // Apply campaign + status + telephony + followUp + handover + optOut + date filters -> resets page to 1
    await user.selectOptions(screen.getByLabelText('Filter by campaign'), 'camp-101');
    await waitFor(() => {
      expect(callsRequests[callsRequests.length - 1]).toEqual({
        page: 1,
        limit: 20,
        campaignId: 'camp-101',
      });
    });

    await user.selectOptions(screen.getByLabelText('Filter by session status'), 'completed');
    await user.selectOptions(screen.getByLabelText('Filter by telephony state'), 'handover');
    await user.selectOptions(screen.getByLabelText('Filter by follow-up status'), 'pending');
    await user.click(screen.getByLabelText('Human Handover Only'));
    await user.click(screen.getByLabelText('Opt-Out Only'));
    fireEvent.change(screen.getByLabelText('Date from'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('Date to'), { target: { value: '2026-12-22' } });

    await waitFor(() => {
      expect(callsRequests[callsRequests.length - 1]).toEqual({
        page: 1,
        limit: 20,
        campaignId: 'camp-101',
        status: 'completed',
        telephonyState: 'handover',
        followUpStatus: 'pending',
        requiresHumanHandover: true,
        optOutDetected: true,
        dateFrom: '2026-12-01',
        dateTo: '2026-12-22',
      });
    });

    // Submit search
    await user.type(screen.getByLabelText('Search call history'), 'Divya');
    await user.click(screen.getByRole('button', { name: 'Search' }));

    await waitFor(() => {
      expect(callsRequests[callsRequests.length - 1]).toMatchObject({
        page: 1,
        limit: 20,
        search: 'Divya',
        campaignId: 'camp-101',
      });
    });

    // Reset filters
    await user.click(screen.getByRole('button', { name: 'Reset Filters' }));
    await waitFor(() => {
      expect(callsRequests[callsRequests.length - 1]).toEqual({ page: 1, limit: 20 });
    });
  });

  it('9, 10 & 11. Renders loading, empty, and API error + Retry states accurately', async () => {
    const user = userEvent.setup();
    let mode = 'pending';
    let resolvePending;
    const pendingPromise = new Promise((resolve) => {
      resolvePending = resolve;
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_CALLS_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-states' } };
      if (url === '/campaigns') return { data: { items: SAMPLE_CAMPAIGNS } };
      if (url === '/calls') {
        if (mode === 'pending') return pendingPromise;
        if (mode === 'error') {
          const err = new Error('Network error');
          err.response = { status: 500, data: { message: 'Call history service temporarily unavailable.' } };
          throw err;
        }
        return {
          data: {
            items: [],
            pagination: { page: 1, limit: 20, total: 0, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallsApp('/calls');

    // Loading state
    expect(await screen.findByLabelText('Loading call history')).toBeInTheDocument();

    // Error state on rejection -> Retry succeeds with empty state
    mode = 'error';
    resolvePending(Promise.reject(Object.assign(new Error('Boom'), { response: { status: 500, data: { message: 'Call history service temporarily unavailable.' } } })));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Call history service temporarily unavailable.'
    );

    mode = 'empty';
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'No call history records found' })).toBeInTheDocument();
  });

  it('13 & 14. Never renders raw phone or internal tokens/hashes and View Details links to /calls/:id', async () => {
    const user = userEvent.setup();
    const recordWithExtraSensitiveFields = {
      ...SAMPLE_CALL_ITEMS[0],
      rawMobile: '9876543210',
      normalizedMobile: '+919876543210',
      dialedMobileHash: 'hash_secret_dialed_001',
      mobileHash: 'hash_secret_mobile_001',
      decisionHash: 'hash_secret_decision_001',
      pendingTurnLeaseToken: 'turn_lease_secret_tok',
      terminationClaimToken: 'term_claim_secret_tok',
      recordingUrl: 'https://forbidden.invalid/raw-audio.wav',
    };

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_CALLS_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-sec' } };
      if (url === '/campaigns') return { data: { items: SAMPLE_CAMPAIGNS } };
      if (url === '/calls') {
        return {
          data: {
            items: [recordWithExtraSensitiveFields],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const { container } = renderCallsApp('/calls', { withDetailProbe: true });
    await screen.findByText('Aravind Kumar');

    expect(container.textContent).toContain('+91XXXXXX3210');
    expect(container.textContent).not.toContain('9876543210');
    expect(container.textContent).not.toContain('hash_secret_dialed_001');
    expect(container.textContent).not.toContain('hash_secret_mobile_001');
    expect(container.textContent).not.toContain('hash_secret_decision_001');
    expect(container.textContent).not.toContain('turn_lease_secret_tok');
    expect(container.textContent).not.toContain('term_claim_secret_tok');
    expect(container.textContent).not.toContain('raw-audio.wav');

    const detailLink = screen.getByRole('link', { name: /view details/i });
    expect(detailLink).toHaveAttribute('href', '/calls/call-sess-1');
    await user.click(detailLink);
    expect(await screen.findByTestId('call-detail-probe')).toHaveTextContent('call-sess-1');
  });

  it('15. QuickActionsBar enables View Call Logs for calls:read while keeping Dashboard call analytics unavailable', async () => {
    const overviewPayload = {
      generatedAt: '2026-12-23T10:00:00.000Z',
      range: '7d',
      moduleAvailability: {
        auth: true,
        leads: true,
        campaigns: true,
        aiAgents: true,
        calls: false,
      },
      kpis: {
        totalLeads: { available: true, value: 45, requiredModule: 'Lead Management' },
        totalCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
        connectedCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
        interestedStudents: { available: false, value: null, requiredModule: 'AI Conversation & Calls' },
        convertedAdmissions: { available: true, value: 7, requiredModule: 'Lead Management' },
        pendingFollowUps: { available: false, value: null, requiredModule: 'Call History & Follow-ups' },
      },
      callAnalytics: {
        available: false,
        requiredModule: 'Calling & Telephony',
        callsByDay: [],
        connectionBreakdown: null,
        outcomes: [],
        avgDurationSec: null,
      },
      leadAnalytics: { available: false, requiredModule: 'Lead Management', byStatus: [], bySource: [], byCourse: [], conversionSummary: null },
      campaignOverview: { available: false, requiredModule: 'Campaign Management', items: [] },
      aiAgentOverview: { available: false, requiredModule: 'AI Agent Management', summary: null, knowledgeSummary: null },
      recentActivities: { securityEvents: [], calls: [], leads: [], campaigns: [], aiAgents: [] },
      teamSummary: { totalUsers: 2, activeUsers: 2, activeAdmins: 1, activeStaff: 1, inactiveUsers: 0 },
      securitySummary: { loginSuccessCount: 3, loginFailedCount: 0, accessDeniedCount: 0, totalEventsInRange: 3 },
    };

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_CALLS_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-dash' } };
      if (url === '/dashboard/overview') return { data: overviewPayload };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallsApp('/dashboard');

    const callLogsLink = await screen.findByRole('link', { name: /view call logs/i });
    expect(callLogsLink).toHaveAttribute('href', '/calls');

    const kpiSection = screen.getByRole('region', { name: /key performance indicators/i });
    expect(await within(kpiSection).findByText('45')).toBeInTheDocument();
    expect(within(kpiSection).getAllByText('—')).toHaveLength(4);
    expect(screen.getByText(/Call analytics will appear here once calling is active/i)).toBeInTheDocument();
  });

  it('16. Handles invalid date range, Refresh action, backend 403, and WorkspaceHome Call History visibility', async () => {
    const user = userEvent.setup();
    let callFetchCount = 0;
    let return403 = false;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_CALLS_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-2c' } };
      if (url === '/campaigns') return { data: { items: SAMPLE_CAMPAIGNS } };
      if (url === '/calls') {
        callFetchCount += 1;
        if (return403) {
          const err = new Error('Forbidden');
          err.response = { status: 403, data: { message: 'Forbidden: Staff not assigned.' } };
          throw err;
        }
        return {
          data: {
            items: SAMPLE_CALL_ITEMS,
            pagination: { page: 1, limit: 20, total: 2, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    // Workspace Home card + Sidebar link both visible when calls:read present
    renderCallsApp('/home');
    await waitFor(() => {
      const links = screen.getAllByRole('link', { name: /call history/i });
      expect(links.length).toBeGreaterThanOrEqual(2);
      for (const link of links) {
        expect(link).toHaveAttribute('href', '/calls');
      }
    });
    cleanup();

    // Invalid date range blocks GET /calls and clears on Reset Filters
    renderCallsApp('/calls');
    await screen.findByRole('table');

    fireEvent.change(screen.getByLabelText('Date from'), { target: { value: '2026-12-25' } });
    await waitFor(() => {
      expect(callFetchCount).toBe(2);
    });
    const countAfterValidDateFrom = callFetchCount;
    fireEvent.change(screen.getByLabelText('Date to'), { target: { value: '2026-12-10' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Date From must be earlier than or equal to Date To.'
    );
    expect(callFetchCount).toBe(countAfterValidDateFrom);

    await user.click(screen.getByRole('button', { name: 'Reset Filters' }));
    await waitFor(() => {
      expect(callFetchCount).toBe(countAfterValidDateFrom + 1);
    });

    // Refresh action reloads call list
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(callFetchCount).toBe(countAfterValidDateFrom + 2);
    });

    // Backend 403 shows Access Restricted cleanly
    return403 = true;
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('heading', { name: 'Access Restricted' })).toBeInTheDocument();
    expect(screen.getByText('Forbidden: Staff not assigned.')).toBeInTheDocument();
  });
});
