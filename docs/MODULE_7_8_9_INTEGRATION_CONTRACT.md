WeGrow Voice AI – Revised Module 7–8–9 Integration Contract Document

Status: Planning & Joint Contract Alignment ONLY. Zero source files, database schemas, environment variables, or configuration files were modified. All nine master safety flags remain false (LIVE_CALLING_ENABLED, RECORDING_ENABLED, STT_ENABLED, TTS_ENABLED, LLM_ENABLED, OPENAI_ENABLED, SARVAM_ENABLED, DIRECT_DB_ACCESS_ENABLED, RUN_OPENAI_MANUAL_TEST). Ownership:

Developer A: Modules 1–7 (Auth/RBAC including shared permissions.js, Leads, Campaigns, Knowledge/Agents, Conversation/Speech Engine, Telephony Integration & /api/calls/* Core APIs).
Developer B: Modules 8–9 (Call History/Transcript/Follow-Up UI, Reports API & UI /api/reports/*, Admin permission backfill migration for reports:read/reports:export, Live Dashboard Call Analytics & Activation).
1. API Endpoints, Ownership & Per-API Contracts
#	Provider Module	Consumer Module	Method & Endpoint	Request Schema (Query / Body)	Response Schema	Auth & Permissions
1	M7 (Dev A)	M8, M9, Admin UI	POST /api/calls/queue/enqueue	{ campaignId, leadId, agentId, idempotencyKey, maxAttempts?, cooldownMinutes?, nextAttemptAt?, policy? }	200: { idempotentReplay, queueItem }	JWT/Cookie + CSRF + Admin + calls:dispatch
2	M7 (Dev A)	M7 Worker, Admin UI	POST /api/calls/queue/dispatch-next	{ campaignId?, workerId, leaseDurationMs?, dispatchIdempotencyKey, simulationFailureMode?, mode? }	200: { acquired, idempotentReplay, queueItem, callSession, callAttempt }	JWT/Cookie + CSRF + Admin + calls:dispatch
3	M7 (Dev A)	M8 UI, Admin	POST /api/calls/:callSessionId/cancel	{ reason?: string(<=300) }	200: { callSession, callAttempt, callQueue } (409 if already terminal)	JWT/Cookie + CSRF + Admin + calls:dispatch
4	M7 (Dev A)	M7 Ops / Admin	POST /api/calls/recover-stale	{ campaignId?, limit?(1..200) }	200: { recoveredQueueCount, recoveredSessionCount, recoveredItems }	JWT/Cookie + CSRF + Admin + calls:dispatch
5	M7 (Dev A)	M8 UI, M9	GET /api/calls	Query: page, limit(1..100), campaignId?, leadId?, agentId?, status?, telephonyState?, followUpStatus?, requiresHumanHandover?, optOutDetected?, dateFrom?, dateTo?, search?	200: { items: CallSessionSummary[], pagination: { page, limit, total, pages } }	JWT/Cookie + calls:read (Staff scoped to assignedStaff)
6	M7 (Dev A)	M8 UI	GET /api/calls/:callSessionId	Path: callSessionId (ObjectId)	200: { callSession, campaign, lead: MaskedLeadSummary, agent: AgentSummary, attempts: CallAttempt[], turnsCount }	JWT/Cookie + calls:read (Staff scoped to assignedStaff)
7	M6/M7 (Dev A)	M8 UI	GET /api/calls/:callSessionId/turns	Query: limit(1..100, def 50), afterSequence(>=0)	200: { callSession, turns: ConversationTurn[], pagination } (Existing M6 Step 5C)	JWT/Cookie + calls:read (Staff scoped to assignedStaff)
8	M6 (Dev A)	M7 Runtime, Sim UI	POST /api/calls/:callSessionId/turns	{ turnId, studentMessage, language? }	200: { idempotentReplay, recoveredPartialFailure, callSession, studentTurn, assistantTurn } (Existing)	JWT/Cookie + CSRF + Admin + calls:dispatch
9	M6 (Dev A)	M7 Runtime, Sim UI	POST /api/calls/:callSessionId/speech-turns	Multipart: audio (<=1 MiB) + { turnId, audioFormat, sampleRate, channels, languageHint?, ... }	200: { idempotentReplay, outputAudioBase64, callSession, studentTurn, assistantTurn, speechMetadata } (Existing)	JWT/Cookie + CSRF + Admin + calls:dispatch
10	M7 (Dev A)	M8 Follow-Up UI	PATCH /api/calls/:callSessionId/followup	{ followUpStatus: 'pending'|'scheduled'|'completed'|'not_required', followUpNotes?: string(<=600) }	200: { callSession } (updates CallSession only; PII redacted)	JWT/Cookie + CSRF + followups:update (Staff scoped to assignedStaff)
11	M7 (Dev A)	Python Bridge	POST /api/internal/call-events	Canonical webhook payload (providerName, providerEventId, providerCallId, callSessionId, correlationId, engineProcessInstanceId, engineStartedAt, telephonyState, sequenceNumber, etc.)	200: { accepted: true, idempotentReplay, processingStatus, callSessionId, telephonyState, callQueueStatus } (409 WEBHOOK_PAYLOAD_CONFLICT on hash mismatch)	HMAC-SHA256 (INTERNAL_SERVICE_SECRET) + Mongo InternalAuthNonce (CSRF exempt)
12	M3/M7 (Dev A)	M8 UI	POST /api/leads/:id/opt-out	{ reason?: string } (Existing M3 + M7 active-call/queue cancel propagation)	200: { lead }	JWT/Cookie + CSRF + leads:opt_out (Admin & Staff)
13	M2 base (Dev A) → M9 live (Dev B)	M9 Dashboard UI	GET /api/dashboard/overview	Query: range: 'today'|'7d'|'30d'|'all'	200: { moduleAvailability, kpis, callAnalytics, campaignOverview, recentActivities, ... } (M7 leaves calls: false; M9 sets calls: true)	JWT/Cookie + Admin + dashboard:read
14	M9 (Dev B)	M9 Reports UI	GET /api/reports/overview	Query: range?, dateFrom?, dateTo?, campaignId?, agentId?, includeSimulated?(true)	200: { isSimulatedOnly, summary, callsByDay, outcomeBreakdown, languageBreakdown, handoverOptOutStats, campaignComparison }	JWT/Cookie + Admin + reports:read
15	M9 (Dev B)	M9 Reports UI	GET /api/reports/export	Query: format: 'csv'|'xlsx', type: 'calls'|'followups'|'campaigns', dateFrom?, dateTo?, campaignId?	Streamed CSV/XLSX (spreadsheet.js formula-safe, maskedMobile only, zero raw audio/hashes)	JWT/Cookie + Admin + reports:export

(Python /internal/v1/calls/* and /webhooks/telephony/{provider}/events are owned exclusively by Developer A in Module 7; Modules 8 & 9 never call Python directly.)

2. Canonical Request & Response JSON Structures
A. CallSessionSummary (GET /api/calls, GET /api/calls/:id, PATCH /api/calls/:id/followup)
json
{
  "_id": "67b1...",
  "callQueueId": "67b1...",
  "campaignId": "67b1...",
  "campaignName": "June Admissions Drive",
  "leadId": "67b1...",
  "studentName": "Synthetic Student",
  "maskedMobile": "+91XXXXXX1234",
  "agentId": "67b1...",
  "agentName": "WeGrow Priya AI",
  "agentVersion": 1,
  "attemptNumber": 1,
  "direction": "outbound",
  "executionMode": "simulated_fastapi",
  "telephonyProvider": "simulated_local_adapter",
  "telephonyState": "completed",
  "status": "completed",
  "outcome": "simulated_completed",
  "conversationStage": "course_guidance",
  "conversationLanguage": "ta-en",
  "simulatedTurnCount": 3,
  "requiresHumanHandover": false,
  "handoverReason": "",
  "optOutDetected": false,
  "ambiguousRefusalDetected": false,
  "followUpStatus": "pending",
  "followUpNotes": "",
  "followUpUpdatedAt": null,
  "durationSeconds": 42,
  "hangupCause": "normal_clearing",
  "failureCode": "",
  "isSimulated": true,
  "liveCallingEnabled": false,
  "recordingEnabled": false,
  "startedAt": "2026-12-21T08:00:00.000Z",
  "answeredAt": "2026-12-21T08:00:04.000Z",
  "endedAt": "2026-12-21T08:00:46.000Z",
  "createdAt": "2026-12-21T08:00:00.000Z"
}

Excluded from all responses: dialedMobileHash, mobileHash, pendingTurnLeaseToken, requestPayloadHash, raw phone numbers, and raw audio.

B. Module 9 Activation Payload Shapes (dashboardService.js, campaignService.js)
During Module 7: moduleAvailability.calls === false, callAnalytics.available === false, and Campaign.callMetrics.available === false (existing placeholder behavior preserved).
Upon Module 9 Activation (Dev B):
GET /api/dashboard/overview:
moduleAvailability.calls: true
kpis: { totalCalls, connectedCalls, interestedStudents, pendingFollowUps } ({ available: true, value, requiredModule })
callAnalytics: { available: true, requiredModule: 'Calling & Telephony', isSimulatedOnly: true, callsByDay: [{ dateKey, total, connected }], connectionBreakdown: { answered, busy, noAnswer, failedOrCancelled }, outcomes: [{ state, count }], avgDurationSec }
recentActivities.calls: [{ _id, campaignName, maskedMobile, telephonyState, status, durationSeconds, requiresHumanHandover, optOutDetected, isSimulated: true, createdAt }]
GET /api/campaigns / GET /api/campaigns/:id:
callMetrics / campaignOverview.items[*]: { available: true, requiredModule: 'Calling & Telephony', totalCalls, completedCalls, remainingCalls, callStatsAvailable: true }
3. Database Ownership, Fields & Relationships

Consistent with the approved Module 7 Final Corrected Implementation Plan:

Collection	Owner	Relationship Keys	Consumed by M8 / M9
call_sessions	M6/M7 (Dev A)	callQueueId, campaignId, campaignLeadId, leadId, agentId, agentVersionId	M8: List, detail, canonical per-call follow-up (followUpStatus, followUpNotes, followUpUpdatedBy, followUpUpdatedAt, requiresHumanHandover, handoverReason), status badges.
M9: KPI & chart aggregations (status, telephonyState, durationSeconds, answeredAt, optOutDetected, requiresHumanHandover, isSimulated).
call_attempts	M6/M7 (Dev A)	callSessionId, callQueueId, campaignId, leadId	M8: Per-attempt timeline inside GET /api/calls/:id.
M9: Attempt/retry rate & failure-code metrics.
call_queue	M6/M7 (Dev A)	campaignId, leadId, agentId, activeSessionId	M9: remainingCalls counts per campaign (pending, leased, dispatching, retry_scheduled, prepared).
conversation_turns	M6 (Dev A)	callSessionId, campaignId, leadId, agentId	M8: Ordered transcript display via GET /api/calls/:id/turns (speechMetadata format/duration/SHA-256 badges, citedKnowledgeIds, zero raw audio).
M9: outcomeSummary.interestLevel & language breakdown. (No call_transcripts collection.)
provider_webhook_events	M7 (Dev A)	callSessionId, callAttemptId	Internal deduplication ({ providerName, providerEventId }, payloadHash) & troubleshooting only; not queried by M8/M9 UIs.
internal_auth_nonces	M7 (Dev A)	Standalone TTL ledger	Internal HMAC replay protection ({ scope, nonce }, TTL expiresAt); not queried by M8/M9.
leads, campaigns, ai_agents, users, audit_logs	M1–M5 (Dev A)	Referenced by IDs above	Lead name/course/DNC, Campaign name/assignedStaff, Agent name/version, User Admin permissions backfill (M9 migration).

Confirmed: No call_transcripts and no duplicate human_handovers collections exist or will be created.

4. Call Statuses & Lifecycle Alignment

All three modules use identical approved Module 7 values:

CallSession.status: ['prepared', 'blocked', 'interrupted', 'completed', 'cancelled', 'failed']
CallSession.telephonyState (15 states): ['not_applicable', 'initiating', 'initiated', 'ringing', 'answered', 'in_progress', 'handover', 'opted_out', 'completed', 'busy', 'no_answer', 'rejected', 'failed', 'cancelled', 'interrupted']
Failure Mappings Preserved: network_error → failed (SIMULATED_NETWORK_ERROR), provider_timeout → interrupted (SIMULATED_PROVIDER_TIMEOUT), mid_call_disconnect → interrupted (SIMULATED_MID_CALL_DISCONNECT).
M6 Turn Eligibility Precedence Preserved: 409 SESSION_OPTED_OUT → 409 SESSION_HANDOVER_REQUIRED (blocks permanently mid-call and post-hangup) → 409 SESSION_NOT_ELIGIBLE.
Module 9 Counting Definitions:
Connected: telephonyState in ['answered', 'in_progress', 'handover', 'opted_out', 'completed'] (or answeredAt !== null).
Completed Campaign Calls: CallQueue.status === 'completed' (or CallSession.status === 'completed').
Remaining Campaign Calls: CallQueue.status in ['pending', 'leased', 'dispatching', 'retry_scheduled', 'prepared'].
Pending Follow-Ups: CallSession.followUpStatus in ['pending', 'scheduled'].
5. Authentication, RBAC & Staff Isolation
Shared permissions.js Updates (Owned by Developer A):
Add PERMISSIONS.REPORTS_READ = 'reports:read' and PERMISSIONS.REPORTS_EXPORT = 'reports:export' to PERMISSIONS and ALL_PERMISSIONS.
Keep both strictly excluded from STAFF_ASSIGNABLE_PERMISSIONS (Admin only).
Existing permission constants, role defaults for Staff, and all existing tests remain preserved.
Existing Admin Synchronization / Migration (Owned by Developer B in Module 9):
Developer B provides an idempotent sync/migration script/hook in Module 9 so already-persisted Admin User documents receive reports:read and reports:export cleanly without overwriting Staff or custom Admin accounts.
Permission Gates:
calls:read (Admin & Staff) → GET /api/calls, GET /api/calls/:id, GET /api/calls/:id/turns (Staff restricted server-side to campaign.assignedStaff, maskedMobile only).
followups:update (Admin & Staff) → PATCH /api/calls/:id/followup (Staff restricted to campaign.assignedStaff; updates CallSession follow-up fields only).
leads:opt_out (Admin & Staff) → POST /api/leads/:id/opt-out (existing M3 permission; triggers M7 active-call/queue opt-out cancellation).
calls:dispatch, dashboard:read, leads:update, reports:read, reports:export → Admin only.
6. Error Codes & Retry Behaviour (Shared Across M7–M9)
503 TRANSACTIONS_UNSUPPORTED: Fail-closed standalone MongoDB guard; M8/M9 surface clear configuration error without non-transactional fallback.
503 LIVE_CALLING_DISABLED / SAFETY_LOCK_VIOLATION: Keep simulation mode banners active; real vendor actions blocked.
409 WEBHOOK_PAYLOAD_CONFLICT / 200 ignored_duplicate / 200 ignored_out_of_order: Internal M7 webhook contract (providerEventId canonical SHA-256 payloadHash check + monotonic sequenceNumber).
409 SESSION_HANDOVER_REQUIRED / SESSION_OPTED_OUT / SESSION_NOT_ELIGIBLE: Enforced by M6/M7 turn routes; reflected by M8 badges/follow-up controls.
403 FORBIDDEN / 404 CALL_SESSION_NOT_FOUND: Standard Staff campaign-scoping / missing record responses across M7–M9.
7. Cross-Module Coordination Points & Backward Compatibility
Pre-Seeded Admin Accounts (reports:read / reports:export): Handled cleanly by Developer A adding the constants in permissions.js + Developer B providing the idempotent Admin permission sync in Module 9.
Existing Dashboard/Campaign Regression Assertions: Existing backend/frontend suites assert moduleAvailability.calls === false and callMetrics.available === false. Developer A preserves calls: false throughout Module 7; Developer B activates calls: true & callMetrics.available = true strictly inside Module 9 alongside synchronized test updates.
CSV/XLSX Export Safety (Module 9): GET /api/reports/export must reuse spreadsheet.js formula-injection escaping, bounded 500-row cursors, and emit maskedMobile only (zero raw phones, hashes, or raw audio).
Follow-Up vs Lead.status Ownership: PATCH /api/calls/:id/followup updates only CallSession. Student Do-Not-Call uses POST /api/leads/:id/opt-out (leads:opt_out), and Admin Lead conversion uses PATCH /api/leads/:id (leads:update).
8. Handshake Summary: Who Implements What
Developer A (Modules 1–7, including Auth/RBAC permissions.js):
Adds REPORTS_READ & REPORTS_EXPORT (Admin-only) to permissions.js without breaking Modules 1–6 tests.
Implements Module 7 telephony abstraction, simulated provider, /api/internal/call-events (canonical payloadHash, post-abort 11000 recovery, InternalAuthNonce), pause/cancel/uncertain-restart recovery, CallSession follow-up fields, /api/calls/* REST APIs (keeping moduleAvailability.calls: false & callMetrics.available: false), M7 Python/Node tests, and API_DOCUMENTATION.md / DATABASE_DOCUMENTATION.md.
Developer B (Modules 8–9):
Module 8: Implements /calls and /calls/:id pages, transcript viewer consuming GET /api/calls/:id/turns (ConversationTurn), follow-up controls (PATCH /api/calls/:id/followup), Staff scoped views (maskedMobile), and adds to: '/calls' in QuickActionsBar.jsx.
Module 9: Implements idempotent existing-Admin permission sync for reports:read & reports:export, /api/reports/overview & /api/reports/export, /reports page, full CallAnalyticsPanel.jsx charts + RecentActivitiesFeed.jsx calls stream + CampaignOverviewTable.jsx call metrics, activates moduleAvailability.calls = true & callMetrics.available = true, and updates dashboard/campaign tests cleanly.

(Frontend UI, live providers, PSTN/SIP, recording, and Redis remain excluded from Module 7; all 9 safety flags remain false.)