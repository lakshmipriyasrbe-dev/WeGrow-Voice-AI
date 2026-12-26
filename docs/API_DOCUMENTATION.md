# WeGrow Voice AI — API Documentation

> **Status:** Modules 1–9 (Authentication, Dashboard, Lead Management, Campaign Management, Knowledge & AI Agent Management, Simulation-Only Speech/Conversation Pipeline, Simulation-Only Telephony Orchestration, Call History UI, and Reports/Analytics & Export API/UI) Implemented & Verified with all nine master safety flags locked `false`.

## 1. Service Boundaries & Security

- **React Frontend -> Node.js Backend (`/api/*`):**
  - Browser authentication uses `HttpOnly`, `SameSite` cookies (`COOKIE_SAME_SITE=lax` by default; `none` + `Secure=true` supported for cross-site deployment).
  - State-changing browser requests (including `POST /api/auth/login`) validate `Origin` / `Referer` against `CORS_ORIGIN` and verify a **signed, session-bound double-submit CSRF token** (`X-CSRF-Token` bound to `HttpOnly` `wg_csrf_sid` cookie and rotated upon login).
- **Postman / API Testing (`Authorization: Bearer <token>`):**
  - Send `X-Auth-Client: bearer` on `POST /api/auth/login` (non-browser clients without `Origin`/cookies) to receive a JWT in the JSON response body, then pass `Authorization: Bearer <token>`.
- **Node.js Backend -> Python FastAPI (`/internal/v1/*`):** Implemented with HMAC-SHA256 + timestamp + nonce replay protection (simulation-only; zero MongoDB access in Python).
- **Telephony Provider -> Python FastAPI (`/webhooks/telephony/*`):** Implemented for the local simulated telephony adapter only (all external vendor adapters remain disabled fail-closed stubs).

## 2. Module 1 – Authentication, Users & Audit Logs (Implemented)

### Health & Readiness
- `GET /api/health` – Service health and readiness check (`200 OK` when connected, or `503 Service Unavailable` when disconnected or when `?scope=step5c` is requested against a non-transactional standalone MongoDB deployment). Returns sanitized capability metadata without exposing database URIs or credentials:
  - `capabilities.databaseConnected`, `capabilities.transactionsSupported`, `capabilities.step5cProtectedProcessingReady`, `capabilities.mongodbTopology` (`replica_set` \| `sharded` \| `standalone` \| `replica_set_non_primary` \| `disconnected`)
  - `readiness.overall`, `readiness.step5cProtectedProcessing` (`ready` \| `unavailable`), and `readiness.step5cReasonCode: "TRANSACTIONS_UNSUPPORTED"` when unavailable.

### Authentication (`/api/auth`)
- `GET /api/auth/csrf-token` – Issues/reuses `HttpOnly` CSRF session binding cookie (`wg_csrf_sid`) and returns a signed `csrfToken`
- `POST /api/auth/login` – Rate-limited login (`express-rate-limit`). Validates `Origin` + pre-login CSRF (or Bearer API mode), verifies `bcryptjs` hash, sets `HttpOnly` auth cookie, rotates CSRF binding, and writes `LOGIN_SUCCESS` / `LOGIN_FAILED` audit log
- `POST /api/auth/logout` – Revokes current JWT `jti` in `revoked_tokens`, clears cookies, and writes `LOGOUT` audit log
- `GET /api/auth/me` – Returns current authenticated user profile and permissions

### User Management (`/api/users` — Admin Role + Permissions Required)
- `GET /api/users` – Paginated user list with optional `role`, `isActive`, and `search` filters (`users:read`)
- `POST /api/users` – Create Admin or Staff user with 12–128 char passphrase validation (`users:create`)
- `PATCH /api/users/:id` – Update name, role, permissions, active status, or password (`users:update`). Protects the last active Admin and increments `tokenVersion` on security-sensitive changes to invalidate prior tokens

### Audit Logs (`/api/audit-logs` — Admin Role + `audit_logs:read` Required)
- `GET /api/audit-logs` – Paginated security & admin audit trail with `action`, `status`, `actorEmail`, `resourceType`, and optional `includeNonAuthoritative=true` filters. Resolves Module 5 fenced audit authority against canonical owners and durable `OperationCommitLedger` while preserving legacy Module 1–4 logs (`effectiveAuthority: 'legacy'`)

### Module 2 – Admin Dashboard (`/api/dashboard` — Admin Role + `dashboard:read` Required)
- `GET /api/dashboard/overview?range=today|7d|30d|all` – Returns live `teamSummary`, `securitySummary`, sanitized `recentActivities.securityEvents`, live `Lead Management` metrics, live `Campaign Management` metrics, live `AI Agent Management` metrics (`aiAgentOverview.summary`, `aiAgentOverview.knowledgeSummary`, sanitized `recentActivities.aiAgents`), and Module 9-activated `Call Analytics` (`moduleAvailability.calls = true`, `callAnalytics.available = true`, `isSimulatedOnly: true` while safety flags remain `false`)

### Module 3 – Lead Management (`/api/leads`)
- `GET /api/leads/template?format=xlsx|csv` (`leads:read`) – Download sample `.xlsx` or `.csv` lead import template (formula-injection protected)
- `GET /api/leads/uploads` (`Admin` + `leads:import`) – Paginated history of uploaded import files
- `POST /api/leads/import/preview` (`Admin` + `leads:import`) – `multipart/form-data` upload (`file` + optional `columnMapping`). Validates file content, normalizes mobile numbers, checks intra-file & DB duplicates, stages preview in TTL `import_previews`, and returns preview without modifying `leads`
- `POST /api/leads/import/confirm` (`Admin` + `leads:import`) – Idempotent confirmation (`{ uploadFileId, duplicatePolicy: 'skip' | 'update', idempotencyKey? }`). Creates new leads (`consentStatus: 'unknown'`), applies duplicate policy, and never reactivates opted-out leads
- `GET /api/leads` (`leads:read`) – Paginated lead list with `search`, `status`, `course`, `language`, `source`, `doNotCall`, `consentStatus` filters
- `GET /api/leads/:id` (`leads:read`) – Get single lead record
- `POST /api/leads` (`Admin` + `leads:create`) – Create single lead manually with mobile normalization & `409` duplicate check
- `PATCH /api/leads/:id` (`Admin` + `leads:update`) – Update lead details (protects opted-out leads from silent reactivation)
- `POST /api/leads/:id/opt-out` (`leads:opt_out` — Admin & Staff) – Mark lead as Do-Not-Call (`doNotCall: true`, `status: 'opted_out'`, `consentStatus: 'opted_out'`)

### Module 4 – Campaign Management (`/api/campaigns`)
- **Permissions & Scoping:**
  - `campaigns:read` – Admin views all campaigns; Staff views **only** campaigns where their user ID is in `assignedStaff` (`403` otherwise).
  - `campaigns:read` + `leads:read` – Required to view campaign leads (`GET /api/campaigns/:id/leads`). Staff receive server-masked mobile numbers (`+91XXXXXX1234`), `consentStatus`, and only allowlisted fields (`rawMobile`, full `normalizedMobile`, `hasVerifiedCallingConsent`, `notes`, `consentSource`, `consentRecordedAt`, `consentEvidenceRef`, `optOutReason`, `uploadFileId`, and internal audit fields are stripped server-side for Staff; Admin retains `normalizedMobile` and `hasVerifiedCallingConsent`).
  - `Admin` + `campaigns:create` / `campaigns:update` – Required for creating, editing, staff assignment (active Staff with `campaigns:read` only), lifecycle transitions, lead selection preview/commit, and membership removal.
- **Endpoints:**
  - `GET /api/campaigns/staff-options` (`Admin` + `campaigns:create` | `campaigns:update`) – Returns active assignable Staff options.
  - `GET /api/campaigns` (`campaigns:read`) – Paginated campaign list (`search`, `status`, `language`) with live eligibility & consent analytics.
  - `POST /api/campaigns` (`Admin` + `campaigns:create`) – Creates campaign in `status: 'draft'`, normalizing `startDateKey`/`endDateKey` in `callingWindow.timezone` (`Asia/Kolkata` default).
  - `GET /api/campaigns/:id` (`campaigns:read`) – Campaign details, staff, eligibility/consent analytics, and activated `callMetrics` (`available: true`, `isSimulatedOnly: true` while safety flags remain `false`).
  - `PATCH /api/campaigns/:id` (`Admin` + `campaigns:update`) – Updates metadata, schedule, calling window, or `assignedStaff[]` (blocked on `completed`/`cancelled` terminal campaigns and rejects direct `status` changes).
  - `POST /api/campaigns/:id/activate` (`Admin` + `campaigns:update`) – Atomic `draft -> active` transition. Rejects pre-start (`BEFORE_START_DATE`) or post-end (`AFTER_END_DATE`) activation in `callingWindow.timezone`, calculates live eligible count server-side, and requires explicit `{ confirmEmpty: true }` if `eligibleLeads === 0`.
  - `POST /api/campaigns/:id/pause` / `resume` / `complete` / `cancel` (`Admin` + `campaigns:update`) – Atomic conditional lifecycle transitions (`409` on concurrent/invalid state conflicts; `resume` enforces `today <= endDateKey`).
  - `GET /api/campaigns/:id/leads` (`campaigns:read` + `leads:read`) – Paginated live-evaluated members (`eligibility=all|eligible|excluded`, `search`, `leadStatus`, `consentStatus`) with server-side Staff PII masking.
  - `POST /api/campaigns/:id/leads/preview` (`Admin` + `campaigns:update`) – Dry-run selection (`mode: 'individual'` max `500` IDs; `mode: 'filter'` max `10,000` matched leads processed via `500`-row cursors). Never writes to `campaign_leads` or `leads`; separates structural eligibility from verified calling consent (`consentStatus: 'unknown'` never authorizes outbound calling).
  - `POST /api/campaigns/:id/leads` (`Admin` + `campaigns:update`) – Bounded `500`-row batch cursor insertion preserving unique `(campaignId, leadId)` membership, skipping duplicates & opted-out/DNC/invalid/converted leads without modifying `leads`. If a later batch fails, preserves earlier completed batches, returns HTTP `500` with `partialFailure: true` + accurate `summary`, and supports safe idempotent retry without duplicates.
  - `DELETE /api/campaigns/:id/leads/:leadId` (`Admin` + `campaigns:update`) – Removes `campaign_leads` membership only without deleting/modifying the `Lead`.

### Module 5 – Knowledge & AI Agent Management (`/api/knowledge`, `/api/agents`)
- **Permissions & RBAC:**
  - `Admin` (`knowledge:read`, `knowledge:create`, `knowledge:update`, `agents:read`, `agents:create`, `agents:update`, `agents:test`) — Full management, drafting, revision, approval, archival, Agent lifecycle, recovery, version history, and deterministic Test Preview.
  - `Staff` (`knowledge:read`, `agents:read` only) — Strictly read-only access to `approved` Knowledge versions and operational (`active`, `synced`, `isOperational: true`) AI Agents using server-side allowlist projection (`403` for drafts, archives, mutations, version history, recovery, or test preview).
- **Knowledge Endpoints (`/api/knowledge`):**
  - `GET /api/knowledge/series` – List & search Knowledge Series (`type`, `language`, `search`).
  - `POST /api/knowledge/series` (`Admin`) – Idempotent creation of a Knowledge Series + v1 draft (`idempotencyKey` required).
  - `GET /api/knowledge/series/:seriesId` – View series details and version history (Staff sees `approved` versions only).
  - `POST /api/knowledge/series/:seriesId/revisions` (`Admin`) – Create a new draft revision (enforces one draft per series + global `OperationIdempotency`).
  - `POST /api/knowledge/series/:seriesId/recover` (`Admin`) – Flush pending ledger outbox and recover interrupted series allocations without reusing version numbers.
  - `GET /api/knowledge` – List/search Knowledge versions (`status`, `type`, `language`, `seriesId`, `search`).
  - `GET /api/knowledge/:id` – Get single Knowledge version (`403` if non-approved for Staff).
  - `PATCH /api/knowledge/:id` (`Admin`) – Edit a `draft` Knowledge version (`409 KNOWLEDGE_IMMUTABLE` for approved/archived).
  - `POST /api/knowledge/:id/approve` (`Admin`) – Fenced atomic `draft -> approved` approval + `OperationCommitLedger` entry.
  - `POST /api/knowledge/:id/archive` (`Admin`) – Fenced atomic `approved -> archived` archival (blocked while `activeAgentRefs` or `pendingReservations` exist).
  - `POST /api/knowledge/:id/recover` (`Admin`) – Reconcile `pendingLedgerOutbox` on a Knowledge version.
- **AI Agent Endpoints (`/api/agents`):**
  - `GET /api/agents` – List & search AI Agents (`status`, `language`, `search`; Staff restricted to operational active synced Agents).
  - `POST /api/agents` (`Admin`) – Create AI Agent in `draft` status with locked compliance guardrails + immutable `AiAgentVersion` v1 snapshot.
  - `GET /api/agents/:id` – Get Agent details (Staff restricted to operational active Agents with strict field allowlist).
  - `PATCH /api/agents/:id` (`Admin`) – Update Agent configuration & linked approved Knowledge versions, creating an immutable `AiAgentVersion` snapshot (active Agents atomically reserve & swap KB refs).
  - `POST /api/agents/:id/activate` (`Admin`) – Atomic `draft|inactive -> active` transition requiring `>= 1` approved synced Knowledge version, deterministic KB reservation/promotion, and `OperationCommitLedger` commit.
  - `POST /api/agents/:id/deactivate` / `archive` (`Admin`) – Atomic lifecycle transitions releasing `activeAgentRefs` and creating version snapshots.
  - `GET /api/agents/:id/versions` (`Admin`) – Paginated committed `AiAgentVersion` history.
  - `POST /api/agents/:id/recover` (`Admin`) – Flush `pendingLedgerOutbox`, recover expired fenced operations (or roll back safely if target KB archived), and reconcile secondary version refs.
  - `POST /api/agents/:id/test-preview` (`Admin` + `agents:test`) – Deterministic rule-based text simulation ONLY (no OpenAI/LLM, STT/TTS, or telephony calls), applying locked compliance guardrails and approved linked Knowledge entries.

## 3. Python FastAPI AI Engine (`ai-engine/` — Module 6 Step 3 Simulation Foundation)

> **Security Boundary:** FastAPI never connects directly to MongoDB business collections, never validates lead consent independently, and never enables live telephony, OpenAI, Sarvam, STT/TTS, or call recording in Step 3.

- **System Health & Readiness:**
  - `GET /health` – Service liveness, active mode (`simulated`), and locked safety flags (`liveCallingEnabled: false`, `recordingEnabled: false`, `sttEnabled: false`, `ttsEnabled: false`, `llmEnabled: false`, `directDbAccessEnabled: false`).
  - `GET /ready` – Readiness probe verifying configuration safety locks and `SimulatedTelephonyAdapter.check_health()`.
- **Local Simulation-Only Endpoints (`/simulation/v1/*` — Local-Dev Loopback Only):**
  > Fail-closed default (`SIMULATION_ENDPOINTS_ENABLED=false`, `APP_ENV=unconfigured`). Enforces `require_local_simulation_guard`: returns consistent HTTP `403 SIMULATION_ACCESS_FORBIDDEN` unless `APP_ENV` is explicitly a permitted local-development environment (`development` or `test`), `SIMULATION_ENDPOINTS_ENABLED=true`, `TELEPHONY_PROVIDER=simulated`, and the direct socket peer address is loopback (`127.0.0.1` or `::1`; untrusted `X-Forwarded-For` headers are ignored). Always blocked in `staging`, `production`, or invalid/missing configurations.
  - `POST /simulation/v1/sessions` – Initializes an ephemeral simulated call session, validates language (`ta` | `en` | `ta-en`) and approved knowledge snapshot inputs, and drives `SimulatedTelephonyAdapter` transitions (`initiated -> ringing -> answered` or deterministic failure scenarios).
  - `POST /simulation/v1/sessions/{call_session_id}/events` – Processes a deterministic placeholder conversation event (`isSimulated: true`, `placeholderConversation: true`, `llmUsed: false`).
  - `POST /simulation/v1/sessions/{call_session_id}/terminate` – Terminates/completes or injects a simulated terminal failure on a simulated session.
  - `GET /simulation/v1/sessions/{call_session_id}` – Returns simulated session lifecycle state, telephony events, and placeholder turns (with masked mobile numbers only).
- **Step 4 Internal Bridge (`/internal/v1/*` — HMAC-SHA256 Authenticated):**
  - **Canonical Signing Format (Identical in Node.js & Python):**
    `<METHOD_UPPER>\n<REQUEST_PATH_WITH_OPTIONAL_QUERY>\n<EPOCH_SECONDS>\n<NONCE>\n<BODY_SHA256_LOWER_HEX>`
  - **Required Headers:** `X-Internal-Timestamp`, `X-Internal-Nonce` (`16..128` chars), `X-Internal-Signature` (lowercase hex `HMAC-SHA256`), `X-Correlation-Id`.
  - **Security Controls:** Constant-time verification (`hmac.compare_digest` / `crypto.timingSafeEqual`), configurable clock-skew window (`INTERNAL_AUTH_MAX_SKEW_SECONDS=60`), concurrency-safe bounded `ReplayNonceStore` (`INTERNAL_REPLAY_NONCE_MAX_ENTRIES=50000`), strict non-placeholder secret (`>= 32` chars; fails closed if missing/short/placeholder). Never relies on `X-Forwarded-For`.
  - **Secret Generation, Local Setup & Rotation:** Generate high-entropy `>= 32`-byte secrets (`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`), place identical `INTERNAL_SERVICE_SECRET` in `backend/.env` and `ai-engine/.env`. During zero-downtime secret rotation: set the new secret as `INTERNAL_SERVICE_SECRET` and old secret as `INTERNAL_SERVICE_PREVIOUS_SECRET` in `ai-engine/.env` first, deploy FastAPI, update `INTERNAL_SERVICE_SECRET` in `backend/.env` and restart Node.js, then clear `INTERNAL_SERVICE_PREVIOUS_SECRET`.
  - **Implemented Endpoints:**
    - `GET /internal/v1/health` – HMAC-authenticated liveness & safety-flag verification.
    - `POST /internal/v1/calls/execute` – Validates pinned `agentConfig` / `approvedKnowledge` / `complianceMetadata` (no raw phone/PII), enforces `executionMode="simulated"`, enforces stable logical `idempotencyKey` (`exec:<callQueueId>:cycle:<n>`) + logical payload hash (`409 IDEMPOTENCY_CONFLICT` on mismatch; `idempotentReplay: true` on timeout/lost-response retry), and runs `SimulatedTelephonyAdapter`. **Single-instance limitation:** Step 4 Python idempotency & nonce stores are in-process memory and do not survive Python restarts; live/multi-worker stages will require shared persistent storage (e.g., Redis).
    - `POST /internal/v1/calls/{call_session_id}/terminate` – HMAC-authenticated simulated session termination.
    - `POST /internal/v1/calls/{call_session_id}/turns` – (Module 6 Step 5C) HMAC-authenticated single simulated turn execution via `KnowledgeGroundedConversationEngine` (runs `MockLLMProvider` while `LLM_ENABLED=false` and `OPENAI_ENABLED=false`; receives bounded history and pinned approved knowledge from Node.js without MongoDB access).

### Module 6 – Step 5C Simulated Conversation Bridge Endpoints (`/api/calls`)
- `POST /api/calls/:callSessionId/turns` (`Admin` + `calls:dispatch`) – Authenticates & validates `CallSession`, pinned active `AiAgent`/`AiAgentVersion`, approved `KnowledgeBase` versions, `Lead` DNC/consent state, and Zod turn payload (`turnId`, `studentMessage`, optional `language`). Enforces per-session turn serialization lease, idempotency (`409 TURN_IDEMPOTENCY_CONFLICT` on mismatched replay), bounded recent history forwarding (`<= 10` turns), signed HMAC call to Python `/internal/v1/calls/{call_session_id}/turns`, durable `ConversationTurn` persistence, automatic `Lead` Do-Not-Call & `CallQueue` cancellation on `optOutDetected: true`, handover flagging on `requiresHumanHandover: true`, and PII-free `AuditLog` recording.
- `GET /api/calls/:callSessionId/turns` (`calls:read`; Staff restricted to assigned campaigns) – Returns sanitized `CallSession` summary and ordered simulated `ConversationTurn` records (`limit`, `afterSequence`).

### Module 6 – Step 6C Offline Internal Speech Pipeline (Python Internal Only — No HTTP Route)
- **Architecture Option A:** `SpeechConversationPipelineService` (`ai-engine/app/speech/pipeline.py`) is an internal Python service class exercised strictly via offline integration tests (`ai-engine/tests/speech/test_speech_pipeline_step6c.py`).
- **Fail-Closed Validation & Deduplication:** Empty/whitespace transcripts (`EMPTY_STT_TRANSCRIPT`) and transcripts `> 2000` characters (`TRANSCRIPT_TOO_LONG`) raise `TranscriptValidationError` before Step 5; Step 5 hashes `StudentTurnInputContext` by `(callSessionId, turnId)` in process-local memory without caching audio bytes.

### Module 6 – Step 6D & Step 6E Node.js ↔ Python Speech-Turn Integration (`/api/calls` & `/internal/v1/calls`)
- `POST /api/calls/:callSessionId/speech-turns` (`Admin` + `calls:dispatch` + CSRF + JWT + `multer.memoryStorage()` `1 MiB` audio upload) – Validates inbound audio metadata & structural headers (`wav` PCM16 tag 1 16-bit / `pcm16` `<= 60s`, `ogg` `OggS` byte-cap structural check only), verifies MongoDB replica-set transaction support (`503 TRANSACTIONS_UNSUPPORTED` on standalone), Lead consent/DNC, active session/Agent/KB snapshots, computes normalized `inputAudioHash` (binding `callSessionId`, `turnId`, `inputAudioSha256`, media format/output parameters, `language`, `languageHint`, `mockScenario`, and `ttsMockScenario`; test scenario flags restricted strictly to `NODE_ENV=test`), enforces Case A–F replay idempotency via `speech_turn_stagings` (`409 TURN_IDEMPOTENCY_CONFLICT` on parameter mismatch), classifies terminal Python/speech validation errors including `INVALID_TTS_INPUT` and `UNSUPPORTED_VOICE` as `failed_terminal`, signs & forwards Base64-in-JSON payload to Python `POST /internal/v1/calls/{call_session_id}/speech-turns` (`15s` full response-body timeout), validates Base64/checksum/structure of returned TTS audio, promotes verified `student` + `assistant` `ConversationTurn` records + sanitized `speechMetadata` atomically (`Tx2A` + `Tx2B`), applies fenced opt-out/handover/session updates, and discards transient audio buffers from memory (no raw audio persisted; `outputAudioBase64: null` on idempotent replay/recovery).
- `POST /internal/v1/calls/{call_session_id}/speech-turns` (HMAC-SHA256 authenticated internal FastAPI endpoint) – Enforces `executionMode="simulated"`, `<= 2 MiB` JSON body cap, `<= 1 MiB` decoded audio ceiling, `SPEECH_TURN_TIMEOUT_SECONDS=15.0`, offline `MockSTTProvider` (with deterministic Step 6E Tamil/English/Tanglish KB, opt-out, ambiguous refusal, and handover test scenarios) → `1..2000`-char transcript gate → Step 5 `KnowledgeGroundedConversationEngine` (symmetric bilingual retrieval aliases) → `MockTTSProvider` → independent output audio validation while keeping all 9 master safety flags `False`.
- `GET /api/calls/:callSessionId/turns` (`calls:read`; Staff restricted to assigned campaigns) – Returns sanitized `CallSession` and ordered `ConversationTurn` history (`turnSequence` ascending, `afterSequence`/`limit` pagination) including `speechMetadata` and zero raw audio or `requestPayloadHash`.

### Step 6E Complete E2E Test Environment & Runbook
- **MongoDB Replica Set (Mandatory for Protected Step 5C/6D/6E Writes):** Standalone MongoDB fails closed with `503 TRANSACTIONS_UNSUPPORTED`. Start single-node RS for local E2E: `mongod --replSet rs0 --port 27017 --bind_ip 127.0.0.1 --dbpath <dir>` and `rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] })`. Automated suites (`speech-bridge-step6d.test.js`, `e2e-speech-step6e.test.js`) dynamically spawn isolated local replica-set (and standalone fail-closed) `mongod` instances on `127.0.0.1` using `wegrow_voice_ai_test`.
- **Python AI Engine (`ai-engine/`, Port `8000` or ephemeral loopback test port):** Startup `.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000` with `APP_ENV=test` (or `development`), `SIMULATION_ENDPOINTS_ENABLED=false`, `INTERNAL_SERVICE_SECRET` (`>= 32` non-placeholder chars), `INTERNAL_AUTH_MAX_SKEW_SECONDS=60`, `SPEECH_TURN_TIMEOUT_SECONDS=15.0`, `TELEPHONY_PROVIDER=simulated`, and all 9 safety flags (`LIVE_CALLING_ENABLED`, `RECORDING_ENABLED`, `STT_ENABLED`, `TTS_ENABLED`, `LLM_ENABLED`, `OPENAI_ENABLED`, `SARVAM_ENABLED`, `DIRECT_DB_ACCESS_ENABLED`, `RUN_OPENAI_MANUAL_TEST`) set to `false`.
- **Node.js Backend (`backend/`, Port `5000`):** Required env vars: `NODE_ENV=test`, `PORT=5000`, `MONGODB_URI`, `MONGODB_TEST_URI=mongodb://localhost:27017/wegrow_voice_ai_test`, `JWT_SECRET`, `CSRF_SECRET`, `FASTAPI_BASE_URL=http://127.0.0.1:8000`, `INTERNAL_SERVICE_SECRET` (matching Python), `INTERNAL_SERVICE_TIMEOUT_MS=5000`, `INTERNAL_SPEECH_TURN_TIMEOUT_MS=15000`, `INTERNAL_AUTH_MAX_SKEW_SECONDS=60`.
- **Verification Commands (PowerShell):**
  - Python full suite: `Set-Location D:\WeGrow-Voice-AI\ai-engine; .\.venv\Scripts\python.exe -m pytest -v`
  - Step 6E E2E suite: `Set-Location D:\WeGrow-Voice-AI\backend; node --test tests/e2e-speech-step6e.test.js`
  - Full sequential Node.js backend suite: `Set-Location D:\WeGrow-Voice-AI\backend; node --test --test-concurrency=1`

### Module 7 – Simulation-Only Telephony Orchestration, Webhooks, History & Follow-Up APIs (`/api/calls`, `/api/internal`, `/internal/v1`, `/webhooks/telephony`)

> **Safety Locks (All `false` / `simulated`):** `LIVE_CALLING_ENABLED=false`, `RECORDING_ENABLED=false`, `STT_ENABLED=false`, `TTS_ENABLED=false`, `LLM_ENABLED=false`, `OPENAI_ENABLED=false`, `SARVAM_ENABLED=false`, `DIRECT_DB_ACCESS_ENABLED=false`, `RUN_OPENAI_MANUAL_TEST=false`, `telephonyProvider="simulated"`. Dashboard `moduleAvailability.calls` and Campaign `callMetrics.available` are activated for simulation-only analytics in Module 9 (`isSimulatedOnly: true`).

- **Queue & Control Plane Endpoints (`/api/calls` — `Admin` + `calls:dispatch` + CSRF):**
  - `POST /api/calls/queue/enqueue` – Pre-dial Gate #1 compliance validation (granted consent, evidence, DNC check, active Agent/KB snapshots) and idempotent `CallQueue` insertion.
  - `POST /api/calls/queue/dispatch-next` – Acquires replica-set queue lease (`exclude` unresolved terminations and paused/cancelled campaigns), runs Gate #2 compliance check, creates `CallSession`/`CallAttempt`, invokes Python `/internal/v1/calls/execute` (`dispatchMode="async_webhook"`, explicit `callbackUrl`), and reconciles state transactionally.
  - `POST /api/calls/:callSessionId/cancel` – Manually cancels an active (`prepared`) `CallSession` inside a replica-set transaction, bumps `pendingTurnFenceToken`, clears `pendingTurnLeaseToken`, preserves `optOutDetected`/`requiresHumanHandover` precedence, closes open `CallAttempt`, cancels `CallQueue` without incrementing `logicalAttemptCycle` (preserving `pendingExecutionIdempotencyKey` until termination settles), and flushes post-commit `terminateSimulatedCall()` via Stage 2B-D claim-fenced recovery. Returns `409` if already terminal.
  - `POST /api/calls/recover-stale` – Contract-aligned stale queue/session recovery (`{ campaignId?, limit?(1..200) }` -> `{ recoveredQueueCount, recoveredSessionCount, recoveredItems }`) reusing `recoverStaleQueueOperations()` and post-commit `flushPendingProviderTerminations()`.
  - `POST /api/calls/recovery/run` – Stage 2B-D bounded recovery runner (`{ campaignId?, limit?(1..100), includeExhausted? }`) returning termination recovery summary counters (`503 TRANSACTIONS_UNSUPPORTED` on standalone MongoDB).
- **Call History & Follow-Up Endpoints (`/api/calls`):**
  - `GET /api/calls` (`calls:read`; Staff strictly scoped server-side to `campaign.assignedStaff`) – Paginated & validated `CallSessionSummary[]` list (`page`, `limit` `1..100`, `campaignId`, `leadId`, `agentId`, `status`, `telephonyState`, `followUpStatus`, `requiresHumanHandover`, `optOutDetected`, `dateFrom`, `dateTo`, bounded escaped `search` within authorized scope). Excludes raw phones, hashes, lease tokens, and claim tokens.
  - `GET /api/calls/:callSessionId` (`calls:read`; Staff scoped to `campaign.assignedStaff`) – Returns `{ callSession, campaign, lead (MaskedLeadSummary), agent (AgentSummary), attempts, turnsCount }`.
  - `PATCH /api/calls/:callSessionId/followup` (`followups:update` + CSRF; Staff scoped to `campaign.assignedStaff`) – Updates `CallSession` follow-up fields only (`followUpStatus: pending|scheduled|completed|not_required`, PII-scrubbed `followUpNotes`, `followUpUpdatedBy`, `followUpUpdatedAt`) without mutating `Lead.status`, `doNotCall`, or making closed calls AI-eligible.
- **Internal Webhook & Python Simulated Endpoints:**
  - `POST /api/internal/call-events` (HMAC-SHA256 + `InternalAuthNonce` replay guard; CSRF exempt) – Transactional webhook ingestion with canonical SHA-256 `payloadHash` conflict rejection (`409 WEBHOOK_PAYLOAD_CONFLICT`), post-abort `11000` idempotent replay, monotonic `sequenceNumber`, centralized lead opt-out propagation (`propagateLeadOptOutInTx`), and terminal webhook reconciliation for paused/cancelled sessions.
  - Python `GET /internal/v1/calls/{provider_call_id}/status`, `GET /internal/v1/calls/by-session/{call_session_id}/status`, `POST /internal/v1/calls/{call_session_id}/terminate`, `POST /internal/v1/calls/{call_session_id}/callback`, and `POST /webhooks/telephony/{provider}/events` (simulated adapter local; external vendor adapters remain disabled fail-closed stubs).

### Module 9 Phase 3B – Reports, Export & Analytics Activation (`/api/reports`, `/api/dashboard`, `/api/campaigns`)

> **Safety Notice:** All 9 master safety flags remain `false` and telephony remains `simulated` (`isSimulatedOnly: true`). Metrics reflect simulated sessions, compliance dry-runs, and simulated conversation turns only—not live telephony performance, real latency, real API cost, CSAT, or overdue SLA tracking.

- **Standard Admin Permission Sync (`syncStandardAdminReportPermissions`):**
  - Idempotently adds `reports:read` and `reports:export` only to standard Admin accounts that already hold the full pre-report standard Admin permission baseline (`dashboard:read`, `users:update`, etc.), preserving restricted/custom Admin permission sets, unrelated custom permissions, and Staff (`STAFF_ASSIGNABLE_PERMISSIONS` excludes both report permissions).
- **`GET /api/reports/overview` (`Admin` + `reports:read`):**
  - Query filters (strict Zod): `range` (`today` | `7d` | `30d` | `all`, default `7d`), custom `dateFrom` / `dateTo` (`YYYY-MM-DD` interpreted in IST `Asia/Kolkata`, or ISO-8601; conflicting `range` + `dateFrom`/`dateTo` returns `400`), `campaignId` (ObjectId), `agentId` (ObjectId), `includeSimulated` (`true` | `false`, default `true`).
  - Response: `{ generatedAt, isSimulatedOnly, filters, summary, callsByDay, outcomeBreakdown, languageBreakdown, handoverOptOutStats, followUpBreakdown, campaignComparison, agentComparison }`.
  - **Key Metric Definitions (`callAnalyticsService.js`):**
    - **Sessions vs Attempts:** `summary.totalCalls` counts `CallSession` records (including `compliance_dry_run` in audit totals); `summary.totalCallAttempts` counts `CallAttempt` separately.
    - **Connected & Connection Rate:** Connected iff `telephonyState in ['answered','in_progress','handover','opted_out','completed']` or `answeredAt != null`. `connectionRatePct = (connectedCalls / eligibleTelephonySessions) * 100`, excluding `compliance_dry_run`, `not_applicable`, and blocked pre-telephony sessions from the denominator (returns `0` when denominator is `0`).
    - **Mutually Exclusive Outcome Buckets:** `connected` takes priority over terminal failure states (`no_answer`, `busy`, `rejected`, `cancelled`, `interrupted`, `failed`, `other_not_applicable`).
    - **Duration:** `avgDurationSec` and `durationSampleCount` average valid non-null numeric durations from completed/connected `simulated_fastapi` calls only; returns `null` when `durationSampleCount === 0`.
    - **Interested Students (`distinct_lead`):** Counts distinct `leadId` values whose latest applicable assistant `ConversationTurn.outcomeSummary.interestLevel` (`high` | `medium` | `low` | `none`) is `high` or `medium`, preventing retry inflation.
    - **Actionable Pending Follow-Ups:** Counts `followUpStatus === 'scheduled'`, plus `followUpStatus === 'pending'` only on connected or `requiresHumanHandover: true` sessions; raw status totals remain available in `followUpBreakdown`. No due-date/SLA metrics exist.
    - **Language Fallback:** `CallSession.conversationLanguage` (when active turns ran or non-default) → latest `ConversationTurn.language` → `Campaign.language` → stored `CallSession.conversationLanguage` → `'unknown'`.
    - **Campaign & Agent Comparison:** Uses `CallQueue` (`completed` vs `ACTIVE_QUEUE_STATUSES`), `CallSession`, and `AiAgent` without retry double-counting or fabricated CSAT/quality scores.
- **`GET /api/reports/export` (`Admin` + `reports:export`):**
  - Supports `format` (`csv` | `xlsx`, default `csv`), `type` (`calls` | `followups` | `campaigns`, default `calls`), plus the same overview filters.
  - Enforces a strict **5,000-row cap**: exceeding 5,000 rows returns HTTP `400` (`code: 'EXPORT_LIMIT_EXCEEDED'`) without truncation or success audit logging.
  - Processes records in 500-row bounded batches, applies `sanitizeCellForExport` formula escaping to all CSV/XLSX cells, exports `maskedMobile` only, redacts PII from free-text notes/reasons, excludes transcripts/audio/hashes/tokens, sets `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and logs `AuditLog` `REPORT_EXPORTED` on success.
- **Activated Dashboard & Campaign Call Analytics:**
  - `GET /api/dashboard/overview` now sets `moduleAvailability.calls = true`, activates `callAnalytics`, live KPIs (`totalCalls`, `connectedCalls`, `interestedStudents`, `pendingFollowUps` using identical definitions), privacy-safe `recentActivities.calls`, and campaign queue stats (`completedCalls`, `remainingCalls`, `callStatsAvailable: true`).
  - `GET /api/campaigns` & `GET /api/campaigns/:id` activate `analytics.callMetrics` (`available: true`, `isSimulatedOnly: true`).

## 4. Module 9 Phase 3C Frontend & Future Modules
- **Module 9 Phase 3C Frontend Reports & Charts UI (Implemented):** Full `/reports` analytics dashboard (`ReportsPage.jsx`), filters, SVG trend/outcome visualizations, campaign & agent comparison tables, follow-up analytics, CSV/XLSX export controls, and live Dashboard/Campaign call analytics activation.
- **PHP Website Integration (Optional future):** `POST /api/integrations/php-leads`