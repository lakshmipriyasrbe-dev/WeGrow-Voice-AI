# WeGrow Voice AI — Module 6 Architecture & Technical Plan
**Step 1: AI Calling & Python FastAPI Engine (Planning Only — No Implementation)**

> **Project Root:** `D:\WeGrow-Voice-AI`  
> **Status:** Planning Only (`Step 1`). Modules 1–5 remain untouched and stable.  
> **Important Notice:** No Python files, Node.js routes, MongoDB collections, React pages, OpenAI calls, or telephony subscriptions were created or modified in this step.

---

## 1. Existing Architecture Assessment

Inspection of the current repository confirms strong foundations across Modules 1–5:

- **Backend Control Plane (`backend/src/`):**
  - **Authentication & RBAC:** Cookie-based HTTP-only JWT (`wg_auth`) with `tokenVersion`, `RevokedToken` `jti` blacklisting, signed double-submit CSRF (`wg_csrf_sid` + `X-CSRF-Token`), `Origin` checks, and `requireRole` / `requirePermission` (`permissions.js`).
  - **Already Reserved Calling Permissions:** [permissions.js](file:///d:/WeGrow-Voice-AI/backend/src/config/permissions.js) already defines `calls:read` and `followups:update` (assigned to Staff & Admin). A new Admin-only permission (`calls:dispatch` or `calls:manage`) is needed for starting/stopping automated campaign queues and test dials.
  - **Lead & Consent Integrity:** [Lead.js](file:///d:/WeGrow-Voice-AI/backend/src/models/Lead.js) and [campaignEligibility.js](file:///d:/WeGrow-Voice-AI/backend/src/utils/campaignEligibility.js) enforce unique E.164 `+91XXXXXXXXXX` (`normalizedMobile`), `doNotCall`, `status: 'opted_out'`, and separate `isCampaignEligible` from `hasVerifiedCallingConsent` (requiring `consentStatus === 'granted'` plus non-empty `consentSource` and `consentEvidenceRef`).
  - **Campaigns & Schedules:** [Campaign.js](file:///d:/WeGrow-Voice-AI/backend/src/models/Campaign.js) and [campaignSchedule.js](file:///d:/WeGrow-Voice-AI/backend/src/utils/campaignSchedule.js) enforce `Asia/Kolkata` calendar date keys (`startDateKey`, `endDateKey`), `callingWindow` (`startTime`, `endTime`, `timezone`, `allowedDays`), and bounded `500`-row batching (`CampaignLead`). **Gap:** `Campaign` does not yet hold an `aiAgentId` link or calling retry policy.
  - **AI Agents & Immutable Knowledge:** Module 5 guarantees `AiAgent.isOperational === true` only when `status === 'active'`, `syncStatus === 'synced'`, no `pendingOperation` or `pendingLedgerOutbox` exists, and at least one approved immutable `KnowledgeBase` version is linked. `AiAgent` permanently locks 5 compliance guardrails (`enforceDoNotCall`, `requireConsentVerification`, `honorOptOutImmediately`, `forbidUnapprovedFeesOrDiscounts`, `forbidPlacementGuarantees`).
  - **Dashboard & Audit:** [dashboardService.js](file:///d:/WeGrow-Voice-AI/backend/src/services/dashboardService.js) already reserves `moduleAvailability.calls = false`, `kpis` (`totalCalls`, `connectedCalls`, `interestedStudents`, `pendingFollowUps`), `callAnalytics`, and `recentActivities.calls`. [canonicalAudit.js](file:///d:/WeGrow-Voice-AI/backend/src/utils/canonicalAudit.js) + `OperationCommitLedger` handle standalone MongoDB fenced audit consistency.
- **Python AI Engine (`ai-engine/`):**
  - Currently an empty scaffold containing only [requirements.txt](file:///d:/WeGrow-Voice-AI/ai-engine/requirements.txt) and [.env.example](file:///d:/WeGrow-Voice-AI/ai-engine/.env.example) (`INTERNAL_SERVICE_SECRET`, `NODE_CALLBACK_URL`, `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_REALTIME_MODEL`, `TELEPHONY_PROVIDER=simulated`, `DEFAULT_CALLING_TIMEZONE=Asia/Kolkata`).

---

## 2. Proposed System Architecture Diagram

```mermaid
flowchart TB
  subgraph Client["React + Vite Frontend (Port 5173/5174)"]
    UI_Dash["Admin Calling Dashboard & Analytics"]
    UI_Camp["Campaign Calling Monitor & Queue"]
    UI_Hist["Call History, Transcript & Follow-Up Views"]
  end

  subgraph Node["Node.js + Express Control Plane (Port 5000)"]
    Auth["Cookie Auth + CSRF + RBAC Middleware"]
    PreDial["Compliance & Consent Gatekeeper"]
    QueueOrch["CallQueue Dispatcher & Retry Engine"]
    CallAPI["Call History, Follow-Up & Callback APIs"]
    AuditDash["PII-Free AuditLog & Dashboard Metrics"]
  end

  subgraph Mongo["Standalone MongoDB (wegrow_voice_ai)"]
    CoreCols["users, leads, campaigns, campaign_leads, ai_agents, knowledge_base"]
    CallCols["call_queue, call_sessions, call_attempts, call_transcripts, call_webhooks, human_handovers"]
  end

  subgraph Python["Python + FastAPI AI Engine (Port 8000)"]
    InternalAPI["Signed /internal/v1/* Control APIs"]
    VoiceOrch["Voice Session Runtime (Guardrails + Context)"]
    STT["STT Provider (Tamil / English / Tanglish)"]
    LLM["OpenAI LLM (Grounded KB + Tool Calling)"]
    TTS["TTS Provider (Tamil / Indian English)"]
    TelAdapter["BaseTelephonyAdapter (Simulated -> India Provider)"]
  end

  subgraph External["External Services"]
    Provider["Telephony Provider (Exotel / Plivo / Twilio)"]
    Student["Student Phone"]
    ObjStore["Encrypted Recording Storage (S3 / Object Store)"]
  end

  Client -- "HTTPS + HttpOnly Cookie + X-CSRF-Token" --> Auth
  Auth --> PreDial
  Auth --> QueueOrch
  Auth --> CallAPI
  PreDial --> CoreCols
  QueueOrch --> CallCols
  CallAPI --> CallCols
  CallAPI --> AuditDash

  QueueOrch -- "Signed HMAC HTTP (/internal/v1/calls/dispatch)" --> InternalAPI
  InternalAPI --> VoiceOrch
  VoiceOrch <--> STT
  VoiceOrch <--> LLM
  VoiceOrch <--> TTS
  VoiceOrch <--> TelAdapter

  TelAdapter -- "REST Outbound Dial / Transfer" --> Provider
  Provider <--> Student
  Provider -- "Signed Webhooks & Audio WebSocket" --> TelAdapter
  TelAdapter -- "Signed Callbacks (/api/internal/call-events)" --> CallAPI
  Provider -. "Recording Media (External Storage Only)" .-> ObjStore
```

---

## 3. Component & Responsibility Boundaries

### A. React + Vite Frontend (Module 6 vs. Later Modules)
- **Included in Module 6 UI:**
  - Campaign Calling Controls (assign operational `AiAgent` to Campaign, start/pause calling queue, view eligibility vs. verified-consent readiness).
  - **Call History & Call Details** (`/calls`, `/calls/:id`) — paginated logs, outcome filtering, Staff phone-masking (`+91XXXXXX1234`), and **Transcript Viewer**.
  - **Follow-Up Queue Updates** (`followups:update`) — Admin/Staff update callback notes and mark follow-ups completed.
  - **Admin Dashboard Call Analytics** (`moduleAvailability.calls = true`, enabling Recharts panels for calls by day, outcomes, connection rate, average duration, and live `recentActivities.calls`).
- **Deferred Beyond Module 6 Initial Release (or Optional Phase 2 Enhancement):**
  - Real-time live audio listen-in / barge-in dashboard (requires WebRTC/audio streaming bridge).
  - External Audio Recording Streaming UI (requires finalized encrypted S3/object storage lifecycle & compliance retention setup).
  - Deep executive BI export reports (CSV/PDF multi-campaign attribution reporting).

### B. Node.js + Express Backend (System of Record & Authority)
Node.js **exclusively owns** business truth and eligibility:
1. **Business Auth & RBAC:** Enforces Admin vs. assigned Staff permissions (`calls:read`, `followups:update`, Admin `calls:dispatch`) and masks mobile numbers for Staff.
2. **Pre-Dial Eligibility & Consent Gate:** Atomically re-verifies Lead DNC, opt-out status, verified calling consent (`consentStatus === 'granted'` + evidence), Campaign active status, and `Asia/Kolkata` calling window before enqueuing or dispatching.
3. **Configuration Pinning:** Resolves the pinned `AiAgent` (`isOperational === true`) and immutable `approved` `KnowledgeBase` entries and passes an exact pinned runtime snapshot to FastAPI.
4. **Queue & Retry Scheduling:** Manages `CallQueue`, atomic worker leases, frequency caps, retry backoff, and cancellation on opt-out or campaign pause/cancel.
5. **Callback Authority & Side Effects:** Receives idempotent signed callbacks from FastAPI (`/api/internal/call-events`) to persist `CallSession`, `CallAttempt`, `CallTranscript`, `HumanHandover`, update `Lead` status (especially instant `doNotCall: true` / `opted_out`), update Dashboard metrics, and record PII-free `AuditLog` entries.

### C. Python + FastAPI AI Engine (Real-Time Execution Plane)
Python **never** independently decides lead eligibility or writes directly to `users`, `leads`, `campaigns`, `ai_agents`, or `knowledge_base`:
1. **Transport Protocol Recommendation:**
   - **Node.js <-> FastAPI:** Use **signed synchronous REST (`HTTPS` + HMAC-SHA256)** for command dispatch (`/internal/v1/calls/dispatch`, `/terminate`) and signed asynchronous REST webhooks for call events (`/api/internal/call-events`). This is simple, debuggable, retryable, and avoids brittle long-lived Node-to-Python socket state.
   - **Telephony Provider <-> FastAPI:** Use **REST webhooks** for call signaling (`ringing`, `answered`, `dtmf`, `completed`, `recording_ready`) **combined with WebSocket media streaming** (when streaming audio for real-time AI voice turns) behind `BaseTelephonyAdapter`.
2. **AI Runtime Responsibilities:**
   - Manage ephemeral per-call `AgentRuntimeSession` memory (audio buffers, barge-in cancellation, conversation history window).
   - Detect Tamil (`ta`), English (`en`), or Tanglish (`ta-en`) speech and adapt response register.
   - Constrain LLM strictly to the pinned `AiAgent` instructions and pinned approved `KnowledgeBase` payload passed by Node.js.
   - Detect live student opt-out, silence, barge-in interruption, and human escalation triggers.
   - Execute provider-agnostic hangup/transfer via `BaseTelephonyAdapter` and post signed transcripts, summaries, and structured outcomes to Node.js.

---

## 4. Service Communication Flow Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Admin as Admin / Scheduler
  participant Node as Node.js Backend
  participant DB as MongoDB
  participant FastAPI as Python FastAPI Engine
  participant Provider as Telephony Provider
  participant Student as Student Phone

  Admin->>Node: POST /api/campaigns/:id/calling/enqueue
  Node->>DB: Verify Campaign active + Agent operational + Lead verified consent
  Node->>DB: Insert CallQueue items (unique idempotencyKey per campaign/lead)
  Note over Node,DB: Scheduler Worker leases eligible CallQueue item within IST calling window
  Node->>DB: Acquire atomic CallQueue lease & create CallSession / CallAttempt (queued)
  Node->>FastAPI: POST /internal/v1/calls/dispatch (HMAC + pinned Agent & KB snapshot)
  FastAPI->>FastAPI: Verify HMAC signature & pre-check guardrails
  FastAPI->>Provider: Initiate Outbound Call (webhook + optional WebSocket stream URL)
  Provider-->>FastAPI: 202 Accepted (providerCallId)
  FastAPI-->>Node: 202 Dispatched (providerCallId)
  Provider->>Student: Rings student phone
  Student-->>Provider: Answers call
  Provider->>FastAPI: Webhook: answered + Open Audio Media WebSocket
  FastAPI->>Node: POST /api/internal/call-events (CALL_ANSWERED, eventId)
  FastAPI->>Provider: Stream AI Greeting + Disclosure TTS Audio
  loop Conversational Turns (Barge-In Supported)
    Student-->>Provider: Speaks Tamil / English / Tanglish
    Provider-->>FastAPI: Audio Stream Chunks
    FastAPI->>FastAPI: STT -> Guardrail/Opt-Out Check -> OpenAI Grounded LLM -> TTS
    FastAPI-->>Provider: Stream Synthesized Reply Chunks
  end
  alt Student Requests Opt-Out
    FastAPI->>Node: POST /api/internal/call-events (OPT_OUT_DETECTED)
    Node->>DB: Atomic Lead update (doNotCall=true, status=opted_out) + cancel queued retries
  end
  Provider->>FastAPI: Webhook: call_ended (duration, hangup cause)
  FastAPI->>FastAPI: OpenAI JSON Summarization & Outcome Extraction
  FastAPI->>Node: POST /api/internal/call-events (CALL_COMPLETED, transcript, summary, outcome)
  Node->>DB: Persist CallTranscript, finalize CallSession/CallAttempt, update Lead & Retry Queue, write AuditLog
```

---

## 5. AI Conversation Architecture & OpenAI Evaluation

### A. Pipeline (`STT -> LLM -> TTS`) vs. OpenAI Realtime (`Speech-to-Speech`)

| Dimension | Cascaded Pipeline (`STT -> OpenAI LLM -> TTS`) | OpenAI Realtime Speech-to-Speech (`gpt-4o-realtime` / `realtime-mini`) |
| :--- | :--- | :--- |
| **Response Latency** | ~700 ms – 1,400 ms (with streaming STT + chunked TTS) | ~350 ms – 700 ms (native audio-to-audio streaming) |
| **Tamil & Tanglish Quality** | **Superior control:** Can pair Indic-tuned STT/TTS (e.g., Sarvam AI Tamil/Tanglish voices) with OpenAI LLM text reasoning | Generic multilingual accent; mixed Tamil script + Indian English code-switching ("Tanglish") pronouncing & recognition vary significantly |
| **Knowledge Grounding & Auditability** | **High:** Exact STT transcript inspected before & after LLM call; deterministic regex/classifier opt-out & guardrail checks before TTS speaks | Harder to intercept bad audio mid-stream before user hears it; requires dual moderation |
| **Estimated AI Cost / Min** | **Lower & predictable:** OpenAI `gpt-4o-mini` text ($0.15/1M in, $0.60/1M out ~₹0.05/min) + Indic STT/TTS (~₹1.90–₹2.30/min total) | Higher per-minute audio token billing (OpenAI audio output ~$20/1M tokens ~ $0.024/min on mini tiers + audio input ~$10/1M tokens; flagship tiers significantly higher) |
| **Implementation Complexity** | Moderate (3 modular streaming adapters) | High audio codec bridging (G.711 mu-law/A-law <-> PCM16 WebSocket resampling + strict session limits) |

**Architecture Recommendation:**
Adopt **Cascaded Streaming Pipeline (`STT -> OpenAI GPT-4o-mini -> TTS`) as the primary production path**, wrapped behind a clean `VoicePipeline` abstraction in FastAPI so an `OpenAIRealtimeAdapter` can be evaluated optionally later once Indian telephony media streaming is live.

### B. OpenAI Models & Responsibilities (No API Calls Made in Step 1)
1. **Primary Conversational Brain (`gpt-4o-mini`):** Handles Tamil, English, and Tanglish instructions, approved KnowledgeBase grounding, and structured tool calls (`record_enquiry_fields`, `trigger_opt_out`, `request_human_handover`, `end_call`). Low cost ($0.15/1M input, $0.60/1M output) with sub-second text streaming.
2. **Escalated Reasoning / Post-Call Extraction (`gpt-4o-mini` or `gpt-4o` JSON Schema mode):** Extracts structured outcome classification, qualification, interested course, and summary after hangup cleanly.
3. **Speech Recognition (`STT`):** Evaluate **Sarvam AI** (~₹0.49–₹0.50/min INR) or **Deepgram Nova-3** (~$0.0043–$0.0077/min) for Tamil/Tanglish telephony audio vs. OpenAI `gpt-transcribe` ($0.0045/min file) / `gpt-live-transcribe` ($0.017/min streaming) as fallback. *(Note: legacy `whisper-1` has scheduled deprecation notices in OpenAI lifecycle docs.)*
4. **Speech Synthesis (`TTS`):** Evaluate **Sarvam AI Bulbul** (₹2.00 per 1,000 chars, ~₹1.40–₹1.80/min) or **Google Cloud Neural2/WaveNet Tamil** for natural Tamil-English voice cadence vs. OpenAI audio endpoints (`tts-1` transitioning toward newer unified audio APIs).

---

## 6. Telephony Provider Evaluation (India)

| Criteria | Exotel | Plivo | Twilio | Knowlarity | Ozonetel |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Indian Numbers & Local Routing** | Native Indian DIDs & virtual numbers | Strong global + India SIP/enterprise tiers | Restricted local Indian outbound CLIs; strict rules | Native Indian enterprise numbers | Native Indian carrier pathways |
| **Outbound & Inbound APIs** | Full REST Voice/Connect APIs | Full REST Voice APIs | Programmable Voice API + TwiML | Cloud telephony & click-to-call APIs | CloudAgent Outbound/Inbound APIs |
| **WebSocket / Media Streaming** | **AgentStream** (<50ms RTP/WebSocket for AI agents; custom quote add-on) | Audio Streaming / SIP Trunking (LiveKit/Pipecat compatible) | Native `<Stream>` bidirectional WebSockets | Enterprise custom VoiceBot APIs | Enterprise CCaaS voicebot integrations |
| **Call Recording, DTMF, Transfer** | Yes | Yes | Yes | Yes | Yes |
| **Pricing Structure (India)** | Monthly bundles (~₹10,499+) + ~₹0.80–₹1.00/min + custom streaming quote | Pay-as-you-go (~₹0.38–₹0.80+/min); India scale often needs Enterprise | Pay-as-you-go (~₹0.65–₹1.20+/min + recording/stream add-ons) | Monthly agent tiers (~₹1,999+) + ~₹0.40–₹1.20/min | Per-seat CCaaS (~$25–$55+/seat/mo) + usage |
| **Trial / Developer DX** | Good India developer portal; streaming needs sales activation | Strong API DX; self-serve sandbox | Best-in-class developer docs & sandbox | Sales-led onboarding | Sales-led CCaaS onboarding |
| **TRAI / DLT Alignment** | Built natively for Indian TRAI/DND/DLT | Supported via India enterprise routing | Limited India local outbound support | Built natively for India DLT | Built natively for India compliance |

**Pending Provider Recommendation (Awaiting User Approval):**
- **Preferred Provider:** **Exotel** (native India TRAI/DLT alignment, local Indian caller IDs, and dedicated `<50ms` **AgentStream** WebSocket interface for AI Voice bots). *Trade-off:* AgentStream pricing requires custom sales activation rather than instant self-serve pay-as-you-go.
- **Alternative Provider:** **Plivo** (strong developer Voice API + SIP/audio streaming flexibility for engineering teams, though high-volume India domestic routing requires enterprise account setup). *Twilio* is strong for quick dev prototyping but less suited for compliant local Indian outbound CLIs; *Knowlarity* and *Ozonetel* are CCaaS-heavy seat models.
- **Step 2–4 Safeguard:** Build a `SimulatedTelephonyAdapter` first so AI engine & Node orchestration can be thoroughly verified without purchasing telecom numbers or accounts prematurely.

---

## 7. India Calling Compliance & Safety Checklist

Before **any live production call** is placed in India, both technical guards and organizational/legal compliance must be complete:

| Requirement | Regulatory / Policy Mandate | Technical Enforcement in Module 6 |
| :--- | :--- | :--- |
| **TRAI A2P & DLT Registration** | Businesses using automated/AI calling (A2P calls) must register as Principal Entity on telecom DLT portals, declare AI/IVR usage, and use authorized numbering series (e.g., 140-series for promotional vs. approved service routing). | Store `dltEntityId` / `dltTemplateRef` & authorized CLI config; never spoof caller IDs. *(Legal/telecom classification as service enquiry callback vs. promotional outreach must be verified with provider & legal counsel before go-live.)* |
| **DND / NDNC Scrubbing** | Automated promotional outreach must scrub against TRAI DND / Customer Preference Register unless valid transactional/explicit enquiry exception applies. | Check provider DND pre-dial hook + internal `doNotCall` gate; reject if scrubbed positive. |
| **Calling Window** | Strict TRAI commercial limit: **9:00 AM – 9:00 PM IST** (`Asia/Kolkata`). (WeGrow campaign default is tighter: `09:30 – 19:30 IST` Mon–Sat). | Hard system ceiling rejecting dial outside `min(campaign.callingWindow, 09:00-21:00 IST)` in `Asia/Kolkata`. |
| **Dual Consent (TCCCPR + DPDP Act 2023)** | TCCCPR telecom consent and DPDP Act personal data consent are independent obligations. **`consentStatus = 'unknown'` must never dial.** | Fail-closed pre-dial gate requires `lead.consentStatus === 'granted' && consentSource && consentEvidenceRef`. |
| **Zero-Call Guarantees** | `doNotCall: true` and `opted_out` leads must never be called. | Double-checked atomically at Queue Enqueue, Worker Dispatch, and FastAPI Pre-Dial; live in-call opt-out immediately updates `Lead` & cancels queue. |
| **AI Identity & Recording Disclosure** | Never impersonate a human; disclose AI identity and recording notice clearly at call start (per DPDP notice & `PROJECT_DOCUMENTATION.md`). | Enforced mandatory opening turn template injected by FastAPI before Q&A begins. |
| **Locked Guardrails & Immutable KB** | Never invent fees, discounts, batch dates, or placement guarantees. | Inject **only** approved linked `KnowledgeBase` snapshots; post-LLM validator blocks banned claims & triggers human callback escalation. |
| **Traceability & Audit** | Every call traceable to Campaign, Lead, `AiAgent` version, and `KnowledgeBase` versions. | `CallSession` stores immutable snapshot metadata (`agentId`, `agentVersion`, `linkedKnowledgeVersionIds[]`). |

---

## 8. Complete Call Lifecycle & Failure Recovery Matrix

### Call Lifecycle Flow

```mermaid
stateDiagram-v2
  [*] --> Queued: Admin Enqueues Eligible Consented Leads
  Queued --> Leased: Worker Acquires Atomic Lease (Inside IST Window)
  Leased --> Dialing: FastAPI Initiates Provider Call
  Dialing --> Ringing: Provider Accepted (providerCallId)
  Ringing --> InProgress: Student Answered
  Dialing --> RetryScheduled: Network Error / Timeout (< maxAttempts)
  Ringing --> RetryScheduled: Busy / No Answer (< maxAttempts)
  Ringing --> Failed: Invalid Number / Rejected / Max Attempts
  InProgress --> Escalating: Student Requests Human / Complex Fee Query
  InProgress --> OptedOut: Student Requests Do-Not-Call
  Escalating --> Completed: Human Transfer or Callback Follow-Up Logged
  OptedOut --> Completed: Lead Marked DNC & Queue Cancelled
  InProgress --> Completed: Normal Closing
  RetryScheduled --> Leased: nextAttemptAt Reached
  Completed --> [*]: Transcript, Summary, Lead & Dashboard Updated
  Failed --> [*]: Final Status & Audit Logged
```

### Failure Scenarios & Recovery Strategy (14 Covered Cases)

| Failure Scenario | Expected System Handling | Idempotency & Recovery Mechanism |
| :--- | :--- | :--- |
| **1. Busy / 2. No Answer** | Record `CallAttempt` outcome (`busy` / `no_answer`). | If `attemptNumber < maxAttempts`, move `CallQueue` to `retry_scheduled` with `nextAttemptAt = now + retryDelayMinutes`; else mark `failed`. |
| **3. Invalid Number** | Mark `CallAttempt` `invalid_number`; do **not** retry. | Mark `Lead.status = 'invalid'` (only if confirmed non-routable number code) and close `CallQueue` permanently. |
| **4. Call Rejected** | Classify as rejected/declined; respect cooldown before limited retry or mark `completed` (`declined`). | Enforce cooldown delay; never tight-loop dial. |
| **5. Network Failure / 6. Provider Timeout** | Fail dispatch gracefully without leaving stuck `dialing` lock. | Worker `leaseExpiresAt` (e.g., 2 min) allows reaper recovery; idempotent `providerCallId` check avoids double-dialing on retry. |
| **7. STT Failure** | Play brief multilingual apology prompt ("Sorry, I didn't catch that clearly") + fallback once. | After 2 consecutive STT failures, log technical issue and schedule human callback (`followUpRequired = true`). |
| **8. TTS Failure** | Use cached fallback audio prompt ("Sorry, experiencing an audio issue. A counselor will call you back.") and close cleanly. | Mark `CallAttempt` partial + `followUpRequired = true`. |
| **9. LLM Timeout** | Short pre-rendered filler ("One moment while I check that...") with strict 3s–4s timeout; fallback to approved summary or human callback. | Never hang silent indefinitely; fail safely into callback handover. |
| **10. Student Silence** | Re-prompt once politely in active language after 5s silence; close cleanly after second 6s silence. | Classify as `unanswered` / `incomplete_silence`; log partial transcript. |
| **11. Student Interruption (Barge-In)** | Telephony WebSocket `clear_audio` event halts outbound TTS playback immediately and processes new student utterance. | Cancel in-flight TTS stream chunk queue by `turnId`. |
| **12. Human Handover Failure** | If warm transfer target fails/unavailable, fall back immediately to callback follow-up (`followUpRequired = true`, `HumanHandover` status `callback_required`). | Staff sees pending follow-up in UI regardless of live transfer success. |
| **13. Duplicate Webhook** | Check `ProviderWebhookEvent` unique `(providerName, providerEventId)` / sequence number. | Return `200 OK` idempotently with zero duplicate `CallAttempt` or `AuditLog` writes. |
| **14. Server Restart Mid-Call** | FastAPI startup / Node reaper detects stale `CallSession` (`status in ['dialing','in_progress']` and `heartbeatAt <= now - staleThreshold`). | Query provider call status if `providerCallId` exists; finalize orphaned session as `interrupted` + unlock `CallQueue` safely so retry policy applies cleanly. |

---

## 9. Proposed MongoDB Collections & Relationships

**Schema Design Evaluation (10 Candidate Collections Consolidated Cleanly for Standalone MongoDB):**

1. **`call_queue` (New — Keep Separate):** Controlled outbound dispatch queue.
   - Fields: `campaignId` (ref `Campaign`), `campaignLeadId` (ref `CampaignLead`), `leadId` (ref `Lead`), `agentId` (ref `AiAgent`), `agentVersion`, `idempotencyKey` (unique), `status` (`pending | leased | dialing | in_progress | retry_scheduled | completed | cancelled | failed`), `attemptNumber`, `maxAttempts`, `nextAttemptAt`, `workerLeaseToken`, `leaseExpiresAt`, `activeSessionId`, `lastError`, timestamps.
   - Indexes: unique `idempotencyKey`, unique partial `{ campaignId: 1, leadId: 1 }` where `status in ['pending','leased','dialing','in_progress','retry_scheduled']`, `{ status: 1, nextAttemptAt: 1 }`, `{ leaseExpiresAt: 1 }`.
2. **`call_sessions` (New — Unifies `CallSession` + `CallSummary`):** Canonical parent call record linking Campaign, Lead, pinned `AiAgentVersion`, and final summary/outcome. *(Combining `CallSummary` 1:1 into `call_sessions` avoids unnecessary joins and multi-doc updates on standalone MongoDB.)*
   - Fields: `callQueueId`, `campaignId`, `leadId`, `agentId`, `agentVersion`, `linkedKnowledgeVersionIds[]`, `direction` (`outbound | inbound`), `status`, `outcome`, `detectedLanguage`, `summary`, `extractedEntities`, `followUpRequired`, `followUpDueAt`, `followUpStatus`, `followUpAssignedTo`, `followUpNotes`, `startedAt`, `answeredAt`, `endedAt`, `durationSec`, `costBreakdown`, `heartbeatAt`, timestamps.
   - Indexes: `{ campaignId: 1, createdAt: -1 }`, `{ leadId: 1, createdAt: -1 }`, `{ followUpRequired: 1, followUpStatus: 1, followUpDueAt: 1 }`, `{ outcome: 1, createdAt: -1 }`, `{ status: 1, heartbeatAt: 1 }`.
3. **`call_attempts` (New — Keep Separate):** Individual telecom dial/provider leg attempts (`providerName`, `providerCallId` unique sparse, `attemptNumber`, `dialedMobileHash`, `callSessionId`, `status`, `providerHangupCode`, `durationSec`, `startedAt`, `endedAt`). Allows 1:N retries under a single `CallSession` or queue item cleanly.
4. **`call_transcripts` (New — Unifies `CallTranscript` + `CallRecording` Metadata):** Keeps heavy turn-by-turn text and recording references outside `call_sessions` to keep analytics/list queries fast and avoid 16MB document bloat.
   - Fields: `callSessionId` (unique ref `call_sessions`), `turns[]` (`turnIndex`, `speaker`, `text`, `language`, `timestampMs`, `confidence`, `matchedKnowledgeIds[]`, `guardrailFlags[]`), `recordingMeta` (`storageKey`, `providerRecordingUrl`, `durationSec`, `retentionExpiresAt` — binary audio never in MongoDB!), `transcriptRetentionExpiresAt`.
   - Indexes: unique `callSessionId`, `{ 'turns.guardrailFlags': 1 }`, `{ transcriptRetentionExpiresAt: 1 }`.
5. **`provider_webhook_events` (New — Unifies `ProviderWebhookEvent` + `CallEvent`):** Append-only deduplicated webhook & event ordering log (`providerName`, `providerEventId`, `providerCallId`, `eventType`, `sequenceNumber`, `eventTimestamp`, `signatureVerified`, `processingStatus`, `receivedAt`).
   - Indexes: unique `{ providerName: 1, providerEventId: 1 }`, `{ providerCallId: 1, receivedAt: 1 }`, TTL `{ createdAt: 1 }` (e.g., 30-day event-dedup retention).
6. **`human_handovers` (New — Keep Separate):** Escalation/transfer tracking (`callSessionId`, `campaignId`, `leadId`, `reason`, `transferMode` `live_transfer | callback_scheduled`, `status` `requested | connected | callback_pending | resolved`, `assignedStaffId`, `resolvedBy`, `resolvedAt`).
   - Indexes: `{ status: 1, createdAt: -1 }`, `{ assignedStaffId: 1, status: 1 }`.
7. **Note on `AgentRuntimeSession`:** Kept strictly **ephemeral in FastAPI process memory (or Redis later when horizontally scaling)** — **not** stored as a MongoDB collection per audio packet/chunk, avoiding unnecessary database write amplification during live voice turns.

### PII & Retention Controls
- Full E.164 phone numbers stay in `leads`; `call_sessions` / `call_attempts` resolve Lead mobile server-side and strip `normalizedMobile` for Staff responses (`maskMobileNumber()`).
- Recordings/transcripts carry configurable retention expiry dates aligned with DPDP Act data minimization (`transcriptRetentionExpiresAt` / `retentionExpiresAt`).

---

## 10. Security & Reliability Architecture

1. **Node.js <-> FastAPI Auth:** Every `/internal/v1/*` and `/api/internal/call-events` call signs `{ timestamp, nonce, method, path, bodySha256 }` using `HMAC-SHA256` with `INTERNAL_SERVICE_SECRET` (`X-Internal-Timestamp`, `X-Internal-Nonce`, `X-Internal-Signature`). Reject clock skew > 60 seconds and replay nonces.
2. **Webhook Verification:** Public `/webhooks/telephony/{provider}/*` endpoints on FastAPI verify each provider's cryptographic header signature against `TELEPHONY_WEBHOOK_SECRET` before trusting payload contents.
3. **Database Access Isolation:** Python FastAPI **does not** mutate `users`, `leads`, `campaigns`, `ai_agents`, or `knowledge_base`. All state transitions flow through validated Node.js `/api/internal/call-events`.
4. **Access Control on Transcripts & Recordings:**
   - Admin sees all call transcripts, recordings, and unmasked lead details.
   - Staff with `calls:read` see **only** calls belonging to Campaigns in their `assignedStaff`, with masked mobile numbers (`+91XXXXXX1234`), zero raw `Agent` prompt internals, and recording access mediated via short-lived server-signed URLs (never exposed public bucket URLs).
5. **Health Checks, Observability & Scaling:**
   - `GET /api/health` (Node.js) + `GET /internal/v1/health` (FastAPI reporting STT/TTS/OpenAI/Telephony adapter readiness without leaking API keys).
   - Correlation IDs (`callSessionId`, `callAttemptId`, `operationId`) propagated cleanly across Node.js logs, FastAPI logs, and PII-free `AuditLog` events.

---

## 11. Cost & Performance Estimation Framework

> **Verification & Labeling:** Pricing figures below use published vendor list rates gathered via web search where available; items marked **[Custom Quote]** (such as Exotel AgentStream WebSocket add-on and enterprise Indian routes) require direct vendor confirmation before production budgeting. Assumed FX rate for comparison: **$1 USD = ₹85 INR** (illustrative planning rate). Assumed average conversation length: **2.5 connected minutes per answered call**, and **40% answer/connect rate** (60% unanswered/busy calls incur ~0–15s carrier setup/no-answer overhead depending on pulse billing).

### A. Unit Cost Assumptions per Connected Minute (Cascaded Primary Pipeline)
- **Telephony (India Outbound):** `~₹0.80 – ₹1.00 / min` *(Exotel list bundle average; 60s pulse; Exotel AgentStream WebSocket add-on = **[Custom Quote]**).*
- **STT (Tamil / Tanglish / English):** `~₹0.50 / min` *(Sarvam AI native INR rate ~₹0.49–₹0.50/min; alternative Deepgram Nova-3 $0.0043–$0.0077/min ≈ ₹0.37–₹0.65/min).*
- **LLM (`gpt-4o-mini`):** `$0.15 / 1M input`, `$0.60 / 1M output` *(~2,500 input tokens incl. pinned system/KB prompt + ~250 output tokens per minute + post-call summary ≈ `$0.0005–$0.001 / min` ≈ `₹0.05 – ₹0.09 / min`).*
- **TTS (Tamil / Indian English):** `~₹1.50 – ₹2.00 / min` *(Sarvam Bulbul V4 Flash ₹2.00 per 1,000 chars at ~750–900 spoken chars/min; alternative Google Neural2 $16/1M chars ≈ ₹1.10/min).*
- **Recording Storage:** `~₹0.05 / min` amortized object storage + lifecycle expiry *(negligible compared to telecom/TTS)*.
- **Estimated Connected Cost / Minute (Baseline Cascaded):** **`~₹2.90 – ₹3.64 / connected minute`** *(excluding custom WebSocket channel fee & GST)*.
- **Estimated Cost per Answered 2.5-min Call:** **`~₹7.25 – ₹9.10`** (`~$0.085 – $0.107`).
- *(Contrast: If using OpenAI Realtime `mini` audio output ~$0.024/min + audio input + telephony ~₹0.90/min -> roughly comparable `~₹3.50–₹4.50+/min`, while flagship Realtime audio is substantially higher and less proven for Tamil-English code-switching).*

### B. Daily & Monthly Volume Scenarios (Illustrative Planning Estimates)

*(Assuming 40% connect rate × 2.5 min/answered call = 1.0 connected minute per attempted call on average, plus ~10% carrier overhead for unanswered ring/pulse attempts):*

| Scale Scenario | Total Attempts / Day | Connected Calls / Day (40%) | Connected Minutes / Day | Concurrency Needed (8-hr window) | Est. Daily Run Cost (INR, excl. GST & custom quotes) | Est. Monthly (26 calling days) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Small Pilot (Recommended Start)** | **100 / day** | ~40 | ~100 min | 1–2 concurrent calls | **~₹300 – ₹380 / day** | **~₹7,800 – ₹9,880 / mo** |
| **Medium Growth** | **500 / day** | ~200 | ~500 min | 3–5 concurrent calls | **~₹1,500 – ₹1,900 / day** | **~₹39,000 – ₹49,400 / mo** |
| **Scale Target** | **1,000 / day** | ~400 | ~1,000 min | 6–10 concurrent calls | **~₹3,000 – ₹3,800 / day** | **~₹78,000 – ₹98,800 / mo** |

### C. Recommended Pilot Approach
Start with **Step 3–4 simulated calls (`SimulatedTelephonyAdapter`, ₹0 telecom cost)**, followed by a **whitelist pilot of 20–50 internal/explicitly consented test calls/day** capped at max 2 concurrent channels before scaling to 100+ calls/day.

---

## 12. Recommended Phased Implementation Roadmap

1. **Step 1 (Current — Planning Only):** Approved architecture, provider decision matrix, compliance rules, and collection plans.
2. **Step 2 — Node.js Calling Data & Compliance Foundation:** Extend `Campaign` (`aiAgentId`, `callingPolicy`), create `CallQueue`, `CallSession`, `CallAttempt`, `CallTranscript`, `ProviderWebhookEvent`, `HumanHandover` models, `calls:dispatch` permission, pre-dial compliance gate helper, Zod validators, and unit tests (`wegrow_voice_ai_test`).
3. **Step 3 — Python FastAPI Engine Core & Simulated Adapter:** Bootstrap `ai-engine/` FastAPI app, `INTERNAL_SERVICE_SECRET` HMAC verification, `/internal/v1/*` endpoints, `BaseTelephonyAdapter` + `SimulatedTelephonyAdapter`, and FastAPI unit tests.
4. **Step 4 — Node.js <-> FastAPI Secure Bridge & Queue Dispatcher:** Signed HTTP client, `/api/internal/call-events` callback ingestion, queue lease worker, mid-call opt-out propagation, and integration tests.
5. **Step 5 — OpenAI Grounded LLM Conversation & Summary Engine:** Tamil/English/Tanglish prompt + pinned `KnowledgeBase` context engine, tool-calling guardrails, JSON post-call extraction, tested with mocked & optional manual sandbox verification.
6. **Step 6 — STT & TTS Integration (Tamil / English / Tanglish):** Pluggable streaming STT + TTS adapters, barge-in handling, silence/timeout fallback tests.
7. **Step 7 — Call History, Transcripts, Follow-Ups & Admin Dashboard Integration:** `/api/calls` & `/api/campaigns/:id/calling/*` endpoints, Staff PII masking, live Dashboard call KPIs & analytics (`moduleAvailability.calls = true`).
8. **Step 8 — React Frontend (Calling, Transcripts, Follow-Ups & Charts):** Campaign calling controls, Call Logs/Transcript viewer, Follow-up workflow, Dashboard Recharts integration, Vitest + Vite build.
9. **Step 9 — Real Telephony Provider Integration & DLT/TRAI Verification:** Implement approved India provider adapter (e.g., Exotel AgentStream or Plivo), webhook signature checks, live transfer testing, and whitelist pilot verification.
10. **Step 10 — Security, Failure Recovery & Production Readiness Audit:** Load/concurrency tests, stale-call reaper verification, DPDP retention audit, and staging sign-off.

*(Note: Putting `SimulatedTelephonyAdapter` and the Node <-> FastAPI contract **before** paid STT/TTS and real Telephony lets Steps 2–5 pass 100% deterministic automated testing cleanly before spending telecom/DLT setup effort.)*

---

## 13. Risks & Unresolved Decisions Requiring Approval

1. **Telephony Provider Selection (Pending Decision):** Approve **Exotel (preferred)** vs. **Plivo (alternative)** (and confirm DLT Principal Entity + AI calling classification timeline before Step 9).
2. **STT & TTS Vendor Selection (Pending Decision):** Approve **Sarvam AI** (native INR Tamil/Tanglish) vs. **Deepgram + Google/Azure** vs. **OpenAI native audio/Realtime** after Step 5/6 latency & Tanglish accuracy check.
3. **Call Recording Policy:** Confirm whether live call audio recording will be enabled at launch (requires mandatory disclosure phrasing in `PROJECT_DOCUMENTATION.md`, encrypted object storage bucket choice, and retention period e.g. 90–180 days).
4. **Business Data in `PROJECT_DOCUMENTATION.md`:** Actual WeGrow courses, fees, campus locations, and approved placement wording placeholders should be finalized in Knowledge Base before live pilot calls.
5. **Legal & TRAI Sign-Off:** Verify with telecom provider/counsel whether consented student web-enquiry callbacks require `140`-series CLI vs. approved transactional/service CLI on your DLT entity.
