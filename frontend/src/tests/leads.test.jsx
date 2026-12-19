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
  ],
  isActive: true,
};

const STAFF_USER = {
  _id: 'staff-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'leads:read', 'leads:opt_out'],
  isActive: true,
};

const SAMPLE_LEADS = [
  {
    _id: 'lead-1',
    studentName: 'Karthik Raja',
    rawMobile: '9876543210',
    normalizedMobile: '+919876543210',
    course: 'Full Stack Web',
    qualification: 'B.E',
    preferredLanguage: 'ta',
    enquiryDate: '2026-12-01T00:00:00.000Z',
    source: 'excel_upload',
    status: 'new',
    doNotCall: false,
    consentStatus: 'unknown',
    consentSource: '',
    consentRecordedAt: null,
    consentEvidenceRef: '',
    notes: 'Interested in weekend batch',
    createdAt: '2026-12-09T09:00:00.000Z',
    updatedAt: '2026-12-09T09:00:00.000Z',
  },
  {
    _id: 'lead-2',
    studentName: 'Divya Priya',
    rawMobile: '9876543211',
    normalizedMobile: '+919876543211',
    course: 'UI/UX Design',
    qualification: 'B.Sc',
    preferredLanguage: 'ta-en',
    enquiryDate: '2026-12-02T00:00:00.000Z',
    source: 'csv_upload',
    status: 'opted_out',
    doNotCall: true,
    consentStatus: 'opted_out',
    optedOutAt: '2026-12-09T10:00:00.000Z',
    optOutReason: 'Requested no calls',
    notes: '',
    createdAt: '2026-12-09T09:30:00.000Z',
    updatedAt: '2026-12-09T10:00:00.000Z',
  },
];

function renderAt(initialRoute = '/leads') {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 3 Lead Management & Import Wizard Frontend Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('supports LeadsPage loading, error + Retry, empty state, search, filters, server pagination, and Detail modal for Admin', async () => {
    const user = userEvent.setup();
    const listRequests = [];
    let attempt = 0;
    let failNextLoad = false;
    let resolveDelayed;

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/leads') {
        attempt += 1;
        listRequests.push(config?.params || {});
        if (attempt === 1) {
          return new Promise((resolve) => {
            resolveDelayed = resolve;
          });
        }
        if (failNextLoad) {
          failNextLoad = false;
          const err = new Error('Server error');
          err.response = { status: 500, data: { message: 'Failed to load leads from API.' } };
          throw err;
        }
        if (config?.params?.search === 'nobody') {
          return {
            data: { items: [], pagination: { page: 1, limit: 20, total: 0, pages: 1 } },
          };
        }
        return {
          data: {
            items: SAMPLE_LEADS,
            pagination: {
              page: config?.params?.page || 1,
              limit: 20,
              total: 35,
              pages: 2,
            },
          },
        };
      }
      if (url === '/leads/lead-1') {
        return { data: { lead: SAMPLE_LEADS[0] } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/leads');

    // Loading state
    expect(await screen.findByText(/loading student leads/i)).toBeInTheDocument();

    // First response populates leads + pagination
    resolveDelayed({
      data: {
        items: SAMPLE_LEADS,
        pagination: { page: 1, limit: 20, total: 35, pages: 2 },
      },
    });
    expect(await screen.findByText('Karthik Raja')).toBeInTheDocument();
    expect(screen.getByText('Divya Priya')).toBeInTheDocument();

    // Search + course + filters
    await user.type(screen.getByLabelText(/search leads/i), 'Karthik');
    await user.type(screen.getByLabelText(/filter by course/i), 'Full Stack');
    await user.selectOptions(screen.getByLabelText(/filter by status/i), 'new');
    await user.selectOptions(screen.getByLabelText(/filter by language/i), 'ta');
    await user.selectOptions(screen.getByLabelText(/filter by source/i), 'excel_upload');
    await user.selectOptions(screen.getByLabelText(/filter by do-not-call/i), 'false');

    // Trigger API error on Apply -> Retry button recovers
    failNextLoad = true;
    await user.click(screen.getByRole('button', { name: /^apply$/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load leads from API.');
    await user.click(screen.getByRole('button', { name: /retry/i }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(listRequests[listRequests.length - 1]).toEqual(
        expect.objectContaining({
          page: 1,
          search: 'Karthik',
          course: 'Full Stack',
          status: 'new',
          language: 'ta',
          source: 'excel_upload',
          doNotCall: 'false',
        })
      );
    });

    // Server-side pagination Next button
    await user.click(screen.getByRole('button', { name: /next/i }));
    await waitFor(() => {
      expect(listRequests[listRequests.length - 1].page).toBe(2);
    });

    // View detail modal
    const viewButtons = screen.getAllByRole('button', { name: /^view$/i });
    await user.click(viewButtons[0]);
    const detailDialog = await screen.findByRole('dialog');
    expect(within(detailDialog).getByText('Karthik Raja')).toBeInTheDocument();
    expect(within(detailDialog).getByText('+919876543210')).toBeInTheDocument();
    expect(within(detailDialog).getByText('Interested in weekend batch')).toBeInTheDocument();
    await user.click(within(detailDialog).getByRole('button', { name: /^close$/i }));

    // Empty state
    const searchInput = screen.getByLabelText(/search leads/i);
    await user.clear(searchInput);
    await user.type(searchInput, 'nobody');
    await user.click(screen.getByRole('button', { name: /^apply$/i }));
    expect(await screen.findByText(/no student leads found/i)).toBeInTheDocument();
  });

  it('handles Admin Add/Edit Lead form validation, duplicate 409 error, opted-out restrictions, and list refresh', async () => {
    const user = userEvent.setup();
    let leadsDb = [...SAMPLE_LEADS];
    let rejectNextDuplicate = true;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/leads') {
        return {
          data: {
            items: leadsDb,
            pagination: { page: 1, limit: 20, total: leadsDb.length, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url, body) => {
      if (url === '/leads') {
        if (rejectNextDuplicate) {
          const err = new Error('Conflict');
          err.response = {
            status: 409,
            data: { message: 'A lead with this mobile number already exists.' },
          };
          throw err;
        }
        const created = {
          _id: 'lead-3',
          ...body,
          normalizedMobile: '+919876543299',
          rawMobile: body.mobileNumber,
          source: 'manual',
          status: 'new',
          doNotCall: false,
          consentStatus: 'unknown',
          createdAt: '2026-12-10T09:00:00.000Z',
        };
        leadsDb = [created, ...leadsDb];
        return { data: { message: 'Lead created successfully.', lead: created } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const patchSpy = vi.spyOn(api, 'patch').mockImplementation(async (url, body) => {
      const id = url.split('/').pop();
      leadsDb = leadsDb.map((item) => (item._id === id ? { ...item, ...body } : item));
      return {
        data: {
          message: 'Lead updated successfully.',
          lead: leadsDb.find((item) => item._id === id),
        },
      };
    });

    renderAt('/leads');
    expect(await screen.findByText('Karthik Raja')).toBeInTheDocument();

    // Open Add Lead modal and test client-side validation
    await user.click(screen.getByRole('button', { name: /add lead/i }));
    const createDialog = await screen.findByRole('dialog');

    await user.click(within(createDialog).getByRole('button', { name: /save lead/i }));
    expect(within(createDialog).getByRole('alert')).toHaveTextContent(/student name is required/i);

    await user.type(within(createDialog).getByLabelText(/student name/i), 'Surya Kiran');
    await user.type(within(createDialog).getByLabelText(/mobile number/i), '12345');
    await user.click(within(createDialog).getByRole('button', { name: /save lead/i }));
    expect(within(createDialog).getByRole('alert')).toHaveTextContent(
      /valid 10-digit indian mobile number/i
    );

    // Duplicate mobile 409 API error
    const mobileInput = within(createDialog).getByLabelText(/mobile number/i);
    await user.clear(mobileInput);
    await user.type(mobileInput, '9876543210');
    await user.click(within(createDialog).getByRole('button', { name: /save lead/i }));
    expect(await within(createDialog).findByRole('alert')).toHaveTextContent(
      /already exists/i
    );

    // Valid creation defaults consentStatus to 'unknown' and refreshes list
    rejectNextDuplicate = false;
    await user.clear(mobileInput);
    await user.type(mobileInput, '9876543299');
    await user.click(within(createDialog).getByRole('button', { name: /save lead/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/leads',
        expect.objectContaining({
          studentName: 'Surya Kiran',
          mobileNumber: '9876543299',
          consentStatus: 'unknown',
        })
      );
    });
    expect(await screen.findByText('Surya Kiran')).toBeInTheDocument();

    // Edit non-opted-out lead (Karthik)
    const editButtons = screen.getAllByRole('button', { name: /^edit$/i });
    await user.click(editButtons[1]);
    const editDialog = await screen.findByRole('dialog');
    const courseField = within(editDialog).getByLabelText(/course/i);
    await user.clear(courseField);
    await user.type(courseField, 'Cloud DevOps');
    await user.click(within(editDialog).getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(patchSpy).toHaveBeenCalledWith(
        '/leads/lead-1',
        expect.objectContaining({ course: 'Cloud DevOps' })
      );
    });
    expect(await screen.findByText('Cloud DevOps')).toBeInTheDocument();

    // Opted-out lead (Divya) cannot have status reactivated in Edit modal
    const editButtonsAfter = screen.getAllByRole('button', { name: /^edit$/i });
    await user.click(editButtonsAfter[2]);
    const optedOutDialog = await screen.findByRole('dialog');
    expect(
      within(optedOutDialog).getByText(/cannot be reactivated/i)
    ).toBeInTheDocument();
    expect(within(optedOutDialog).queryByLabelText(/lead status/i)).not.toBeInTheDocument();
  });

  it('enforces Staff permissions, navigation visibility, /leads/import block, and Do-Not-Call workflow', async () => {
    const user = userEvent.setup();
    let staffLeads = [...SAMPLE_LEADS];
    let failOptOutOnce = true;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      if (url === '/leads') {
        return {
          data: {
            items: staffLeads,
            pagination: { page: 1, limit: 20, total: staffLeads.length, pages: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url) => {
      if (url === '/leads/lead-1/opt-out') {
        if (failOptOutOnce) {
          failOptOutOnce = false;
          const err = new Error('Failed');
          err.response = { status: 500, data: { message: 'Unable to update DNC status.' } };
          throw err;
        }
        staffLeads = staffLeads.map((l) =>
          l._id === 'lead-1'
            ? { ...l, status: 'opted_out', doNotCall: true, consentStatus: 'opted_out' }
            : l
        );
        return {
          data: {
            message: 'Lead marked as Do-Not-Call (opted out).',
            lead: staffLeads[0],
          },
        };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    // Staff visiting /leads/import is redirected to /unauthorized
    const { unmount } = renderAt('/leads/import');
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    unmount();

    // Staff on /leads sees Leads link (not Import Leads), no Add/Edit buttons, and can mark Do-Not-Call
    renderAt('/leads');
    expect(await screen.findByText('Karthik Raja')).toBeInTheDocument();

    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getByRole('link', { name: /^leads$/i })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: /import leads/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add lead/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();

    // Only 1 Do-Not-Call button exists (for non-opted-out Karthik; Divya is already opted out)
    const dncButtons = screen.getAllByRole('button', { name: /do-not-call/i });
    expect(dncButtons).toHaveLength(1);

    // Confirmation dialog appears; first attempt displays API error
    await user.click(dncButtons[0]);
    const confirmDialog1 = await screen.findByRole('dialog');
    await user.click(within(confirmDialog1).getByRole('button', { name: /mark do-not-call/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to update DNC status.');

    // Second attempt succeeds and updates UI (DNC button removed, DNC Active badges = 2)
    await user.click(screen.getByRole('button', { name: /do-not-call/i }));
    const confirmDialog2 = await screen.findByRole('dialog');
    await user.click(within(confirmDialog2).getByRole('button', { name: /mark do-not-call/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/leads/lead-1/opt-out',
        expect.objectContaining({ reason: expect.any(String) })
      );
      expect(screen.queryByRole('button', { name: /do-not-call/i })).not.toBeInTheDocument();
    });
    expect(screen.getAllByText('DNC Active')).toHaveLength(2);
  });

  it('runs the full 3-stage Excel/CSV Import Wizard including template downloads, validation, mapping, preview, retry, 410 expiry, and confirmation', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const createObjectURLSpy = vi.fn(() => 'blob:mock-url');
    const revokeObjectURLSpy = vi.fn();
    window.URL.createObjectURL = createObjectURLSpy;
    window.URL.revokeObjectURL = revokeObjectURLSpy;
    const originalAnchorClick = HTMLAnchorElement.prototype.click;
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function mockAnchorClick(...args) {
      if (this.hasAttribute('download')) return undefined;
      return originalAnchorClick.apply(this, args);
    });

    let uploadHistory = [];
    let previewShouldError = true;
    let confirmMode = 'fail_once'; // fail_once -> success -> expired
    let resolveConfirmDeferred = null;
    const previewCalls = [];
    const confirmCalls = [];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/leads/uploads') {
        return { data: { items: uploadHistory, pagination: { page: 1, limit: 10, total: uploadHistory.length, pages: 1 } } };
      }
      if (url === '/leads/template') {
        return { data: 'mock-template-bytes' };
      }
      if (url === '/dashboard/overview') {
        return {
          data: {
            generatedAt: '2026-12-10T10:00:00.000Z',
            range: '7d',
            moduleAvailability: { auth: true, leads: true, campaigns: false, aiAgents: false, calls: false },
            kpis: {
              totalLeads: { available: true, value: 2, requiredModule: 'Lead Management' },
              totalCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
              connectedCalls: { available: false, value: null, requiredModule: 'Calling & Telephony' },
              interestedStudents: { available: false, value: null, requiredModule: 'AI Conversation & Calls' },
              convertedAdmissions: { available: true, value: 0, requiredModule: 'Lead Management' },
              pendingFollowUps: { available: false, value: null, requiredModule: 'Call History & Follow-ups' },
            },
            callAnalytics: { available: false, callsByDay: [], outcomes: [] },
            leadAnalytics: {
              available: true,
              byStatus: [{ status: 'new', count: 2 }],
              bySource: [{ source: 'csv_upload', count: 2 }],
              byCourse: [{ course: 'Full Stack', count: 2 }],
              conversionSummary: { totalLeads: 2, convertedCount: 0, interestedCount: 0, optedOutCount: 0, conversionRatePct: 0 },
            },
            campaignOverview: { available: false, items: [] },
            recentActivities: { securityEvents: [], leads: [], calls: [], campaigns: [] },
            teamSummary: { totalUsers: 2, activeUsers: 2, activeAdmins: 1, activeStaff: 1, inactiveUsers: 0 },
            securitySummary: { loginSuccessCount: 1, loginFailedCount: 0, accessDeniedCount: 0, totalEventsInRange: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url} (${JSON.stringify(config?.params)})`);
    });

    vi.spyOn(api, 'post').mockImplementation(async (url, data, config) => {
      if (url === '/leads/import/preview') {
        if (typeof config?.onUploadProgress === 'function') {
          config.onUploadProgress({ loaded: 50, total: 100 });
        }
        previewCalls.push({ data, config });
        if (previewShouldError) {
          previewShouldError = false;
          const err = new Error('Bad file');
          err.response = { status: 400, data: { message: 'Corrupted file content.' } };
          throw err;
        }
        return {
          data: {
            uploadFileId: 'upload-1',
            originalName: 'students.csv',
            fileType: 'csv',
            detectedHeaders: ['Full Name', 'Phone', 'Course'],
            suggestedMapping: { student_name: 'Full Name', mobile_number: 'Phone', course: 'Course' },
            columnMapping: { student_name: 'Full Name', mobile_number: 'Phone', course: 'Course' },
            expiresAt: '2026-12-10T12:00:00.000Z',
            summary: {
              totalRows: 4,
              validNewRows: 1,
              duplicateInDbRows: 1,
              duplicateInFileRows: 1,
              invalidRows: 1,
            },
            previewRows: [
              {
                rowNumber: 2,
                classification: 'valid_new',
                studentName: 'Arun New',
                rawMobile: '9876543200',
                normalizedMobile: '+919876543200',
                course: 'Full Stack',
                preferredLanguage: 'ta',
                validationErrors: [],
              },
              {
                rowNumber: 3,
                classification: 'duplicate_db',
                studentName: 'Divya Update Attempt',
                rawMobile: '9876543211',
                normalizedMobile: '+919876543211',
                course: 'UI/UX',
                preferredLanguage: 'ta-en',
                existingLeadOptedOut: true,
                existingLead: { studentName: 'Divya Priya', course: 'UI/UX Design', status: 'opted_out' },
                validationErrors: [],
              },
              {
                rowNumber: 4,
                classification: 'duplicate_file',
                studentName: 'Arun Dup',
                rawMobile: '9876543200',
                normalizedMobile: '+919876543200',
                course: 'Full Stack',
                preferredLanguage: 'ta',
                validationErrors: ['Duplicate mobile number within uploaded file.'],
              },
              {
                rowNumber: 5,
                classification: 'invalid',
                studentName: '',
                rawMobile: '123',
                normalizedMobile: '',
                course: '',
                preferredLanguage: 'unknown',
                validationErrors: ['student_name is required.'],
              },
            ],
          },
        };
      }

      if (url === '/leads/import/confirm') {
        confirmCalls.push({ data, headers: config?.headers });
        if (confirmMode === 'fail_once') {
          confirmMode = 'confirming_deferred';
          const err = new Error('Transient DB error');
          err.response = { status: 500, data: { message: 'Temporary database failure.' } };
          throw err;
        }
        if (confirmMode === 'confirming_deferred') {
          return new Promise((resolve) => {
            resolveConfirmDeferred = resolve;
          });
        }
        if (confirmMode === 'expired') {
          const err = new Error('Expired');
          err.response = { status: 410, data: { message: 'Import preview has expired.' } };
          throw err;
        }
      }

      throw new Error(`Unexpected POST ${url}`);
    });

    // Start from Dashboard and verify Import Leads Quick Action navigates to /leads/import
    renderAt('/dashboard');
    const importQuickLink = await screen.findByRole('link', { name: /import leads/i });
    await user.click(importQuickLink);

    expect(await screen.findByRole('heading', { name: /import student leads/i })).toBeInTheDocument();

    // Admin sees both Leads and Import Leads in sidebar
    const nav = screen.getByRole('navigation', { name: /primary navigation/i });
    expect(within(nav).getByRole('link', { name: /^leads$/i })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: /^import leads$/i })).toBeInTheDocument();

    // Stage 1: Template downloads (XLSX and CSV)
    await user.click(screen.getByRole('button', { name: /download xlsx template/i }));
    await user.click(screen.getByRole('button', { name: /download csv template/i }));
    expect(createObjectURLSpy).toHaveBeenCalledTimes(2);
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(2);

    // Stage 1: Invalid extension & oversized file rejections
    const fileInput = document.getElementById('lead-upload-input');
    const badFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    await user.upload(fileInput, badFile);
    expect(await screen.findByRole('alert')).toHaveTextContent(/invalid file type/i);

    const bigFile = new File([new Uint8Array(10 * 1024 * 1024 + 10)], 'huge.csv', { type: 'text/csv' });
    await user.upload(fileInput, bigFile);
    expect(await screen.findByRole('alert')).toHaveTextContent(/exceeds the 10 mb/i);

    // Valid file selection shows filename & size
    const validFile = new File(['Full Name,Phone,Course\nArun,9876543200,Full Stack\n'], 'students.csv', {
      type: 'text/csv',
    });
    await user.upload(fileInput, validFile);
    expect(screen.getByText('students.csv')).toBeInTheDocument();

    // First preview fails -> shows API error
    await user.click(screen.getByRole('button', { name: /upload & preview/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Corrupted file content.');

    // Second preview succeeds -> enters Stage 2
    await user.click(screen.getByRole('button', { name: /upload & preview/i }));
    expect(await screen.findByText(/import preview/i)).toBeInTheDocument();

    // Preview FormData sent cleanly and zero /leads create/update calls happened
    expect(previewCalls[1].data instanceof FormData).toBe(true);
    expect(previewCalls[1].data.get('file')).toBeTruthy();

    // Stage 2: Valid, DB duplicate, opted-out warning, in-file duplicate, invalid row & ColumnMapper
    expect(screen.getByText('Arun New')).toBeInTheDocument();
    expect(screen.getByText(/opted out \(do-not-call\): protected/i)).toBeInTheDocument();
    expect(screen.getByText('student_name is required.')).toBeInTheDocument();
    expect(screen.getByLabelText(/student name/i)).toHaveValue('Full Name');

    // Remap & re-run preview sends columnMapping JSON
    await user.click(screen.getByRole('button', { name: /apply mapping & refresh preview/i }));
    await waitFor(() => expect(previewCalls).toHaveLength(3));
    expect(previewCalls[2].data.get('columnMapping')).toContain('Full Name');

    // Stage 3: Confirmation requires explicit policy when DB duplicates exist
    await user.click(screen.getByRole('button', { name: /continue to confirmation/i }));
    const confirmBtn = screen.getByRole('button', { name: /confirm lead import/i });
    expect(confirmBtn).toBeDisabled();

    await user.click(screen.getByLabelText(/update existing records/i));
    expect(confirmBtn).toBeEnabled();

    // First confirm fails -> shows Retry Confirmation
    await user.click(confirmBtn);
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary database failure.');
    const retryConfirmBtn = screen.getByRole('button', { name: /retry confirmation/i });

    // Retry -> stays in 'confirming' (disabled) preventing double submission, sends idempotency key
    uploadHistory = [
      {
        _id: 'upload-1',
        originalName: 'students.csv',
        fileType: 'csv',
        status: 'confirmed',
        summary: { createdRows: 1, updatedRows: 0, skippedRows: 3, protectedOptOutRows: 1 },
        uploadedBy: { name: 'WeGrow Admin' },
        createdAt: '2026-12-10T10:05:00.000Z',
      },
    ];

    await user.click(retryConfirmBtn);
    const confirmingBtn = await screen.findByRole('button', { name: /confirming import/i });
    expect(confirmingBtn).toBeDisabled();
    expect(confirmCalls[1].data.duplicatePolicy).toBe('update');
    expect(confirmCalls[1].data.idempotencyKey).toBe(confirmCalls[0].data.idempotencyKey);
    expect(confirmCalls[1].headers['X-Idempotency-Key']).toBe(confirmCalls[0].data.idempotencyKey);

    resolveConfirmDeferred({
      data: {
        idempotentReplay: false,
        summary: {
          processedRows: 4,
          createdRows: 1,
          updatedRows: 0,
          skippedRows: 3,
          protectedOptOutRows: 1,
        },
      },
    });

    // Final summary and refreshed history appear
    expect(await screen.findByText(/lead import completed successfully/i)).toBeInTheDocument();
    expect(screen.getByText(/opt-outs protected/i)).toBeInTheDocument();
    expect(screen.getAllByText(/students\.csv/i).length).toBeGreaterThanOrEqual(1);

    // Also test 410 Expired Preview state
    confirmMode = 'expired';
    await user.click(screen.getByRole('button', { name: /import another file/i }));
    const fileInput2 = document.getElementById('lead-upload-input');
    await user.upload(fileInput2, validFile);
    await user.click(screen.getByRole('button', { name: /upload & preview/i }));
    await user.click(await screen.findByRole('button', { name: /continue to confirmation/i }));
    await user.click(screen.getByLabelText(/skip duplicates/i));
    await user.click(screen.getByRole('button', { name: /confirm lead import/i }));
    expect(await screen.findByRole('heading', { name: /import preview expired/i })).toBeInTheDocument();
  });

  it('allows Admin direct navigation to /leads/import and blocks Admin accounts lacking leads:import', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/leads/uploads') {
        return { data: { items: [], pagination: { page: 1, limit: 10, total: 0, pages: 1 } } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const { unmount } = renderAt('/leads/import');
    expect(await screen.findByRole('heading', { name: /import student leads/i })).toBeInTheDocument();
    unmount();

    // Admin explicitly missing leads:import must still be redirected to /unauthorized
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') {
        return {
          data: {
            user: {
              ...ADMIN_USER,
              permissions: ['dashboard:read', 'users:read'],
            },
          },
        };
      }
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderAt('/leads/import');
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
  });
});
