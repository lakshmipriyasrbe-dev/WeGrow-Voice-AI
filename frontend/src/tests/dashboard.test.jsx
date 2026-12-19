import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

const ADMIN_USER = {
  _id: 'admin-1',
  name: 'WeGrow Admin',
  email: 'admin@wegrow.local',
  role: 'admin',
  permissions: ['dashboard:read', 'users:read', 'users:create', 'users:update', 'audit_logs:read'],
  isActive: true,
};

const STAFF_USER = {
  _id: 'staff-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read'],
  isActive: true,
};

function buildOverviewPayload(overrides = {}) {
  return {
    generatedAt: '2026-12-09T11:30:00.000Z',
    range: '7d',
    moduleAvailability: {
      auth: true,
      leads: false,
      campaigns: false,
      aiAgents: false,
      calls: false,
    },
    kpis: {
      totalLeads: { available: false, value: null, requiredModule: 'Lead Management' },
      totalCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
      connectedCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
      interestedStudents: { available: false, value: null, requiredModule: 'AI Conversation & Calls' },
      convertedAdmissions: { available: false, value: null, requiredModule: 'Lead Management' },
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
    leadAnalytics: {
      available: false,
      requiredModule: 'Lead Management',
      byStatus: [],
      bySource: [],
      byCourse: [],
      conversionSummary: null,
    },
    campaignOverview: {
      available: false,
      requiredModule: 'Campaign Management',
      items: [],
    },
    recentActivities: {
      securityEvents: [
        {
          _id: 'evt-1',
          action: 'LOGIN_SUCCESS',
          status: 'success',
          actorEmail: 'admin@wegrow.local',
          actorRole: 'admin',
          resourceType: 'auth',
          createdAt: '2026-12-09T11:20:00.000Z',
        },
        {
          _id: 'evt-2',
          action: 'ACCESS_DENIED',
          status: 'failure',
          actorEmail: 'priya@wegrow.local',
          actorRole: 'staff',
          resourceType: 'rbac',
          createdAt: '2026-12-09T11:25:00.000Z',
        },
      ],
      calls: [],
      leads: [],
      campaigns: [],
    },
    teamSummary: {
      totalUsers: 7,
      activeUsers: 6,
      activeAdmins: 2,
      activeStaff: 4,
      inactiveUsers: 1,
    },
    securitySummary: {
      loginSuccessCount: 14,
      loginFailedCount: 3,
      accessDeniedCount: 2,
      totalEventsInRange: 21,
    },
    ...overrides,
  };
}

function renderAt(initialRoute = '/dashboard') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 2 Admin Dashboard Frontend Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('renders loading state, then Admin Dashboard with unavailable KPI dashes, live team/security counts, and recent security activities', async () => {
    let resolveOverview;
    const overviewPromise = new Promise((resolve) => {
      resolveOverview = resolve;
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') return overviewPromise;
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    // 9. Loading state renders while overview request is pending
    expect(await screen.findByRole('heading', { name: /admin dashboard/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /refresh/i })).toBeDisabled();

    resolveOverview({ data: buildOverviewPayload() });

    // 1 & 3. KPI section displays '—' for all 6 unimplemented metrics instead of fake numbers
    const kpiSection = await screen.findByRole('region', { name: /key performance indicators/i });
    await waitFor(() => {
      expect(within(kpiSection).getAllByText('—')).toHaveLength(6);
    });
    expect(within(kpiSection).getAllByText(/upcoming:/i)).toHaveLength(6);

    // 4. Team Summary displays actual API values
    expect(screen.getByText('Team Accounts').closest('section')).toHaveTextContent('7');
    expect(screen.getByText('Team Accounts').closest('section')).toHaveTextContent('4');
    expect(screen.getByText('Team Accounts').closest('section')).toHaveTextContent('2');
    expect(screen.getByText('Team Accounts').closest('section')).toHaveTextContent('1');

    // 5. Security Summary displays actual API values
    const securityCard = screen.getByText('Security Activity').closest('section');
    expect(securityCard).toHaveTextContent('14');
    expect(securityCard).toHaveTextContent('3');
    expect(securityCard).toHaveTextContent('2');
    expect(securityCard).toHaveTextContent('21');

    // 6. Recent Security Activities display correctly
    const activitySection = screen.getByText('Recent Activities').closest('section');
    expect(within(activitySection).getByText('LOGIN_SUCCESS')).toBeInTheDocument();
    expect(within(activitySection).getByText('ACCESS_DENIED')).toBeInTheDocument();
    expect(within(activitySection).getByText(/admin@wegrow\.local/i)).toBeInTheDocument();
  });

  it('displays actual KPI values when module metrics become available', async () => {
    const payload = buildOverviewPayload({
      moduleAvailability: {
        auth: true,
        leads: true,
        campaigns: false,
        aiAgents: false,
        calls: false,
      },
      kpis: {
        totalLeads: { available: true, value: 142, requiredModule: 'Lead Management' },
        totalCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
        connectedCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
        interestedStudents: { available: false, value: null, requiredModule: 'AI Conversation & Calls' },
        convertedAdmissions: { available: true, value: 28, requiredModule: 'Lead Management' },
        pendingFollowUps: { available: false, value: null, requiredModule: 'Call History & Follow-ups' },
      },
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') return { data: payload };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    const kpiSection = await screen.findByRole('region', { name: /key performance indicators/i });
    await waitFor(() => {
      expect(within(kpiSection).getByText('142')).toBeInTheDocument();
      expect(within(kpiSection).getByText('28')).toBeInTheDocument();
    });
    expect(within(kpiSection).getAllByText('Live Data')).toHaveLength(2);
    expect(within(kpiSection).getAllByText('—')).toHaveLength(4);
  });

  it('triggers API requests when changing date range and clicking Refresh', async () => {
    const user = userEvent.setup();
    const overviewCalls = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') {
        const range = config?.params?.range || '7d';
        overviewCalls.push(range);
        return {
          data: buildOverviewPayload({
            range,
            securitySummary: {
              loginSuccessCount: overviewCalls.length * 10,
              loginFailedCount: 1,
              accessDeniedCount: 0,
              totalEventsInRange: overviewCalls.length * 11,
            },
          }),
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await waitFor(() => expect(overviewCalls).toEqual(['7d']));

    // 7. Date-range selector triggers API with selected range
    await user.selectOptions(screen.getByLabelText(/range/i), '30d');
    await waitFor(() => expect(overviewCalls).toEqual(['7d', '30d']));

    // 8. Refresh button reloads dashboard data for active range
    await user.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(overviewCalls).toEqual(['7d', '30d', '30d']));
    expect(screen.getByText('Security Activity').closest('section')).toHaveTextContent('30');
  });

  it('displays API error state with Retry and shows upcoming-module notices without breaking navigation', async () => {
    const user = userEvent.setup();
    let shouldFail = true;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') {
        if (shouldFail) {
          const err = new Error('Server error');
          err.response = { status: 500, data: { message: 'Dashboard service unavailable.' } };
          throw err;
        }
        return { data: buildOverviewPayload() };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    // 10. Error message and Retry button appear on failure
    expect(await screen.findByRole('alert')).toHaveTextContent('Dashboard service unavailable.');

    shouldFail = false;
    await user.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByText('LOGIN_SUCCESS')).toBeInTheDocument();
    });

    // 11. Upcoming-module Quick Action shows informational message and stays on dashboard
    await user.click(screen.getByRole('button', { name: /import leads/i }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      /import leads is not active yet\. it will be enabled in the upcoming lead management module\./i
    );
    expect(screen.getByRole('heading', { name: /admin dashboard/i })).toBeInTheDocument();
  });

  it('blocks Staff users from accessing the Admin Dashboard', async () => {
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith('/dashboard/overview', expect.anything());
  });

  it('renders live Campaign Overview breakdown, Recent Campaign Activities, Create Campaign quick action, and keeps call stats unavailable', async () => {
    const user = userEvent.setup();
    const adminWithCampaignCreate = {
      ...ADMIN_USER,
      permissions: [...ADMIN_USER.permissions, 'campaigns:read', 'campaigns:create'],
    };

    const livePayload = buildOverviewPayload({
      moduleAvailability: {
        auth: true,
        leads: true,
        campaigns: true,
        aiAgents: false,
        calls: false,
      },
      campaignOverview: {
        available: true,
        requiredModule: 'Campaign Management',
        summary: {
          totalCampaigns: 9,
          draft: 3,
          active: 2,
          paused: 1,
          completed: 2,
          cancelled: 1,
        },
        items: [
          {
            _id: 'camp-101',
            name: 'January Tamil Bootcamp',
            status: 'active',
            language: 'ta',
            totalLeads: 45,
            eligibleLeads: 40,
            excludedLeads: 5,
            completedCalls: null,
            remainingCalls: null,
            callStatsAvailable: false,
          },
        ],
      },
      recentActivities: {
        ...buildOverviewPayload().recentActivities,
        campaigns: [
          {
            _id: 'camp-evt-1',
            action: 'CAMPAIGN_ACTIVATED',
            status: 'success',
            actorEmail: 'admin@wegrow.local',
            actorRole: 'admin',
            resourceType: 'campaign',
            createdAt: '2026-12-11T10:00:00.000Z',
          },
        ],
      },
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: adminWithCampaignCreate } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') return { data: livePayload };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await screen.findByText('9 Campaign(s)');
    const overviewSection = screen.getByText('Campaign Overview').closest('section');
    expect(overviewSection).toHaveTextContent('9 Campaign(s)');
    expect(overviewSection).toHaveTextContent('Total9');
    expect(overviewSection).toHaveTextContent('Draft3');
    expect(overviewSection).toHaveTextContent('Active2');
    expect(overviewSection).toHaveTextContent('Paused1');
    expect(overviewSection).toHaveTextContent('Completed2');
    expect(overviewSection).toHaveTextContent('Cancelled1');

    expect(within(overviewSection).getByRole('link', { name: 'January Tamil Bootcamp' })).toHaveAttribute(
      'href',
      '/campaigns/camp-101'
    );
    expect(within(overviewSection).getByRole('link', { name: /view all/i })).toHaveAttribute(
      'href',
      '/campaigns'
    );
    expect(within(overviewSection).getAllByText('—').length).toBeGreaterThanOrEqual(2);

    // Quick Action: Create Campaign links to /campaigns?create=1 for Admin with campaigns:create
    const createCampaignLink = screen.getByRole('link', { name: /create campaign/i });
    expect(createCampaignLink).toHaveAttribute('href', '/campaigns?create=1');

    // Recent Activities -> Campaigns tab shows real campaign event without fake call numbers
    const activitySection = screen.getByText('Recent Activities').closest('section');
    await user.click(within(activitySection).getByRole('button', { name: 'Campaigns' }));
    expect(within(activitySection).getByText('CAMPAIGN_ACTIVATED')).toBeInTheDocument();

    // Call KPIs stay unavailable ('—')
    const kpiSection = screen.getByRole('region', { name: /key performance indicators/i });
    expect(within(kpiSection).getAllByText('—')).toHaveLength(6);
  });

  it('handles empty live Campaign Overview safely and blocks Create Campaign link when campaigns:create is missing', async () => {
    const adminWithoutCampaignCreate = {
      ...ADMIN_USER,
      permissions: [...ADMIN_USER.permissions, 'campaigns:read'],
    };

    const emptyCampaignPayload = buildOverviewPayload({
      moduleAvailability: {
        auth: true,
        leads: true,
        campaigns: true,
        aiAgents: false,
        calls: false,
      },
      campaignOverview: {
        available: true,
        requiredModule: 'Campaign Management',
        summary: { totalCampaigns: 0, draft: 0, active: 0, paused: 0, completed: 0, cancelled: 0 },
        items: [],
      },
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: adminWithoutCampaignCreate } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') return { data: emptyCampaignPayload };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await screen.findByText(/no campaigns in this range/i);
    const overviewSection = screen.getByText('Campaign Overview').closest('section');
    expect(within(overviewSection).getByText(/no campaigns in this range/i)).toBeInTheDocument();

    expect(screen.queryByRole('link', { name: /create campaign/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create campaign/i })).toBeInTheDocument();
  });

  it('renders live AI Agent & Knowledge overview metrics, Recent AI Agent activities, and Manage AI Agent quick action while keeping Calls unavailable', async () => {
    const user = userEvent.setup();
    const adminWithAgents = {
      ...ADMIN_USER,
      permissions: [...ADMIN_USER.permissions, 'agents:read', 'agents:create'],
    };

    const aiPayload = buildOverviewPayload({
      moduleAvailability: {
        auth: true,
        leads: true,
        campaigns: true,
        aiAgents: true,
        calls: false,
      },
      aiAgentOverview: {
        available: true,
        requiredModule: 'AI Agent Management',
        summary: {
          totalAgents: 6,
          active: 2,
          inactive: 1,
          draft: 2,
          archived: 1,
          unsyncedPending: 1,
        },
        knowledgeSummary: {
          available: true,
          totalSeries: 4,
          totalVersions: 9,
          approved: 5,
          draft: 1,
          archived: 3,
        },
      },
      recentActivities: {
        ...buildOverviewPayload().recentActivities,
        aiAgents: [
          {
            _id: 'agent-evt-1',
            action: 'AGENT_ACTIVATED',
            status: 'success',
            actorEmail: 'admin@wegrow.local',
            actorRole: 'admin',
            resourceType: 'ai_agent',
            createdAt: '2026-12-12T08:00:00.000Z',
          },
        ],
      },
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: adminWithAgents } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/dashboard/overview') return { data: aiPayload };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await screen.findByText('AI Agents (6)');
    const aiSection = screen.getByRole('region', {
      name: /ai agents and knowledge overview/i,
    });
    expect(aiSection).toHaveTextContent('AI Agents (6)');
    expect(aiSection).toHaveTextContent('Total Agents6');
    expect(aiSection).toHaveTextContent('Active2');
    expect(aiSection).toHaveTextContent('Inactive1');
    expect(aiSection).toHaveTextContent('Draft2');
    expect(aiSection).toHaveTextContent('Archived1');
    expect(aiSection).toHaveTextContent('Unsynced1');

    expect(aiSection).toHaveTextContent('Knowledge Base (9 Versions)');
    expect(aiSection).toHaveTextContent('Series4');
    expect(aiSection).toHaveTextContent('Versions9');
    expect(aiSection).toHaveTextContent('Approved5');
    expect(aiSection).toHaveTextContent('Draft1');
    expect(aiSection).toHaveTextContent('Archived3');

    const manageAgentLink = screen.getByRole('link', { name: /manage ai agent/i });
    expect(manageAgentLink).toHaveAttribute('href', '/agents');

    const activitySection = screen.getByText('Recent Activities').closest('section');
    await user.click(within(activitySection).getByRole('button', { name: 'AI Agents' }));
    expect(within(activitySection).getByText('AGENT_ACTIVATED')).toBeInTheDocument();

    // Call KPIs stay unavailable ('—')
    const kpiSection = screen.getByRole('region', { name: /key performance indicators/i });
    expect(within(kpiSection).getAllByText('—')).toHaveLength(6);
  });
});
