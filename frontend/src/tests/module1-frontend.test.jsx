import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken, getCsrfTokenValue } from '../services/api';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

const ADMIN_USER = {
  _id: 'admin-1',
  name: 'WeGrow Admin',
  email: 'admin@wegrow.local',
  role: 'admin',
  permissions: ['users:read', 'users:create', 'users:update', 'audit_logs:read'],
  isActive: true,
  lastLoginAt: '2026-12-09T09:00:00.000Z',
};

const STAFF_USER = {
  _id: 'staff-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read'],
  isActive: true,
  lastLoginAt: '2026-12-09T09:30:00.000Z',
};

function renderAt(initialRoute = '/login') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 1 Frontend Authentication, RBAC, Users, and Audit Logs', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('redirects unauthenticated users from protected routes to /login', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        const err = new Error('Unauthorized');
        err.response = { status: 401, data: { message: 'Authentication required.' } };
        throw err;
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'anon-csrf-token' } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/users');

    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
  });

  it('handles Admin login, fetches CSRF token before login, does not store JWT in storage, and supports logout', async () => {
    const user = userEvent.setup();
    const callOrder = [];

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      callOrder.push(`GET ${url}`);
      if (url === '/auth/me') {
        const err = new Error('Unauthorized');
        err.response = { status: 401, data: { message: 'Authentication required.' } };
        throw err;
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'pre-login-csrf' } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url) => {
      callOrder.push(`POST ${url}`);
      if (url === '/auth/login') {
        return {
          data: {
            message: 'Login successful.',
            user: ADMIN_USER,
            csrfToken: 'post-login-csrf',
          },
        };
      }
      if (url === '/auth/logout') {
        return { data: { message: 'Logged out successfully.' } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/login');

    const emailInput = await screen.findByLabelText(/email address/i);
    const passInput = screen.getByLabelText(/^passphrase$/i);

    // Show/hide password toggle works
    expect(passInput).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: /show password/i }));
    expect(passInput).toHaveAttribute('type', 'text');

    await user.type(emailInput, 'admin@wegrow.local');
    await user.type(passInput, 'tamil nadu sunrise campus');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByText(/welcome, wegrow admin/i)).toBeInTheDocument();
    const sidebarNav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(sidebarNav).getByRole('link', { name: /user management/i })).toBeInTheDocument();
    expect(within(sidebarNav).getByRole('link', { name: /audit logs/i })).toBeInTheDocument();

    // CSRF fetched before login, rotated CSRF stored in memory only (zero web storage)
    expect(callOrder.indexOf('GET /auth/csrf-token')).toBeLessThan(
      callOrder.indexOf('POST /auth/login')
    );
    expect(getCsrfTokenValue()).toBe('post-login-csrf');
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    // Logout clears session and returns to /login
    await user.click(screen.getByRole('button', { name: /sign out/i }));
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(postSpy).toHaveBeenCalledWith('/auth/logout');
  });

  it('displays invalid credentials error on failed login', async () => {
    const user = userEvent.setup();

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        const err = new Error('Unauthorized');
        err.response = { status: 401 };
        throw err;
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'anon-csrf' } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    vi.spyOn(api, 'post').mockImplementation(async (url) => {
      if (url === '/auth/login') {
        const err = new Error('Unauthorized');
        err.response = { status: 401, data: { message: 'Invalid email or password.' } };
        throw err;
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/login');

    await user.type(await screen.findByLabelText(/email address/i), 'admin@wegrow.local');
    await user.type(screen.getByLabelText(/^passphrase$/i), 'wrong passphrase here');
    await user.click(screen.getByRole('button', { name: /^sign in$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password.');
  });

  it('restores session on page refresh and blocks Staff from Admin-only routes', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        return { data: { user: STAFF_USER } };
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'refreshed-staff-csrf' } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    // Staff visiting /home sees workspace without Admin navigation links
    const { unmount } = renderAt('/home');
    expect(await screen.findByText(/welcome, priya staff/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /user management/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /audit logs/i })).not.toBeInTheDocument();
    unmount();

    // Staff visiting Admin-only /users directly gets redirected to /unauthorized
    renderAt('/users');
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
  });

  it('supports Admin User Management (search, create, edit, deactivate with confirm) and handles expired 401 session', async () => {
    const user = userEvent.setup();
    let staffList = [STAFF_USER];
    let triggerExpiredSession = false;

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') {
        return { data: { user: ADMIN_USER } };
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'admin-csrf' } };
      }
      if (url === '/users') {
        if (triggerExpiredSession) {
          const err = new Error('Expired');
          err.response = { status: 401, data: { message: 'Session expired.' } };
          // Simulate axios response interceptor behavior
          const interceptor = api.interceptors.response.handlers[0];
          return interceptor.rejected(err);
        }
        const search = (config?.params?.search || '').toLowerCase();
        const filtered = search
          ? staffList.filter(
              (u) =>
                u.name.toLowerCase().includes(search) || u.email.toLowerCase().includes(search)
            )
          : staffList;
        return {
          data: {
            items: filtered,
            pagination: { page: 1, limit: 10, total: filtered.length, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url, body) => {
      if (url === '/users') {
        const created = {
          _id: 'staff-2',
          name: body.name,
          email: body.email,
          role: 'staff',
          permissions: body.permissions,
          isActive: true,
          lastLoginAt: null,
        };
        staffList = [created, ...staffList];
        return { data: { message: 'User created successfully.', user: created } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const patchSpy = vi.spyOn(api, 'patch').mockImplementation(async (url, body) => {
      const id = url.split('/').pop();
      staffList = staffList.map((u) => (u._id === id ? { ...u, ...body } : u));
      const updated = staffList.find((u) => u._id === id);
      return { data: { message: 'User updated successfully.', user: updated } };
    });

    renderAt('/users');

    expect(await screen.findByText('Priya Staff')).toBeInTheDocument();

    // Create new Staff account
    await user.click(screen.getByRole('button', { name: /create staff/i }));
    const createDialog = await screen.findByRole('dialog');
    await user.type(within(createDialog).getByLabelText(/full name/i), 'Arun Counselor');
    await user.type(within(createDialog).getByLabelText(/email address/i), 'arun@wegrow.local');
    await user.type(
      within(createDialog).getByLabelText(/initial passphrase/i),
      'chennai green campus breeze'
    );
    await user.click(within(createDialog).getByRole('button', { name: /^create staff$/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/users',
        expect.objectContaining({
          name: 'Arun Counselor',
          email: 'arun@wegrow.local',
          role: 'staff',
        })
      );
    });
    expect(await screen.findByText('Arun Counselor')).toBeInTheDocument();

    // Edit Staff details
    const editButtons = screen.getAllByRole('button', { name: /^edit$/i });
    await user.click(editButtons[0]);
    const editDialog = await screen.findByRole('dialog');
    const editNameInput = within(editDialog).getByLabelText(/full name/i);
    await user.clear(editNameInput);
    await user.type(editNameInput, 'Arun Senior Counselor');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        '/users/staff-2',
        expect.objectContaining({ name: 'Arun Senior Counselor' })
      );
    });

    // Deactivate with confirmation dialog
    const deactivateButtons = screen.getAllByRole('button', { name: /deactivate/i });
    await user.click(deactivateButtons[0]);
    const confirmDialog = await screen.findByRole('dialog');
    await user.click(within(confirmDialog).getByRole('button', { name: /^deactivate$/i }));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith('/users/staff-2', { isActive: false });
    });

    // Simulate expired session on next /users request -> redirects to /login with notice
    triggerExpiredSession = true;
    await user.type(screen.getByLabelText(/search users/i), 'Priya');
    await user.click(screen.getByRole('button', { name: /^search$/i }));

    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(
      screen.getByText(/your session has expired or been revoked/i)
    ).toBeInTheDocument();
  });

  it('filters Admin Audit Logs by action, status, and actorEmail', async () => {
    const user = userEvent.setup();
    const auditRequests = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') {
        return { data: { user: ADMIN_USER } };
      }
      if (url === '/auth/csrf-token') {
        return { data: { csrfToken: 'admin-csrf' } };
      }
      if (url === '/audit-logs') {
        auditRequests.push(config?.params || {});
        return {
          data: {
            items: [
              {
                _id: 'log-1',
                createdAt: '2026-12-09T10:00:00.000Z',
                action: 'LOGIN_FAILED',
                status: 'failure',
                actorEmail: 'staff1@wegrow.local',
                actorRole: 'staff',
                resourceType: 'auth',
                details: { reason: 'invalid_password' },
              },
            ],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/audit-logs');

    expect(await screen.findByText('staff1@wegrow.local')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText(/^action$/i), 'LOGIN_FAILED');
    await user.selectOptions(screen.getByLabelText(/^status$/i), 'failure');
    await user.type(screen.getByLabelText(/actor email/i), 'staff1@wegrow.local');
    await user.click(screen.getByRole('button', { name: /apply/i }));

    await waitFor(() => {
      const lastParams = auditRequests[auditRequests.length - 1];
      expect(lastParams).toEqual({
        page: 1,
        limit: 20,
        action: 'LOGIN_FAILED',
        status: 'failure',
        actorEmail: 'staff1@wegrow.local',
      });
    });
  });

  it('keeps Admin Sign out pinned in a scrollable sidebar and supports Staff Sign out and error recovery', async () => {
    const user = userEvent.setup();
    const FULL_ADMIN = {
      ...ADMIN_USER,
      permissions: [
        'dashboard:read',
        'leads:read',
        'leads:import',
        'campaigns:read',
        'calls:read',
        'reports:read',
        'agents:read',
        'knowledge:read',
        'users:read',
        'audit_logs:read',
      ],
    };

    let currentSessionUser = FULL_ADMIN;
    let csrfCalls = 0;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        if (!currentSessionUser) {
          const err = new Error('Unauthorized');
          err.response = { status: 401, data: { message: 'Authentication required.' } };
          throw err;
        }
        return { data: { user: currentSessionUser } };
      }
      if (url === '/auth/csrf-token') {
        csrfCalls += 1;
        return { data: { csrfToken: `csrf-token-${csrfCalls}` } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    let failNextLogout = true;
    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url) => {
      if (url === '/auth/logout') {
        if (failNextLogout) {
          const err = new Error('Server error');
          err.response = { status: 500, data: { message: 'Logout service temporarily unavailable.' } };
          throw err;
        }
        currentSessionUser = null;
        return { data: { message: 'Logged out successfully.' } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    // 1. Admin with all 11 navigation links has scrollable nav + pinned Sign out footer
    const { unmount } = renderAt('/home');
    expect(await screen.findByText(/welcome, wegrow admin/i)).toBeInTheDocument();

    const adminNav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(adminNav.className).toContain('overflow-y-auto');
    expect(adminNav.className).toContain('min-h-0');

    const adminSignOutBtn = screen.getByRole('button', { name: /sign out/i });
    expect(adminSignOutBtn).toBeVisible();
    expect(adminSignOutBtn.parentElement?.className).toContain('shrink-0');

    // Failed backend logout keeps Admin authenticated and displays alert instead of redirecting
    await user.click(adminSignOutBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Logout service temporarily unavailable.'
    );
    expect(screen.getByText(/welcome, wegrow admin/i)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /sign in/i })).not.toBeInTheDocument();
    expect(getCsrfTokenValue()).toBe('csrf-token-1');

    // Retrying after recovery completes logout cleanly
    failNextLogout = false;
    await user.click(screen.getByRole('button', { name: /sign out/i }));
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    expect(postSpy).toHaveBeenCalledWith('/auth/logout');
    unmount();

    // 2. Staff user can sign out cleanly from the sidebar
    currentSessionUser = STAFF_USER;
    renderAt('/home');
    expect(await screen.findByText(/welcome, priya staff/i)).toBeInTheDocument();
    const staffSignOutBtn = screen.getByRole('button', { name: /sign out/i });
    await user.click(staffSignOutBtn);
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
  });
});
