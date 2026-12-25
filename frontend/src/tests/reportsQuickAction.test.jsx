import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

function renderAt(initialRoute = '/dashboard') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

const OVERVIEW_MOCK = {
  generatedAt: '2026-12-23T10:00:00.000Z',
  range: '7d',
  moduleAvailability: {
    auth: true,
    leads: true,
    campaigns: true,
    aiAgents: true,
    calls: true,
  },
  kpis: {
    totalLeads: { available: true, value: 0 },
    totalCalls: { available: true, value: 0 },
    connectedCalls: { available: true, value: 0 },
    interestedStudents: { available: true, value: 0 },
    convertedAdmissions: { available: true, value: 0 },
    pendingFollowUps: { available: true, value: 0 },
  },
  callAnalytics: { available: true, callsByDay: [], outcomes: [], avgDurationSec: null },
  leadAnalytics: { available: true, byStatus: [], bySource: [], byCourse: [], conversionSummary: { totalLeads: 0 } },
  campaignOverview: { available: true, summary: { totalCampaigns: 0 }, items: [] },
  aiAgentOverview: { available: true, summary: {}, knowledgeSummary: {} },
  recentActivities: { securityEvents: [], calls: [], leads: [], campaigns: [], aiAgents: [] },
  teamSummary: { totalUsers: 1, activeUsers: 1, activeAdmins: 1, activeStaff: 0, inactiveUsers: 0 },
  securitySummary: { loginSuccessCount: 1, loginFailedCount: 0, accessDeniedCount: 0, totalEventsInRange: 1 },
};

describe('Module 9 Phase 3B View Reports Quick Action', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('shows View Reports link to Admin with reports:read and navigates to /reports placeholder', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        return {
          data: {
            user: {
              _id: 'admin-1',
              name: 'Reports Admin',
              email: 'admin@wegrow.local',
              role: 'admin',
              permissions: ['dashboard:read', 'reports:read'],
              isActive: true,
            },
          },
        };
      }
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-1' } };
      if (url === '/dashboard/overview') return { data: OVERVIEW_MOCK };
      if (url === '/reports/overview') {
        return {
          data: {
            generatedAt: '2026-12-23T10:00:00.000Z',
            isSimulatedOnly: true,
            filters: { range: '7d', includeSimulated: true },
            summary: {},
            callsByDay: [],
            outcomeBreakdown: { buckets: [], byTelephonyState: [] },
            languageBreakdown: [],
            handoverOptOutStats: {},
            followUpBreakdown: [],
            campaignComparison: [],
            agentComparison: [],
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    const link = await screen.findByRole('link', { name: /view reports/i });
    expect(link).toHaveAttribute('href', '/reports');

    await user.click(link);
    expect(
      await screen.findByRole('heading', { name: /reports & analytics/i })
    ).toBeInTheDocument();
  });

  it('hides View Reports from Admin lacking reports:read and blocks direct /reports route', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        return {
          data: {
            user: {
              _id: 'admin-restricted',
              name: 'Restricted Admin',
              email: 'restricted@wegrow.local',
              role: 'admin',
              permissions: ['dashboard:read', 'users:read'],
              isActive: true,
            },
          },
        };
      }
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-2' } };
      if (url === '/dashboard/overview') return { data: OVERVIEW_MOCK };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/dashboard');

    await screen.findByRole('heading', { name: /admin dashboard/i });
    expect(screen.queryByRole('link', { name: /view reports/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /view reports/i })).not.toBeInTheDocument();

    renderAt('/reports');
    expect(await screen.findByText(/access restricted|unauthorized/i)).toBeInTheDocument();
  });

  it('never exposes View Reports or /reports to Staff users', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        return {
          data: {
            user: {
              _id: 'staff-1',
              name: 'Staff User',
              email: 'staff@wegrow.local',
              role: 'staff',
              permissions: ['dashboard:read', 'calls:read'],
              isActive: true,
            },
          },
        };
      }
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-3' } };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/reports');
    expect(await screen.findByText(/access restricted|unauthorized/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /view reports/i })).not.toBeInTheDocument();
  });
});
