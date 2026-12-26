import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import api, { clearCsrfToken } from '../services/api';
import { AuthProvider } from '../context/AuthContext';
import { AppRoutes } from '../App';

const SESSION_ID = '67b100000000000000000101';

const ADMIN_USER = {
  _id: 'admin-2b-1',
  name: 'WeGrow Admin',
  email: 'admin@wegrow.local',
  role: 'admin',
  permissions: [
    'dashboard:read',
    'campaigns:read',
    'calls:read',
    'calls:dispatch',
    'followups:update',
  ],
  isActive: true,
};

const STAFF_READ_WRITE_USER = {
  _id: 'staff-2b-1',
  name: 'Priya Staff',
  email: 'priya@wegrow.local',
  role: 'staff',
  permissions: ['calls:read', 'followups:update'],
  isActive: true,
};

const STAFF_READ_ONLY_USER = {
  _id: 'staff-2b-2',
  name: 'Karthik ReadOnly',
  email: 'karthik@wegrow.local',
  role: 'staff',
  permissions: ['calls:read'],
  isActive: true,
};

const STAFF_NO_CALLS_PERM = {
  _id: 'staff-2b-3',
  name: 'Meera Blocked',
  email: 'meera@wegrow.local',
  role: 'staff',
  permissions: ['leads:read'],
  isActive: true,
};

function buildCallDetailPayload(overrides = {}) {
  return {
    callSession: {
      _id: SESSION_ID,
      callQueueId: '67b100000000000000000201',
      campaignId: '67b100000000000000000301',
      campaignName: 'June Tamil Admissions',
      leadId: '67b100000000000000000401',
      studentName: 'Aravind Kumar',
      maskedMobile: '+91XXXXXX3210',
      agentId: '67b100000000000000000501',
      agentName: 'Priya Admissions AI',
      agentVersion: 2,
      attemptNumber: 1,
      direction: 'outbound',
      executionMode: 'simulated_fastapi',
      telephonyProvider: 'simulated_local_adapter',
      telephonyState: 'handover',
      status: 'completed',
      outcome: 'simulated_completed',
      conversationStage: 'handover',
      conversationLanguage: 'ta-en',
      simulatedTurnCount: 3,
      requiresHumanHandover: true,
      handoverReason: 'Fee installment schedule requested',
      optOutDetected: false,
      ambiguousRefusalDetected: false,
      followUpStatus: 'pending',
      followUpNotes: 'Initial AI note',
      followUpUpdatedAt: '2026-12-22T09:10:00.000Z',
      durationSeconds: 95,
      hangupCause: 'normal_clearing',
      failureCode: '',
      isSimulated: true,
      liveCallingEnabled: false,
      recordingEnabled: false,
      startedAt: '2026-12-22T09:00:00.000Z',
      answeredAt: '2026-12-22T09:00:04.000Z',
      endedAt: '2026-12-22T09:01:39.000Z',
      createdAt: '2026-12-22T09:00:00.000Z',
      ...(overrides.callSession || {}),
    },
    campaign: {
      _id: '67b100000000000000000301',
      name: 'June Tamil Admissions',
      status: 'active',
      language: 'ta-en',
      startDateKey: '2026-12-01',
      endDateKey: '2026-12-31',
      ...(overrides.campaign || {}),
    },
    lead: {
      _id: '67b100000000000000000401',
      studentName: 'Aravind Kumar',
      maskedMobile: '+91XXXXXX3210',
      course: 'Full Stack Web Development',
      qualification: 'B.Sc Computer Science',
      preferredLanguage: 'ta-en',
      status: 'interested',
      doNotCall: false,
      consentStatus: 'granted',
      ...(overrides.lead || {}),
    },
    agent: {
      _id: '67b100000000000000000501',
      name: 'Priya Admissions AI',
      roleTitle: 'Admissions Counsellor AI',
      primaryLanguage: 'ta-en',
      activeVersion: 2,
      ...(overrides.agent || {}),
    },
    attempts: overrides.attempts ?? [
      {
        _id: 'att-1',
        attemptNumber: 1,
        status: 'completed',
        adapterMode: 'simulated_fastapi',
        providerName: 'simulated_local_adapter',
        providerCallId: 'sim_call_ref_001',
        providerHangupCode: 'normal_clearing',
        durationSeconds: 95,
        startedAt: '2026-12-22T09:00:00.000Z',
        endedAt: '2026-12-22T09:01:39.000Z',
        failureCode: '',
        failureReason: '',
      },
    ],
    turnsCount: overrides.turnsCount ?? 2,
  };
}

const SAMPLE_TURNS = [
  {
    _id: 'turn-doc-1',
    turnId: 'turn-1',
    turnSequence: 1,
    role: 'assistant',
    content: 'Vanakkam! Welcome to WeGrow Skill Campus. Is this a good time to speak?',
    language: 'ta-en',
    conversationStage: 'greeting',
    citedKnowledgeIds: ['kb-course-1'],
    requiresHumanHandover: false,
    optOutDetected: false,
    createdAt: '2026-12-22T09:00:08.000Z',
  },
  {
    _id: 'turn-doc-2',
    turnId: 'turn-2',
    turnSequence: 2,
    role: 'student',
    content: 'Yes, Full Stack course duration and installment details sollunga.',
    language: 'ta-en',
    conversationStage: 'course_guidance',
    citedKnowledgeIds: [],
    requiresHumanHandover: true,
    handoverReason: 'Fee installment schedule requested',
    optOutDetected: false,
    speechMetadata: {
      isSpeechTurn: true,
      inputAudioFormat: 'wav',
      ttsAudioFormat: 'wav',
      ttsDurationMs: 1450,
      outputAudioSha256: 'abc12345def67890',
    },
    outcomeSummary: {
      interestLevel: 'high',
      studentQualification: 'B.Sc Computer Science',
      preferredBatchOrMode: 'Weekend Batch',
      summaryNotes: 'Student interested in Full Stack Web Development; asked for counselor fee plan.',
    },
    createdAt: '2026-12-22T09:00:25.000Z',
  },
];

function renderCallDetail(initialRoute = `/calls/${SESSION_ID}`) {
  return render(
    <MemoryRouter initialEntries={[initialRoute]}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}

describe('Module 8 Phase 2B – Call Detail Page, Transcript Viewer & Follow-up Form', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearCsrfToken();
  });

  it('renders Admin Call Detail view with masked mobile, attempt providerCallId, outcome summary, handover badge, and zero sensitive tokens/audio', async () => {
    const payloadWithExtraUnsafeFields = buildCallDetailPayload({
      callSession: {
        rawMobile: '9876543210',
        normalizedMobile: '+919876543210',
        dialedMobileHash: 'secret_dialed_hash_xyz',
        pendingTurnLeaseToken: 'secret_turn_lease_tok',
        terminationClaimToken: 'secret_term_claim_tok',
      },
      lead: {
        rawMobile: '9876543210',
        normalizedMobile: '+919876543210',
      },
      attempts: [
        {
          _id: 'att-sec-1',
          attemptNumber: 1,
          status: 'completed',
          adapterMode: 'simulated_fastapi',
          providerName: 'simulated_local_adapter',
          providerCallId: 'sim_call_ref_sec_99',
          providerHangupCode: 'normal_clearing',
          durationSeconds: 95,
          dialedMobileHash: 'secret_attempt_hash_xyz',
          startedAt: '2026-12-22T09:00:00.000Z',
          endedAt: '2026-12-22T09:01:39.000Z',
        },
      ],
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-admin' } };
      if (url === `/calls/${SESSION_ID}`) return { data: payloadWithExtraUnsafeFields };
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: payloadWithExtraUnsafeFields.callSession,
            turns: SAMPLE_TURNS,
            pagination: { limit: 50, afterSequence: 0, returnedCount: 2 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const { container } = renderCallDetail();

    expect(await screen.findByRole('heading', { name: 'Call Details' })).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent(
      /Simulated Mode – Live Calling and Recording Disabled/i
    );
    expect(screen.getByText(`Call Reference: ${SESSION_ID}`)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back to call history/i })).toHaveAttribute(
      'href',
      '/calls'
    );

    const studentSection = screen.getByRole('region', { name: 'Student Details' });
    expect(studentSection).toHaveTextContent('Aravind Kumar');
    expect(studentSection).toHaveTextContent('+91XXXXXX3210');

    const attemptsSection = screen.getByRole('region', { name: 'Attempt History' });
    expect(attemptsSection).toHaveTextContent('sim_call_ref_sec_99');
    expect(attemptsSection).toHaveTextContent('Attempt 1');

    const outcomeSection = await screen.findByRole('region', {
      name: 'Conversation Outcome Summary',
    });
    expect(outcomeSection).toHaveTextContent('high');
    expect(outcomeSection).toHaveTextContent('Weekend Batch');

    expect(container.querySelector('audio')).toBeNull();
    expect(container.querySelector('video')).toBeNull();
    expect(container.textContent).not.toContain('9876543210');
    expect(container.textContent).not.toContain('secret_dialed_hash_xyz');
    expect(container.textContent).not.toContain('secret_attempt_hash_xyz');
    expect(container.textContent).not.toContain('secret_turn_lease_tok');
    expect(container.textContent).not.toContain('secret_term_claim_tok');
  });

  it('allows Staff with calls:read in read-only follow-up mode when followups:update is missing, and blocks users without calls:read', async () => {
    const getSpy = vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_READ_ONLY_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-ro' } };
      if (url === `/calls/${SESSION_ID}`) return { data: buildCallDetailPayload() };
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: buildCallDetailPayload().callSession,
            turns: [],
            pagination: { limit: 50, afterSequence: 0, returnedCount: 0 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallDetail();
    expect(await screen.findByRole('heading', { name: 'Call Details' })).toBeInTheDocument();
    expect(screen.getByText(/Read-only view/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save follow-up/i })).not.toBeInTheDocument();
    expect(await screen.findByText('No conversation turns recorded')).toBeInTheDocument();

    // User without calls:read gets Access Restricted and never fetches call details
    getSpy.mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_NO_CALLS_PERM } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-blocked' } };
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallDetail();
    expect(await screen.findByRole('heading', { name: /access restricted/i })).toBeInTheDocument();
    expect(getSpy).not.toHaveBeenCalledWith(`/calls/${SESSION_ID}`, expect.anything());
  });

  it('handles HTTP 403, HTTP 404, initial loading, and API error + Retry states on CallDetailPage', async () => {
    const user = userEvent.setup();
    let mode = 'pending';
    let resolvePending;
    const pendingPromise = new Promise((resolve) => {
      resolvePending = resolve;
    });

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_READ_WRITE_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-err' } };
      if (url === `/calls/${SESSION_ID}`) {
        if (mode === 'pending') return pendingPromise;
        if (mode === '403') {
          const err = new Error('Forbidden');
          err.response = {
            status: 403,
            data: { message: 'Forbidden: Staff is not assigned to this campaign.' },
          };
          throw err;
        }
        if (mode === '404') {
          const err = new Error('Not found');
          err.response = { status: 404, data: { message: 'CallSession not found.' } };
          throw err;
        }
        if (mode === '500') {
          const err = new Error('Server error');
          err.response = { status: 500, data: { message: 'Temporary database error.' } };
          throw err;
        }
        return { data: buildCallDetailPayload({ attempts: [] }) };
      }
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: buildCallDetailPayload().callSession,
            turns: [],
            pagination: { limit: 50, afterSequence: 0, returnedCount: 0 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    // 1) Loading -> 500 error -> Retry -> Empty attempts state
    renderCallDetail();
    expect(await screen.findByLabelText('Loading call details')).toBeInTheDocument();

    mode = '500';
    resolvePending(
      Promise.reject(
        Object.assign(new Error('Temp fail'), {
          response: { status: 500, data: { message: 'Temporary database error.' } },
        })
      )
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary database error.');

    mode = 'ok';
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No call attempt records available for this session.')).toBeInTheDocument();

    // 2) 403 from backend
    mode = '403';
    renderCallDetail();
    expect(
      await screen.findByText('Forbidden: Staff is not assigned to this campaign.')
    ).toBeInTheDocument();

    // 3) 404 from backend
    mode = '404';
    renderCallDetail();
    expect(await screen.findByRole('heading', { name: 'Call Session Not Found' })).toBeInTheDocument();
  });

  it('orders transcript chronologically, deduplicates pagination turns, prevents concurrent Load More requests, and retries transcript errors', async () => {
    const user = userEvent.setup();
    let initialShouldFail = true;
    let loadMoreShouldFail = true;
    let resolveDelayedLoadMore;
    const delayedLoadMorePromise = new Promise((resolve) => {
      resolveDelayedLoadMore = resolve;
    });
    let delayedPhase = false;
    const turnRequests = [];

    const page1Reversed = [SAMPLE_TURNS[1], SAMPLE_TURNS[0]];
    const page2Turns = [
      // Deliberate duplicate sequence 2 to confirm deduplication alongside sequence 3
      SAMPLE_TURNS[1],
      {
        _id: 'turn-doc-3',
        turnId: 'turn-3',
        turnSequence: 3,
        role: 'assistant',
        content: 'I have flagged your request for a human admissions counsellor callback.',
        language: 'en',
        conversationStage: 'handover',
        citedKnowledgeIds: [],
        requiresHumanHandover: true,
        optOutDetected: false,
        createdAt: '2026-12-22T09:00:35.000Z',
      },
    ];

    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/auth/me') return { data: { user: ADMIN_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-tr' } };
      if (url === `/calls/${SESSION_ID}`) {
        return { data: buildCallDetailPayload({ turnsCount: 3 }) };
      }
      if (url === `/calls/${SESSION_ID}/turns`) {
        const params = config?.params || {};
        turnRequests.push(params);

        if ((params.afterSequence || 0) === 0) {
          if (initialShouldFail) {
            initialShouldFail = false;
            const err = new Error('Transcript unavailable');
            err.response = { status: 503, data: { message: 'Transcript store busy.' } };
            throw err;
          }
          return {
            data: {
              callSession: buildCallDetailPayload().callSession,
              turns: page1Reversed,
              pagination: { limit: 50, afterSequence: 0, returnedCount: 2 },
            },
          };
        }

        if (loadMoreShouldFail) {
          loadMoreShouldFail = false;
          const err = new Error('Page 2 failed');
          err.response = { status: 500, data: { message: 'Failed loading older page.' } };
          throw err;
        }

        if (delayedPhase) {
          return delayedLoadMorePromise;
        }

        return {
          data: {
            callSession: buildCallDetailPayload().callSession,
            turns: page2Turns,
            pagination: { limit: 50, afterSequence: 2, returnedCount: 2 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallDetail();

    // Initial error -> Retry
    const transcriptSection = await screen.findByRole('region', {
      name: 'Conversation Transcript',
    });
    expect(await within(transcriptSection).findByRole('alert')).toHaveTextContent(
      'Transcript store busy.'
    );
    await user.click(within(transcriptSection).getByRole('button', { name: 'Retry' }));

    // Chronological order verified (#1 before #2 despite reversed API order)
    const list = await within(transcriptSection).findByRole('list', {
      name: 'Transcript turns list',
    });
    await waitFor(() => {
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expect(items[0]).toHaveTextContent('#1');
      expect(items[0]).toHaveTextContent('AI Counsellor');
      expect(items[1]).toHaveTextContent('#2');
      expect(items[1]).toHaveTextContent('Student');
      expect(items[1]).toHaveTextContent(/Simulated Speech:\s*wav/i);
    });

    // Load more error -> Retry with delayed in-flight guard preventing duplicate request
    await user.click(within(transcriptSection).getByRole('button', { name: 'Load More Turns' }));
    expect(await within(transcriptSection).findByRole('alert')).toHaveTextContent(
      'Failed loading older page.'
    );

    delayedPhase = true;
    const retryMoreBtn = within(transcriptSection).getByRole('button', { name: 'Retry' });
    await user.click(retryMoreBtn);
    await user.click(within(transcriptSection).getByRole('button', { name: /loading more turns/i }));

    // Only one afterSequence: 2 call in flight
    expect(turnRequests.filter((p) => p.afterSequence === 2)).toHaveLength(2);

    resolveDelayedLoadMore({
      data: {
        callSession: buildCallDetailPayload().callSession,
        turns: page2Turns,
        pagination: { limit: 50, afterSequence: 2, returnedCount: 2 },
      },
    });

    // Deduplicated to exactly 3 unique turns in order #1, #2, #3 and Load More hides
    await waitFor(() => {
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(3);
      expect(items[0]).toHaveTextContent('#1');
      expect(items[1]).toHaveTextContent('#2');
      expect(items[2]).toHaveTextContent('#3');
    });
    expect(
      within(transcriptSection).queryByRole('button', { name: /load more turns/i })
    ).not.toBeInTheDocument();
  });

  it('validates Follow-up 600-char limit, preserves entered values on failure, prevents duplicate submit, and refreshes CallDetail on success', async () => {
    const user = userEvent.setup();
    let detailFetchCount = 0;
    let currentFollowUpStatus = 'pending';
    let currentFollowUpNotes = 'Initial AI note';
    let patchFailOnce = true;
    let resolveDelayedPatch;
    const delayedPatchCalls = [];

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_READ_WRITE_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-fu' } };
      if (url === `/calls/${SESSION_ID}`) {
        detailFetchCount += 1;
        return {
          data: buildCallDetailPayload({
            callSession: {
              followUpStatus: currentFollowUpStatus,
              followUpNotes: currentFollowUpNotes,
            },
          }),
        };
      }
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: buildCallDetailPayload().callSession,
            turns: [],
            pagination: { limit: 50, afterSequence: 0, returnedCount: 0 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    const patchSpy = vi.spyOn(api, 'patch').mockImplementation(async (url, body) => {
      delayedPatchCalls.push({ url, body });
      if (patchFailOnce) {
        patchFailOnce = false;
        const err = new Error('Conflict');
        err.response = { status: 500, data: { message: 'Follow-up save failed temporarily.' } };
        throw err;
      }
      return new Promise((resolve) => {
        resolveDelayedPatch = resolve;
      });
    });

    renderCallDetail();

    const followUpSection = await screen.findByRole('region', { name: 'Follow-up Tracking' });
    expect(screen.queryByLabelText(/due date/i)).not.toBeInTheDocument();

    const statusSelect = within(followUpSection).getByLabelText('Follow-up Status');
    const notesTextarea = within(followUpSection).getByLabelText('Follow-up Notes');
    const saveButton = within(followUpSection).getByRole('button', { name: 'Save Follow-up' });

    // 1) > 600 characters validation blocks PATCH cleanly
    fireEvent.change(notesTextarea, { target: { value: 'a'.repeat(601) } });
    expect(within(followUpSection).getByTestId('followup-notes-count')).toHaveTextContent(
      '601 / 600'
    );
    await user.click(saveButton);
    expect(await within(followUpSection).findByRole('alert')).toHaveTextContent(
      'Follow-up notes cannot exceed 600 characters.'
    );
    expect(patchSpy).not.toHaveBeenCalled();

    // 2) Failed PATCH preserves entered values
    await user.selectOptions(statusSelect, 'scheduled');
    fireEvent.change(notesTextarea, { target: { value: 'Callback requested at 5pm.' } });
    expect(within(followUpSection).getByTestId('followup-notes-count')).toHaveTextContent(
      '26 / 600'
    );
    await user.click(saveButton);

    expect(await within(followUpSection).findByRole('alert')).toHaveTextContent(
      'Follow-up save failed temporarily.'
    );
    expect(statusSelect).toHaveValue('scheduled');
    expect(notesTextarea).toHaveValue('Callback requested at 5pm.');

    // 3) Retry PATCH with rapid double click -> single request + refreshes call details
    expect(detailFetchCount).toBe(1);
    const beforeSuccessDetailCount = detailFetchCount;
    await user.click(saveButton);
    await user.click(within(followUpSection).getByRole('button', { name: /saving/i }));
    expect(delayedPatchCalls).toHaveLength(2); // 1 failed + 1 in-flight

    currentFollowUpStatus = 'scheduled';
    currentFollowUpNotes = 'Callback requested at 5pm.';
    resolveDelayedPatch({
      data: {
        callSession: {
          ...buildCallDetailPayload().callSession,
          followUpStatus: 'scheduled',
          followUpNotes: 'Callback requested at 5pm.',
        },
      },
    });

    expect(await within(followUpSection).findByRole('status')).toHaveTextContent(
      'Follow-up status updated successfully.'
    );
    expect(delayedPatchCalls[1]).toEqual({
      url: `/calls/${SESSION_ID}/followup`,
      body: {
        followUpStatus: 'scheduled',
        followUpNotes: 'Callback requested at 5pm.',
      },
    });
    await waitFor(() => {
      expect(detailFetchCount).toBeGreaterThan(beforeSuccessDetailCount);
    });
  });

  it('supports seamless navigation between /calls View Details and /calls/:callSessionId Back to Call History', async () => {
    const user = userEvent.setup();
    const listItem = buildCallDetailPayload().callSession;

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_READ_WRITE_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-nav' } };
      if (url === '/calls') {
        return {
          data: {
            items: [listItem],
            pagination: { page: 1, limit: 20, total: 1, pages: 1 },
          },
        };
      }
      if (url === `/calls/${SESSION_ID}`) {
        return { data: buildCallDetailPayload() };
      }
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: listItem,
            turns: SAMPLE_TURNS,
            pagination: { limit: 50, afterSequence: 0, returnedCount: 2 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallDetail('/calls');
    const detailLink = await screen.findByRole('link', { name: /view details/i });
    await user.click(detailLink);

    expect(await screen.findByRole('heading', { name: 'Call Details' })).toBeInTheDocument();
    const backLink = screen.getByRole('link', { name: /back to call history/i });
    await user.click(backLink);

    expect(await screen.findByRole('heading', { name: 'Call History' })).toBeInTheDocument();
  });

  it('handles missing optional fields safely, gates Campaign links on campaigns:read, and supports all four follow-up statuses', async () => {
    const sparsePayload = {
      callSession: {
        _id: SESSION_ID,
        status: 'prepared',
        telephonyState: 'not_applicable',
        outcome: 'pending',
        followUpStatus: 'not_required',
        followUpNotes: '',
        maskedMobile: '+91XXXXXX0001',
        requiresHumanHandover: false,
        optOutDetected: false,
        startedAt: null,
        answeredAt: null,
        endedAt: null,
        durationSeconds: null,
      },
      campaign: {
        _id: '67b100000000000000000309',
        name: 'Unlinked Staff Campaign',
        status: 'active',
        language: 'ta',
      },
      lead: null,
      agent: null,
      attempts: [],
      turnsCount: 1,
    };

    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/auth/me') return { data: { user: STAFF_READ_WRITE_USER } };
      if (url === '/auth/csrf-token') return { data: { csrfToken: 'csrf-sparse' } };
      if (url === `/calls/${SESSION_ID}`) return { data: sparsePayload };
      if (url === `/calls/${SESSION_ID}/turns`) {
        return {
          data: {
            callSession: sparsePayload.callSession,
            turns: [
              {
                _id: 'turn-sparse-1',
                turnId: 't-sparse-1',
                turnSequence: 1,
                role: 'assistant',
                content: 'Hello from WeGrow Skill Campus.',
                createdAt: null,
              },
            ],
            pagination: { limit: 50, afterSequence: 0, returnedCount: 1 },
          },
        };
      }
      throw new Error(`Unexpected GET ${url}`);
    });

    renderCallDetail();

    expect(await screen.findByRole('heading', { name: 'Call Details' })).toBeInTheDocument();

    // Staff without campaigns:read sees campaign name as text, not a link
    const campaignSection = screen.getByRole('region', { name: 'Campaign and Agent' });
    expect(campaignSection).toHaveTextContent('Unlinked Staff Campaign');
    expect(
      within(campaignSection).queryByRole('link', { name: 'Unlinked Staff Campaign' })
    ).not.toBeInTheDocument();
    expect(campaignSection).not.toHaveTextContent('v—');

    // Sparse turn without timestamp/language renders cleanly
    expect(await screen.findByText('Hello from WeGrow Skill Campus.')).toBeInTheDocument();

    // All four follow-up statuses present in select
    const statusSelect = screen.getByLabelText('Follow-up Status');
    const optionValues = Array.from(statusSelect.options).map((o) => o.value);
    expect(optionValues).toEqual(['pending', 'scheduled', 'completed', 'not_required']);
  });
});
