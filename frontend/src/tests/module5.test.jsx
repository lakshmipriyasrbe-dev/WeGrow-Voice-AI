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
    'audit_logs:read',
    'knowledge:read',
    'knowledge:create',
    'knowledge:update',
    'agents:read',
    'agents:create',
    'agents:update',
    'agents:test',
  ],
  isActive: true,
};

const STAFF_USER = {
  _id: 'staff-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read', 'knowledge:read', 'agents:read'],
  isActive: true,
};

const STAFF_NO_M5 = {
  _id: 'staff-2',
  name: 'No Access Staff',
  email: 'noaccess@wegrow.local',
  role: 'staff',
  permissions: ['dashboard:read'],
  isActive: true,
};

const SAMPLE_SERIES = {
  _id: 'series-1',
  slug: 'full-stack-web',
  title: 'Full Stack Web Development',
  type: 'course',
  language: 'ta-en',
  latestApprovedVersion: 1,
  latestApprovedId: 'kb-v1',
  currentDraftVersion: 2,
  currentDraftId: 'kb-v2',
  allocationState: 'ready',
  syncStatus: 'synced',
  updatedAt: '2026-12-12T09:00:00.000Z',
};

const KB_APPROVED_V1 = {
  _id: 'kb-v1',
  seriesId: 'series-1',
  version: 1,
  type: 'course',
  title: 'Full Stack Web Development',
  summary: 'Approved v1 MERN + Python curriculum',
  content: 'Approved 6 month training syllabus and installment fee policy.',
  language: 'ta-en',
  keywords: ['mern', 'python'],
  status: 'approved',
  syncStatus: 'synced',
  approvedAt: '2026-12-11T10:00:00.000Z',
  updatedAt: '2026-12-11T10:00:00.000Z',
};

const KB_DRAFT_V2 = {
  _id: 'kb-v2',
  seriesId: 'series-1',
  version: 2,
  sourceVersion: 1,
  type: 'course',
  title: 'Full Stack Web Development v2',
  summary: 'Draft update adding FastAPI module',
  content: 'Draft curriculum adding Python FastAPI microservices and deployment.',
  language: 'ta-en',
  keywords: ['fastapi', 'react'],
  status: 'draft',
  syncStatus: 'synced',
  updatedAt: '2026-12-12T08:30:00.000Z',
};

const ADMIN_AGENT = {
  _id: 'agent-1',
  name: 'WeGrow Tanglish Counsellor',
  slug: 'wegrow-tanglish-counsellor',
  description: 'Admissions assistant for Tamil and English enquiries',
  identity: 'Priya from WeGrow Skill Campus',
  roleTitle: 'Admissions Counsellor',
  personalityStyle: 'Warm, structured, and accurate',
  welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus. How may I assist you?',
  primaryLanguage: 'ta-en',
  supportedLanguages: ['ta', 'en', 'ta-en'],
  languageSwitchingMode: 'auto_detect',
  instructions: {
    roleAndResponsibilities: 'Answer approved course and fee queries.',
    objectives: ['Understand student goals', 'Share approved syllabus facts'],
    introductionInstructions: 'Disclose AI assistant identity clearly.',
    enquiryHandlingInstructions: 'Use approved knowledge entries only.',
    closingInstructions: 'Confirm callback politely.',
    unclearOrUnrelatedInstructions: 'Redirect politely to admissions topics.',
  },
  escalationRules: {
    escalateToHumanOnComplaints: true,
    escalateOnComplexFeeDispute: true,
    escalateOnOptOutRequest: true,
    maxConsecutiveClarifications: 2,
    escalationMessage: 'Connecting you to an admissions counsellor.',
  },
  linkedKnowledgeVersions: [
    {
      knowledgeBaseId: 'kb-v1',
      seriesId: 'series-1',
      version: 1,
      type: 'course',
      title: 'Full Stack Web Development',
      language: 'ta-en',
    },
  ],
  status: 'active',
  isOperational: true,
  syncStatus: 'synced',
  requiresRecovery: false,
  activeVersion: 2,
  updatedAt: '2026-12-12T09:15:00.000Z',
};

function renderAt(initialPath) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 5 – Knowledge Management, AI Agents, Test Preview & RBAC Frontend', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('allows Admin to list series, create a Knowledge Series, edit a draft, approve/archive, and handles 409 immutability/reference conflicts', async () => {
    const user = userEvent.setup();
    let currentVersions = [KB_DRAFT_V2, KB_APPROVED_V1];

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/knowledge/series') {
        return {
          data: {
            items: [SAMPLE_SERIES],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      if (url === '/knowledge/series/series-1') {
        return {
          data: {
            series: SAMPLE_SERIES,
            versions: currentVersions,
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url) => {
      if (url === '/knowledge/series') {
        return {
          data: {
            series: { ...SAMPLE_SERIES, _id: 'series-2', title: 'Python Bootcamp' },
            draft: { ...KB_DRAFT_V2, _id: 'kb-new', version: 1, title: 'Python Bootcamp' },
          },
        };
      }
      if (url === '/knowledge/kb-v2/approve') {
        currentVersions = [
          { ...KB_DRAFT_V2, status: 'approved', approvedAt: '2026-12-12T10:00:00.000Z' },
          KB_APPROVED_V1,
        ];
        return { data: { knowledge: currentVersions[0] } };
      }
      if (url === '/knowledge/kb-v1/archive') {
        const err = new Error('Referenced by active agent');
        err.response = {
          status: 409,
          data: {
            code: 'KNOWLEDGE_REFERENCED_BY_ACTIVE_AGENT',
            message: 'Cannot archive a knowledge version referenced by one or more active AI Agents.',
          },
        };
        throw err;
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    const patchSpy = vi.spyOn(api, 'patch').mockImplementation(async (url, payload) => {
      if (url === '/knowledge/kb-v2') {
        currentVersions = [
          { ...KB_DRAFT_V2, title: payload.title, summary: payload.summary },
          KB_APPROVED_V1,
        ];
        return { data: { knowledge: currentVersions[0] } };
      }
      throw new Error(`Unexpected PATCH ${url}`);
    });

    // 1. Admin visits /knowledge and creates a Knowledge Series
    renderAt('/knowledge');
    expect(await screen.findByText('Full Stack Web Development')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /create knowledge series/i }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/title \*/i), 'Python Bootcamp');
    await user.type(
      within(dialog).getByLabelText(/approved knowledge content \*/i),
      'Detailed Python and FastAPI curriculum for admissions.'
    );
    await user.click(within(dialog).getByRole('button', { name: /create series & draft/i }));

    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/knowledge/series', expect.any(Object)));

    // 2. Navigate into Series history and test draft edit + approved immutability + 409 archive conflict
    await user.click(screen.getByRole('link', { name: /open history/i }));
    expect(await screen.findByText('Version History')).toBeInTheDocument();

    // Only 1 Edit Draft & Approve button (for draft v2), NOT for approved v1
    expect(screen.getAllByRole('button', { name: /edit draft/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /approve/i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /archive/i })).toHaveLength(1);

    // Inspect approved v1 details -> shows immutability notice
    const viewButtons = screen.getAllByRole('button', { name: /^view$/i });
    await user.click(viewButtons[1]);
    expect(
      await screen.findByText(/approved and archived knowledge versions are immutable/i)
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /close knowledge details/i }));

    // Edit draft v2
    await user.click(screen.getByRole('button', { name: /edit draft/i }));
    const editModal = await screen.findByRole('dialog');
    const titleInput = within(editModal).getByLabelText(/title \*/i);
    await user.clear(titleInput);
    await user.type(titleInput, 'Full Stack v2 Updated');
    await user.click(within(editModal).getByRole('button', { name: /save draft/i }));
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(
        '/knowledge/kb-v2',
        expect.objectContaining({ title: 'Full Stack v2 Updated' })
      )
    );

    // Approve draft v2
    await user.click(screen.getByRole('button', { name: /approve/i }));
    const approveDialog = await screen.findByRole('dialog');
    await user.click(within(approveDialog).getByRole('button', { name: /approve version/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/knowledge/kb-v2/approve', expect.any(Object)));

    // Archive v1 -> displays 409 active Agent reference error clearly
    const archiveButtons = screen.getAllByRole('button', { name: /archive/i });
    await user.click(archiveButtons[1]);
    const archiveDialog = await screen.findByRole('dialog');
    await user.click(within(archiveDialog).getByRole('button', { name: /archive version/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /referenced by one or more active ai agents/i
    );
  }, 15000);

  it('allows Admin to create/edit Agents with locked guardrails, manage lifecycle/recovery, view versions, and run Deterministic Test Preview', async () => {
    const user = userEvent.setup();
    let currentAgent = { ...ADMIN_AGENT, status: 'draft', isOperational: false, activeVersion: 1 };

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/agents') {
        return {
          data: {
            items: [currentAgent],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      if (url === '/knowledge') {
        return { data: { items: [KB_APPROVED_V1] } };
      }
      if (url === '/agents/agent-1') {
        return { data: { agent: currentAgent } };
      }
      if (url === '/agents/agent-1/versions') {
        return {
          data: {
            items: [
              {
                _id: 'ver-2',
                version: 2,
                snapshotHash: 'abcdef1234567890',
                configSnapshot: {
                  status: 'active',
                  linkedKnowledgeVersions: ADMIN_AGENT.linkedKnowledgeVersions,
                },
                committedAt: '2026-12-12T09:15:00.000Z',
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url, payload) => {
      if (url === '/agents') {
        return {
          data: {
            agent: { ...currentAgent, _id: 'agent-created', name: payload.name },
          },
        };
      }
      if (url === '/agents/agent-1/activate') {
        currentAgent = { ...ADMIN_AGENT, status: 'active', isOperational: true, activeVersion: 2 };
        return { data: { agent: currentAgent } };
      }
      if (url === '/agents/agent-1/test-preview') {
        return {
          data: {
            previewMode: 'deterministic_rules_preview',
            isSimulated: true,
            agentProfileSummary: { responseLanguage: payload.preferredLanguage },
            complianceChecks: {
              outcome: 'COMPLIANT_STANDARD_REPLY',
              blockedReason: null,
            },
            matchedKnowledgeSources: [
              { knowledgeBaseId: 'kb-v1', title: 'Full Stack Web Development', version: 1 },
            ],
            simulatedResponse: 'Vanakkam! Approved 6 month training syllabus and fee policy.',
          },
        };
      }
      if (url === '/agents/agent-1/recover') {
        currentAgent = { ...currentAgent, syncStatus: 'synced', requiresRecovery: false };
        return { data: { agent: currentAgent } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/agents');
    expect(await screen.findByText('WeGrow Tanglish Counsellor')).toBeInTheDocument();

    // Open Create AI Agent modal and verify locked compliance guardrails are disabled/non-editable
    await user.click(screen.getByRole('button', { name: /create ai agent/i }));
    const createModal = await screen.findByRole('dialog');
    expect(
      within(createModal).getByText(/locked compliance guardrails \(cannot be disabled\)/i)
    ).toBeInTheDocument();
    const dncCheckbox = within(createModal).getByLabelText(/enforce do-not-call protection/i);
    expect(dncCheckbox).toBeDisabled();
    expect(dncCheckbox).toBeChecked();

    await user.type(within(createModal).getByLabelText(/agent name \*/i), 'Admissions Bot');
    await user.type(
      within(createModal).getByLabelText(/agent identity \/ persona \*/i),
      'Kavya from WeGrow'
    );
    await user.click(within(createModal).getByRole('button', { name: /create ai agent/i }));
    await waitFor(() => expect(postSpy).toHaveBeenCalledWith('/agents', expect.any(Object)));

    // Open Agent Detail -> Activate -> inspect Version History -> run Deterministic Test Preview
    await user.click(screen.getByRole('link', { name: 'WeGrow Tanglish Counsellor' }));
    expect(await screen.findByText('Agent Version History')).toBeInTheDocument();
    expect(screen.getByText('abcdef123456...')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^activate$/i }));
    const actConfirm = await screen.findByRole('dialog');
    await user.click(within(actConfirm).getByRole('button', { name: /activate agent/i }));
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith('/agents/agent-1/activate', expect.any(Object))
    );
    expect(await screen.findByText('Operational')).toBeInTheDocument();

    // Deterministic Test Preview
    await user.click(screen.getByRole('button', { name: /test preview/i }));
    const previewModal = await screen.findByRole('dialog');
    expect(
      within(previewModal).getAllByText(/deterministic simulation – not a real ai conversation/i)
        .length
    ).toBeGreaterThanOrEqual(1);
    await user.type(
      within(previewModal).getByLabelText(/sample student message \*/i),
      'Tell me full stack fees'
    );
    await user.click(within(previewModal).getByRole('button', { name: /run deterministic preview/i }));
    expect(
      await within(previewModal).findByText(/approved 6 month training syllabus/i)
    ).toBeInTheDocument();
    expect(within(previewModal).getByText('COMPLIANT_STANDARD_REPLY')).toBeInTheDocument();
  }, 15000);

  it('displays recovery-required banner when Agent needs recovery and calls Recover Agent endpoint', async () => {
    const user = userEvent.setup();
    let recovered = false;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/agents/agent-1') {
        return {
          data: {
            agent: recovered
              ? ADMIN_AGENT
              : { ...ADMIN_AGENT, syncStatus: 'finalizing', requiresRecovery: true, isOperational: false },
          },
        };
      }
      if (url === '/agents/agent-1/versions') {
        return { data: { items: [] } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const postSpy = vi.spyOn(api, 'post').mockImplementation(async (url) => {
      if (url === '/agents/agent-1/recover') {
        recovered = true;
        return { data: { agent: ADMIN_AGENT } };
      }
      throw new Error(`Unexpected POST ${url}`);
    });

    renderAt('/agents/agent-1');
    expect(await screen.findByRole('alert')).toHaveTextContent(/explicit recovery is required/i);

    await user.click(screen.getByRole('button', { name: /recover agent/i }));
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith('/agents/agent-1/recover', expect.any(Object))
    );
    expect(await screen.findByText('Operational')).toBeInTheDocument();
  });

  it('enforces strict Staff read-only isolation and handles 401/403/409 responses cleanly', async () => {
    const staffAgentProjection = {
      _id: 'agent-1',
      name: 'WeGrow Tanglish Counsellor',
      identity: 'Priya from WeGrow Skill Campus',
      roleTitle: 'Admissions Counsellor',
      personalityStyle: 'Warm, structured, and accurate',
      welcomeGreeting: 'Vanakkam! Welcome to WeGrow Skill Campus.',
      primaryLanguage: 'ta-en',
      supportedLanguages: ['ta', 'en', 'ta-en'],
      status: 'active',
      isOperational: true,
      linkedKnowledgeVersions: ADMIN_AGENT.linkedKnowledgeVersions,
    };

    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff-csrf' } };
      if (url === '/agents') {
        return {
          data: {
            items: [staffAgentProjection],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      if (url === '/agents/agent-1') {
        return { data: { agent: staffAgentProjection } };
      }
      if (url === '/knowledge/series') {
        return {
          data: {
            items: [SAMPLE_SERIES],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      if (url === '/knowledge/series/series-1') {
        return { data: { series: SAMPLE_SERIES, versions: [KB_APPROVED_V1] } };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    // 1. Staff Agents page hides Create, Edit, Status filter
    const { unmount } = renderAt('/agents');
    expect(await screen.findByText('WeGrow Tanglish Counsellor')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create ai agent/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/filter by agent status/i)).not.toBeInTheDocument();
    unmount();

    // 2. Staff Agent Detail hides Test Preview, Lifecycle, Version History, and Locked Compliance Guardrails
    const { unmount: unmountDetail } = renderAt('/agents/agent-1');
    expect(await screen.findByText('WeGrow Tanglish Counsellor')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /test preview/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^activate$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^deactivate$/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/agent version history/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/locked compliance guardrails/i)).not.toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith('/agents/agent-1/versions', expect.anything());
    unmountDetail();

    // 3. Staff Knowledge Series Detail hides Create Draft Revision, Edit Draft, Approve, Archive
    const { unmount: unmountKb } = renderAt('/knowledge/series/series-1');
    expect(await screen.findByText('Version History')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create draft revision/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit draft/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument();
    unmountKb();

    // 4. Staff without knowledge:read / agents:read redirects cleanly to /unauthorized
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_NO_M5 } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'staff2-csrf' } };
      throw new Error(`Unexpected GET ${url}`);
    });
    const { unmount: unmountUnauth } = renderAt('/agents');
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    unmountUnauth();

    // 5. 401 on protected Agent request invokes Axios response interceptor and redirects cleanly to /login
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'admin-csrf' } };
      if (url === '/agents') {
        const err = new Error('Unauthorized');
        err.response = { status: 401, data: { message: 'Session expired.' } };
        err.config = { url: '/agents' };
        const interceptor = api.interceptors.response.handlers[0];
        return interceptor.rejected(err);
      }
      throw new Error(`Unexpected GET ${url}`);
    });
    renderAt('/agents');
    expect(await screen.findByRole('heading', { name: /sign in/i })).toBeInTheDocument();
  });
});
