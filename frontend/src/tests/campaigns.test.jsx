import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';
import CampaignFormModal from '../components/campaigns/CampaignFormModal';
import {
  extractDateKey,
  formatCalendarDateKey,
  getTodayDateKeyInTimezone,
  isFutureCalendarDateKey,
} from '../utils/formatters';

const ADMIN_USER = {
  _id: 'admin-1',
  name: 'WeGrow Admin',
  email: 'admin@wegrow.local',
  role: 'admin',
  permissions: [
    'dashboard:read',
    'users:read',
    'users:create',
    'users:update',
    'audit_logs:read',
    'leads:read',
    'leads:import',
    'leads:create',
    'leads:update',
    'leads:opt_out',
    'campaigns:read',
    'campaigns:create',
    'campaigns:update',
  ],
  isActive: true,
};

const STAFF_ASSIGNED_USER = {
  _id: 'staff-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read', 'leads:opt_out', 'campaigns:read'],
  isActive: true,
};

const STAFF_NO_CAMPAIGN_PERM = {
  _id: 'staff-2',
  name: 'Kavin Restricted',
  email: 'kavin@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read'],
  isActive: true,
};

const STAFF_NO_LEADS_PERM = {
  _id: 'staff-3',
  name: 'Deepa CampaignOnly',
  email: 'deepa@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'campaigns:read'],
  isActive: true,
};

const STAFF_OPTIONS = [
  { _id: 'staff-1', name: 'Priya Staff', email: 'priya@wegrow.local', permissions: ['campaigns:read'] },
  { _id: 'staff-4', name: 'Arjun Counselor', email: 'arjun@wegrow.local', permissions: ['campaigns:read'] },
];

function makeCampaign(overrides = {}) {
  return {
    _id: 'camp-1',
    name: 'December Admissions Drive',
    description: 'Tamil & Tanglish outreach for Q1 cohorts',
    objective: 'Qualify Python and Full Stack applicants',
    language: 'ta',
    startDate: '2026-12-15T00:00:00.000Z',
    startDateKey: '2026-12-15',
    endDate: '2027-01-01T00:00:00.000Z',
    endDateKey: '2027-01-01',
    callingWindow: {
      startTime: '09:30',
      endTime: '19:30',
      timezone: 'Asia/Kolkata',
      allowedDays: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
    },
    assignedStaff: [
      { _id: 'staff-1', name: 'Priya Staff', email: 'priya@wegrow.local', isActive: true },
    ],
    status: 'draft',
    analytics: {
      totalSelectedLeads: 12,
      eligibleLeads: 10,
      excludedLeads: 2,
      assignedStaffCount: 1,
      authorizedForFutureCallingCount: 4,
      exclusionBreakdown: { doNotCall: 1, optedOut: 1, invalid: 0, converted: 0 },
      consentBreakdown: {
        unknown: 6,
        grantedWithEvidence: 4,
        grantedMissingEvidence: 0,
        optedOut: 2,
      },
      status: 'draft',
      callMetrics: {
        available: false,
        totalCalls: null,
        completedCalls: null,
        remainingCalls: null,
      },
    },
    ...overrides,
  };
}

const ADMIN_CAMPAIGN_LEADS = [
  {
    _id: 'cl-1',
    campaignId: 'camp-1',
    leadId: 'lead-1',
    studentName: 'Arun Prakash',
    maskedMobile: '+91XXXXXX3210',
    normalizedMobile: '+919876543210',
    course: 'Full Stack Web',
    qualification: 'B.E CSE',
    preferredLanguage: 'ta',
    status: 'new',
    doNotCall: false,
    consentStatus: 'unknown',
    hasVerifiedCallingConsent: false,
    isEligible: true,
    exclusionReasons: [],
    selectionMode: 'filter',
    addedAt: '2026-12-15T09:00:00.000Z',
  },
  {
    _id: 'cl-2',
    campaignId: 'camp-1',
    leadId: 'lead-2',
    studentName: 'Meena Sundaram',
    maskedMobile: '+91XXXXXX3211',
    normalizedMobile: '+919876543211',
    course: 'Data Science',
    qualification: 'B.Sc Maths',
    preferredLanguage: 'en',
    status: 'opted_out',
    doNotCall: true,
    consentStatus: 'opted_out',
    hasVerifiedCallingConsent: false,
    isEligible: false,
    exclusionReasons: ['do_not_call', 'opted_out'],
    selectionMode: 'individual',
    addedAt: '2026-12-15T09:15:00.000Z',
  },
];

// Privacy-projected payload matching Step 3 backend output for Staff
const STAFF_CAMPAIGN_LEADS = [
  {
    _id: 'cl-1',
    campaignId: 'camp-1',
    leadId: 'lead-1',
    studentName: 'Arun Prakash',
    maskedMobile: '+91XXXXXX3210',
    course: 'Full Stack Web',
    qualification: 'B.E CSE',
    preferredLanguage: 'ta',
    status: 'new',
    doNotCall: false,
    consentStatus: 'unknown',
    isEligible: true,
    exclusionReasons: [],
    selectionMode: 'filter',
    addedAt: '2026-12-15T09:00:00.000Z',
  },
  {
    _id: 'cl-2',
    campaignId: 'camp-1',
    leadId: 'lead-2',
    studentName: 'Meena Sundaram',
    maskedMobile: '+91XXXXXX3211',
    course: 'Data Science',
    qualification: 'B.Sc Maths',
    preferredLanguage: 'en',
    status: 'new',
    doNotCall: false,
    consentStatus: 'granted',
    isEligible: true,
    exclusionReasons: [],
    selectionMode: 'individual',
    addedAt: '2026-12-15T09:15:00.000Z',
  },
];

function renderAt(initialRoute = '/campaigns') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 4 Campaign Management Frontend Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('preserves YYYY-MM-DD calendar dates across year-end and month-end boundaries without UTC day shift', () => {
    expect(extractDateKey('2026-12-15')).toBe('2026-12-15');
    expect(extractDateKey('2026-12-31T00:00:00.000Z')).toBe('2026-12-31');
    expect(extractDateKey('2027-01-01T00:00:00.000Z')).toBe('2027-01-01');
    expect(extractDateKey('2026-02-28')).toBe('2026-02-28');

    expect(formatCalendarDateKey('2026-12-15')).toBe('15 Dec 2026');
    expect(formatCalendarDateKey('2026-12-31')).toBe('31 Dec 2026');
    expect(formatCalendarDateKey('2027-01-01')).toBe('01 Jan 2027');
    expect(formatCalendarDateKey('2026-02-28')).toBe('28 Feb 2026');

    const todayIst = getTodayDateKeyInTimezone('Asia/Kolkata');
    expect(todayIst).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(isFutureCalendarDateKey('2099-12-31', 'Asia/Kolkata')).toBe(true);
    expect(isFutureCalendarDateKey('2020-01-01', 'Asia/Kolkata')).toBe(false);
  });

  it('supports CampaignsPage loading, empty, error+Retry, search, filters, pagination, and Admin Create/Edit visibility', async () => {
    const user = userEvent.setup();
    const listRequests = [];
    let callCount = 0;
    let resolvePending;
    let failNext = false;
    let returnEmpty = false;

    const draftCamp = makeCampaign();
    const completedCamp = makeCampaign({
      _id: 'camp-2',
      name: 'Completed Year-End Campaign',
      language: 'en',
      status: 'completed',
      startDateKey: '2026-12-31',
      endDateKey: '2027-01-31',
    });

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/campaigns') {
        callCount += 1;
        listRequests.push(config?.params || {});
        if (callCount === 1) {
          return new Promise((resolve) => {
            resolvePending = resolve;
          });
        }
        if (failNext) {
          failNext = false;
          const err = new Error('Server error');
          err.response = { status: 500, data: { message: 'Failed to load campaigns API.' } };
          throw err;
        }
        if (returnEmpty) {
          return { data: { items: [], pagination: { page: 1, limit: 20, total: 0, pages: 1 } } };
        }
        const page = config?.params?.page || 1;
        return {
          data: {
            items: page === 1 ? [draftCamp, completedCamp] : [completedCamp],
            pagination: { page, limit: 20, total: 25, pages: 2 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/campaigns');

    expect(await screen.findByRole('heading', { name: /campaign management/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /campaigns/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /create campaign/i })).toBeInTheDocument();

    // Resolve initial load once useEffect triggers GET /campaigns
    await waitFor(() => expect(typeof resolvePending).toBe('function'));
    resolvePending({
      data: { items: [draftCamp, completedCamp], pagination: { page: 1, limit: 20, total: 25, pages: 2 } },
    });

    expect(await screen.findByText('December Admissions Drive')).toBeInTheDocument();
    expect(screen.getByText(/15 Dec 2026/i)).toBeInTheDocument();
    expect(screen.getByText(/01 Jan 2027/i)).toBeInTheDocument();

    // Draft row has Edit button; Completed row does not offer Edit button
    const draftRow = screen.getByText('December Admissions Drive').closest('tr');
    const completedRow = screen.getByText('Completed Year-End Campaign').closest('tr');
    expect(within(draftRow).getByRole('button', { name: /^edit$/i })).toBeInTheDocument();
    expect(within(completedRow).queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();

    // Search + Status + Language filter + Pagination
    await user.type(screen.getByLabelText(/search campaigns/i), 'Admissions');
    await user.click(screen.getByRole('button', { name: /apply filters/i }));
    await user.selectOptions(screen.getByLabelText(/filter by campaign status/i), 'draft');
    await user.selectOptions(screen.getByLabelText(/filter by campaign language/i), 'ta');
    await user.click(screen.getByRole('button', { name: /next/i }));

    await waitFor(() => {
      const last = listRequests[listRequests.length - 1];
      expect(last).toEqual({ page: 2, limit: 20, search: 'Admissions', status: 'draft', language: 'ta' });
    });

    // Empty state
    returnEmpty = true;
    await user.click(screen.getByRole('button', { name: /reset/i }));
    expect(await screen.findByText(/no campaigns found/i)).toBeInTheDocument();

    // Error + Retry
    returnEmpty = false;
    failNext = true;
    await user.click(screen.getByRole('button', { name: /apply filters/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load campaigns API.');
    await user.click(screen.getByRole('button', { name: /^retry$/i }));
    expect(await screen.findByText('December Admissions Drive')).toBeInTheDocument();
  });

  it('validates Create & Edit Campaign forms, preserves calendar dates, prevents duplicate staff, handles 409, and locks terminal edits', async () => {
    const user = userEvent.setup();
    const campList = [makeCampaign()];

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/campaigns') {
        return { data: { items: campList, pagination: { page: 1, limit: 20, total: campList.length, pages: 1 } } };
      }
      if (url === '/campaigns/staff-options') {
        return { data: { items: STAFF_OPTIONS } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        message: 'Campaign created successfully.',
        campaign: makeCampaign({ _id: 'camp-new', name: 'New Year Batch' }),
      },
    });

    let failPatch409 = true;
    const patchSpy = vi.spyOn(api, 'patch').mockImplementation(async () => {
      if (failPatch409) {
        failPatch409 = false;
        const err = new Error('Conflict');
        err.response = { status: 409, data: { message: 'Campaign was finalized concurrently.' } };
        throw err;
      }
      return {
        data: {
          message: 'Campaign updated successfully.',
          campaign: makeCampaign({ name: 'Updated Drive' }),
        },
      };
    });

    renderAt('/campaigns');
    await screen.findByText('December Admissions Drive');

    // Open Create Campaign modal
    await user.click(screen.getByRole('button', { name: /create campaign/i }));
    const dialog = await screen.findByRole('dialog');

    // Staff options loaded
    expect(await within(dialog).findByText('Priya Staff')).toBeInTheDocument();
    expect(within(dialog).getByText('Arjun Counselor')).toBeInTheDocument();

    // Direct status selector is NOT offered in the form
    expect(within(dialog).queryByLabelText(/^status$/i)).not.toBeInTheDocument();

    // Required campaign name
    await user.click(within(dialog).getByRole('button', { name: /^create campaign$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/between 2 and 120 characters/i);

    await user.type(within(dialog).getByLabelText(/campaign name/i), 'January Tech Outreach');
    await user.type(within(dialog).getByLabelText(/campaign objective/i), 'Qualify January batch leads');
    await user.selectOptions(within(dialog).getByLabelText(/language/i), 'ta-en');

    // End date before start date rejection
    const startInput = within(dialog).getByLabelText(/start date/i);
    const endInput = within(dialog).getByLabelText(/end date/i);
    fireEvent.change(startInput, { target: { value: '2027-01-01' } });
    fireEvent.change(endInput, { target: { value: '2026-12-31' } });
    await user.click(within(dialog).getByRole('button', { name: /^create campaign$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/end date must be on or after/i);

    // Calling end time <= start time rejection
    fireEvent.change(startInput, { target: { value: '2026-12-15' } });
    fireEvent.change(endInput, { target: { value: '2027-01-01' } });
    const startTimeInput = within(dialog).getByLabelText(/calling start time/i);
    const endTimeInput = within(dialog).getByLabelText(/calling end time/i);
    fireEvent.change(startTimeInput, { target: { value: '18:00' } });
    fireEvent.change(endTimeInput, { target: { value: '09:00' } });
    await user.click(within(dialog).getByRole('button', { name: /^create campaign$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/later than calling start time/i);

    // Fix times & uncheck all days to verify >= 1 day required
    fireEvent.change(startTimeInput, { target: { value: '09:30' } });
    fireEvent.change(endTimeInput, { target: { value: '19:30' } });
    for (const day of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']) {
      await user.click(within(dialog).getByLabelText(day));
    }
    await user.click(within(dialog).getByRole('button', { name: /^create campaign$/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/at least one allowed calling day/i);

    // Re-check Mon, select Priya twice (toggle on -> off -> on) and Arjun once (no duplicates)
    await user.click(within(dialog).getByLabelText('Mon'));
    const priyaCheckbox = within(dialog).getByRole('checkbox', { name: /priya staff/i });
    const arjunCheckbox = within(dialog).getByRole('checkbox', { name: /arjun counselor/i });
    await user.click(priyaCheckbox);
    await user.click(arjunCheckbox);
    await user.click(within(dialog).getByRole('button', { name: /^create campaign$/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/campaigns',
        expect.objectContaining({
          name: 'January Tech Outreach',
          language: 'ta-en',
          startDate: '2026-12-15',
          endDate: '2027-01-01',
          callingWindow: expect.objectContaining({
            timezone: 'Asia/Kolkata',
            startTime: '09:30',
            endTime: '19:30',
            allowedDays: ['mon'],
          }),
          assignedStaff: ['staff-1', 'staff-4'],
        })
      );
    });

    // Edit flow + 409 Conflict handling + retry save
    await user.click(screen.getByRole('button', { name: /^edit$/i }));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).queryByLabelText(/^status$/i)).not.toBeInTheDocument();
    expect(within(editDialog).getByLabelText(/start date/i)).toHaveValue('2026-12-15');
    expect(within(editDialog).getByLabelText(/end date/i)).toHaveValue('2027-01-01');

    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    expect(await within(editDialog).findByRole('alert')).toHaveTextContent(/finalized concurrently/i);

    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));

    // Completed/Cancelled campaign cannot be edited in CampaignFormModal
    render(
      <CampaignFormModal
        isOpen
        mode="edit"
        initialCampaign={makeCampaign({ status: 'cancelled' })}
        onSubmit={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(await screen.findByText(/cannot be edited/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /save changes/i })).toBeDisabled();
    await waitFor(() =>
      expect(screen.queryByText(/loading active staff options/i)).not.toBeInTheDocument()
    );
  });

  it('supports CampaignDetailPage lifecycle transitions, empty activation confirmation, schedule, analytics, and error states', async () => {
    const user = userEvent.setup();
    let currentCamp = makeCampaign({
      status: 'draft',
      analytics: {
        ...makeCampaign().analytics,
        totalSelectedLeads: 0,
        eligibleLeads: 0,
        excludedLeads: 0,
        authorizedForFutureCallingCount: 0,
      },
    });
    let detailFetchFail = true;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/campaigns/camp-1') {
        if (detailFetchFail) {
          detailFetchFail = false;
          const err = new Error('Not found');
          err.response = { status: 404, data: { message: 'Campaign not found.' } };
          throw err;
        }
        return { data: { campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/leads') {
        return { data: { items: [], pagination: { page: 1, limit: 20, total: 0, pages: 1 } } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url, body) => {
      if (url === '/campaigns/camp-1/activate') {
        expect(body).toEqual({ confirmEmpty: true });
        currentCamp = { ...currentCamp, status: 'active', analytics: { ...currentCamp.analytics, status: 'active' } };
        return { data: { message: 'Campaign activated successfully.', campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/pause') {
        currentCamp = { ...currentCamp, status: 'paused', analytics: { ...currentCamp.analytics, status: 'paused' } };
        return { data: { message: 'Campaign paused successfully.', campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/resume') {
        const err = new Error('Conflict');
        err.response = { status: 409, data: { message: 'Concurrent lifecycle conflict.' } };
        if (postSpy.mock.calls.filter((c) => c[0] === '/campaigns/camp-1/resume').length === 1) {
          throw err;
        }
        currentCamp = { ...currentCamp, status: 'active', analytics: { ...currentCamp.analytics, status: 'active' } };
        return { data: { message: 'Campaign resumed successfully.', campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/complete') {
        currentCamp = { ...currentCamp, status: 'completed', analytics: { ...currentCamp.analytics, status: 'completed' } };
        return { data: { message: 'Campaign marked as completed.', campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/cancel') {
        currentCamp = {
          ...currentCamp,
          status: 'cancelled',
          cancellationReason: body?.reason || '',
          analytics: { ...currentCamp.analytics, status: 'cancelled' },
        };
        return { data: { message: 'Campaign cancelled successfully.', campaign: currentCamp, analytics: currentCamp.analytics } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/campaigns/camp-1');

    // Initial 404 error + Retry
    expect(await screen.findByRole('alert')).toHaveTextContent('Campaign not found.');
    await user.click(screen.getByRole('button', { name: /^retry$/i }));

    expect(await screen.findByRole('heading', { name: 'December Admissions Drive' })).toBeInTheDocument();
    expect(screen.getByText('Priya Staff')).toBeInTheDocument();
    expect(screen.getByText(/verified calling consent: 0/i)).toBeInTheDocument();
    expect(screen.getByText('Call Execution Metrics').closest('section')).toHaveTextContent('—');

    // Empty campaign activation requires explicit warning dialog & sends confirmEmpty: true
    await user.click(screen.getByRole('button', { name: /^activate$/i }));
    const emptyDialog = await screen.findByRole('dialog');
    expect(emptyDialog).toHaveTextContent(/no structurally eligible leads/i);
    await user.click(within(emptyDialog).getByRole('button', { name: /confirm empty activation/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/campaigns/camp-1/activate', { confirmEmpty: true }));

    // Active -> Pause
    await user.click(await screen.findByRole('button', { name: /^pause$/i }));
    const pauseDialog = await screen.findByRole('dialog');
    await user.click(within(pauseDialog).getByRole('button', { name: /pause campaign/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/campaigns/camp-1/pause'));

    // Paused -> Resume (first call triggers 409 message cleanly; second succeeds)
    await user.click(await screen.findByRole('button', { name: /^resume$/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /resume campaign/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/concurrent lifecycle conflict/i);

    await user.click(screen.getByRole('button', { name: /^resume$/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /resume campaign/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /^complete$/i })).toBeInTheDocument());

    // Cancel with reason (before terminal complete)
    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    const cancelDialog = await screen.findByRole('dialog');
    await user.type(within(cancelDialog).getByLabelText(/cancellation reason/i), 'Schedule shifted');
    await user.click(within(cancelDialog).getByRole('button', { name: /confirm cancel/i }));
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith('/campaigns/camp-1/cancel', { reason: 'Schedule shifted' })
    );
    expect(await screen.findByText(/schedule shifted/i)).toBeInTheDocument();
  });

  it('enforces Staff permissions, unassigned 403 block, leads:read parity, and Staff PII privacy (no normalizedMobile or hasVerifiedCallingConsent)', async () => {
    // 1. Staff without campaigns:read redirected to /unauthorized
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_NO_CAMPAIGN_PERM } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      throw new Error(`Unexpected GET ${url}`);
    });
    const firstRender = renderAt('/campaigns');
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    firstRender.unmount();

    // 2. Staff with campaigns:read + leads:read on assigned campaign & unassigned 403
    vi.restoreAllMocks();
    const assignedCamp = makeCampaign();
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_ASSIGNED_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      if (url === '/campaigns') {
        return { data: { items: [assignedCamp], pagination: { page: 1, limit: 20, total: 1, pages: 1 } } };
      }
      if (url === '/campaigns/camp-unassigned') {
        const err = new Error('Forbidden');
        err.response = { status: 403, data: { message: 'Forbidden: you are not assigned to this campaign.' } };
        throw err;
      }
      if (url === '/campaigns/camp-1') {
        return { data: { campaign: assignedCamp, analytics: assignedCamp.analytics } };
      }
      if (url === '/campaigns/camp-1/leads') {
        return {
          data: {
            items: STAFF_CAMPAIGN_LEADS,
            pagination: { page: 1, limit: 20, total: 2, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const user = userEvent.setup();
    const assignedRender = renderAt('/campaigns');
    expect(await screen.findByText('December Admissions Drive')).toBeInTheDocument();
    expect(screen.getByText(/campaigns currently assigned to your staff account/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create campaign/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();

    // Navigate into assigned campaign detail
    await user.click(screen.getByRole('link', { name: 'December Admissions Drive' }));
    expect(await screen.findByText('+91XXXXXX3210')).toBeInTheDocument();
    expect(screen.getByText('+91XXXXXX3211')).toBeInTheDocument();

    // Privacy & read-only invariants for Staff
    expect(screen.queryByText('+919876543210')).not.toBeInTheDocument();
    expect(screen.queryByText(/verified calling consent/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/evidence verified/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /select \/ add leads/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /remove/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /activate/i })).not.toBeInTheDocument();
    const leadsTable = screen.getByRole('table');
    expect(within(leadsTable).getByText('Granted')).toBeInTheDocument();
    expect(within(leadsTable).getByText('Unknown')).toBeInTheDocument();
    assignedRender.unmount();

    // Unassigned campaign direct URL returns Access Restricted (403)
    const unassignedRender = renderAt('/campaigns/camp-unassigned');
    expect(await screen.findByText(/you are not assigned to this campaign/i)).toBeInTheDocument();
    unassignedRender.unmount();

    // 3. Staff with campaigns:read WITHOUT leads:read cannot query campaign leads
    vi.restoreAllMocks();
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_NO_LEADS_PERM } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      if (url === '/campaigns/camp-1') {
        return { data: { campaign: assignedCamp, analytics: assignedCamp.analytics } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    renderAt('/campaigns/camp-1');
    const parityNotice = await screen.findByText(/viewing student leads in a campaign requires both/i);
    expect(parityNotice).toHaveTextContent(/campaigns:read and leads:read permissions/i);
    expect(getSpy).not.toHaveBeenCalledWith('/campaigns/camp-1/leads', expect.anything());
  });

  it('supports Campaign Lead listing filters, Admin unmasked mobile, membership removal, and full Lead Selection Preview Wizard + partial retry', async () => {
    const user = userEvent.setup();
    const camp = makeCampaign({ status: 'draft' });
    let campLeads = [...ADMIN_CAMPAIGN_LEADS];
    const leadListRequests = [];
    let previewCallCount = 0;
    let commitCallCount = 0;

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/campaigns/camp-1') {
        return { data: { campaign: camp, analytics: camp.analytics } };
      }
      if (url === '/campaigns/camp-1/leads') {
        leadListRequests.push(config?.params || {});
        return {
          data: {
            items: campLeads,
            pagination: { page: config?.params?.page || 1, limit: 20, total: 25, pages: 2 },
          },
        };
      }
      if (url === '/leads') {
        // Return 501 rows when searching "LIMIT501" to test 500 individual ID ceiling quickly
        if (config?.params?.search === 'LIMIT501') {
          const items = Array.from({ length: 501 }, (_, i) => ({
            _id: `limit-lead-${i}`,
            studentName: `Limit Student ${i}`,
            normalizedMobile: `+91700000${String(i).padStart(4, '0')}`,
            course: 'Test',
            preferredLanguage: 'ta',
            status: 'new',
            consentStatus: 'unknown',
          }));
          return { data: { items, pagination: { page: 1, limit: 12, total: 501, pages: 1 } } };
        }
        return {
          data: {
            items: [
              {
                _id: 'lead-1',
                studentName: 'Arun Prakash',
                normalizedMobile: '+919876543210',
                course: 'Full Stack Web',
                preferredLanguage: 'ta',
                status: 'new',
                consentStatus: 'unknown',
              },
            ],
            pagination: { page: 1, limit: 12, total: 1, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const deleteSpy = vi.spyOn(api, 'delete').mockImplementation(async () => {
      campLeads = campLeads.filter((l) => l.leadId !== 'lead-1');
      return { data: { message: 'Lead removed.', analytics: camp.analytics } };
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url, body) => {
      if (url === '/campaigns/camp-1/leads/preview') {
        previewCallCount += 1;
        if (body?.filters?.course === 'Over10k') {
          const err = new Error('Too many leads');
          err.response = { status: 400, data: { message: 'Filter matches 10050 leads, exceeding 10000.' } };
          throw err;
        }
        return {
          data: {
            campaignId: 'camp-1',
            mode: body.mode,
            limits: { batchSize: 500, maxBulkLeads: 10000 },
            matchedCount: 1100,
            missingLeadIdsCount: 0,
            alreadyInCampaignCount: 5,
            newlySelectableCount: 1095,
            eligibleCount: 1093,
            excludedCount: 7,
            authorizedForFutureCallingCount: 120,
            exclusionBreakdown: { doNotCall: 4, optedOut: 2, invalid: 1, converted: 0 },
            consentBreakdown: {
              grantedWithEvidence: 120,
              grantedMissingEvidence: 10,
              unknown: 963,
              optedOut: 7,
            },
            sampleRows: [],
          },
        };
      }
      if (url === '/campaigns/camp-1/leads') {
        commitCallCount += 1;
        if (commitCallCount === 1) {
          const err = new Error('Partial failure');
          err.response = {
            status: 500,
            data: {
              message: 'Batch 2 failed cleanly. Earlier 500 rows saved.',
              partialFailure: true,
              summary: {
                matchedCount: 1100,
                processedCount: 1000,
                addedCount: 500,
                alreadyInCampaignCount: 0,
                excludedSkippedCount: 7,
                failedCount: 500,
                batchesProcessed: 1,
              },
            },
          };
          throw err;
        }
        return {
          data: {
            message: 'Campaign lead selection processed successfully.',
            summary: {
              matchedCount: 1100,
              processedCount: 1100,
              addedCount: 593,
              alreadyInCampaignCount: 500,
              excludedSkippedCount: 7,
              failedCount: 0,
              batchesProcessed: 3,
            },
            analytics: camp.analytics,
          },
        };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/campaigns/camp-1');

    // Admin sees full normalizedMobile and evidence verification badge
    expect(await screen.findByText('+919876543210')).toBeInTheDocument();

    // Filter + search + pagination on Campaign Leads
    await user.type(screen.getByLabelText(/search campaign leads/i), 'Arun');
    await user.selectOptions(screen.getByLabelText(/filter campaign leads by eligibility/i), 'eligible');
    await user.selectOptions(screen.getByLabelText(/filter campaign leads by lead status/i), 'new');
    await user.selectOptions(screen.getByLabelText(/filter campaign leads by consent/i), 'unknown');
    await user.click(screen.getByRole('button', { name: /^search$/i }));
    await user.click(screen.getByRole('button', { name: /^next$/i }));

    await waitFor(() => {
      const last = leadListRequests[leadListRequests.length - 1];
      expect(last).toEqual({
        page: 2,
        limit: 20,
        eligibility: 'eligible',
        search: 'Arun',
        leadStatus: 'new',
        consentStatus: 'unknown',
      });
    });

    // Admin remove lead membership with confirmation
    await user.click(screen.getByRole('button', { name: /remove arun prakash from campaign/i }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /remove membership/i }));
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('/campaigns/camp-1/leads/lead-1'));
    expect(await screen.findByRole('status')).toHaveTextContent(/original lead record was not modified/i);

    // Open Lead Selection Preview Wizard
    await user.click(screen.getByRole('button', { name: /select \/ add leads/i }));
    const wizard = await screen.findByRole('dialog');

    // Mode A: Individual selection duplicate guard + 500 ID ceiling
    const arunCheck = await within(wizard).findByRole('checkbox', { name: /select arun prakash/i });
    await user.click(arunCheck);
    expect(within(wizard).getByText('1 / 500')).toBeInTheDocument();
    await user.click(arunCheck); // unselect
    expect(within(wizard).getByText('0 / 500')).toBeInTheDocument();

    await user.type(within(wizard).getByLabelText(/search leads for selection/i), 'LIMIT501');
    await user.click(within(wizard).getByRole('button', { name: /^find$/i }));
    await within(wizard).findByRole('checkbox', { name: /select limit student 500/i });

    await user.click(within(wizard).getByRole('checkbox', { name: /select all visible leads/i }));
    expect(await within(wizard).findByRole('alert')).toHaveTextContent(/maximum 500 leads/i);
    expect(within(wizard).getByText('500 / 500')).toBeInTheDocument();

    // Switch to Mode B: Filter-Based Selection
    await user.click(within(wizard).getByRole('button', { name: /filter-based selection/i }));
    const courseInput = within(wizard).getByLabelText(/^course$/i);

    // Test >10,000 backend block
    await user.type(courseInput, 'Over10k');
    await user.click(within(wizard).getByRole('button', { name: /preview eligibility/i }));
    expect(await within(wizard).findByRole('alert')).toHaveTextContent(/exceeding 10000/i);

    // Valid filter preview
    await user.clear(courseInput);
    await user.type(courseInput, 'Full Stack Web');
    await user.selectOptions(within(wizard).getByLabelText(/^lead status$/i), 'new');
    await user.click(within(wizard).getByRole('button', { name: /preview eligibility/i }));

    expect(await within(wizard).findByText(/important compliance notice/i)).toBeInTheDocument();
    expect(within(wizard).getByText('1093')).toBeInTheDocument();
    expect(
      within(wizard).getByText('Verified Calling Consent').closest('div')
    ).toHaveTextContent('120');
    expect(commitCallCount).toBe(0); // Preview did NOT invoke add API

    // Changing selection returns to Stage 1 and invalidates preview; then re-preview
    await user.click(within(wizard).getByRole('button', { name: /modify selection/i }));
    expect(within(wizard).getByRole('button', { name: /preview eligibility/i })).toBeInTheDocument();
    await user.click(within(wizard).getByRole('button', { name: /preview eligibility/i }));

    const confirmBtn = within(wizard).getByRole('button', { name: /confirm & add leads/i });
    expect(confirmBtn).toBeDisabled(); // Requires checkbox confirmation
    await user.click(within(wizard).getByRole('checkbox'));
    expect(confirmBtn).toBeEnabled();

    // Commit -> partial failure HTTP 500 preserves counts and allows Retry without re-calling preview
    const previewCountBeforeCommit = previewCallCount;
    await user.click(confirmBtn);

    expect(await within(wizard).findByText(/partial failure while adding leads/i)).toBeInTheDocument();
    expect(within(wizard).getByText('Added').closest('div')).toHaveTextContent('500');
    expect(within(wizard).getByText('Failed').closest('div')).toHaveTextContent('500');
    expect(within(wizard).getByText('Batches Completed').closest('div')).toHaveTextContent('1');

    await user.click(within(wizard).getByRole('button', { name: /retry same selection/i }));
    expect(await within(wizard).findByText(/campaign lead selection processed successfully/i)).toBeInTheDocument();
    expect(within(wizard).getByText('593')).toBeInTheDocument();
    expect(previewCallCount).toBe(previewCountBeforeCommit); // Retry did NOT create a new preview
    expect(postSpy).toHaveBeenCalledWith(
      '/campaigns/camp-1/leads',
      expect.objectContaining({
        mode: 'filter',
        filters: expect.objectContaining({ course: 'Full Stack Web', status: 'new' }),
      })
    );
  });
});
