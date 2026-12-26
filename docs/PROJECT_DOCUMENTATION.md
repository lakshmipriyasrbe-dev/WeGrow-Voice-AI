# WeGrow Voice AI — Project Documentation Template

> **Instructions for Project Owner:**  
> Fill in the `[PLACEHOLDER]` sections below with WeGrow Skill Campus's official, approved information.  
> The AI assistant and developers must rely **only** on approved facts documented here (or stored in the database Knowledge Base) and must never invent fees, schedules, discounts, or placement guarantees.

---

## 1. Organization & Project Overview

- **Organization Name:** WeGrow Skill Campus
- **Application Name:** WeGrow Voice AI
- **Primary Objective:** Contact student enquiries (imported via Excel/CSV or future website integration), communicate naturally in Tamil, English, and Tanglish, answer approved course questions, qualify interest, record call outcomes, and schedule human follow-ups.
- **UI Framework:** React.js + Tailwind CSS
- **Database:** MongoDB (`wegrow_voice_ai`)

---

## 2. Approved Courses

> List every official course the AI assistant is permitted to discuss. Add or duplicate rows as needed.

| Course Code | Course Name | Mode (Online / Offline / Hybrid) | Duration | Target Audience / Summary | Status (Active / Upcoming) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `[COURSE-01]` | `[Course Title]` | `[Online / Offline / Hybrid]` | `[e.g., 3 Months]` | `[Short description]` | `[Active]` |
| `[COURSE-02]` | `[Course Title]` | `[Online / Offline / Hybrid]` | `[e.g., 6 Months]` | `[Short description]` | `[Active]` |

### Campus / Training Center Locations
- **Main Campus Address:** `[Fill campus address & landmark]`
- **Class Timings / Batch Types:** `[e.g., Weekday Morning, Weekday Evening, Weekend]`
- **Upcoming Batch Start Dates:** `[Fill or mark "To be shared by counselor"]`

---

## 3. Course Fees and Payment Rules

> Define exact approved fee rules. Specify what the AI **can** state vs. what requires transferring to a human admissions counselor.

| Course Name | Total Fee (INR) | Registration / Admission Fee | Installment / EMI Options | Scholarship / Discount Policy |
| :--- | :--- | :--- | :--- | :--- |
| `[Course Title]` | `[e.g., ₹XX,XXX]` | `[e.g., ₹X,XXX]` | `[Yes / No — terms]` | `[Exact approved rule or "Not offered via AI"]` |

### Fee Communication Rules for AI
- Can the AI quote exact course fees on the call? `[Yes / Only fee range / Refer to counselor]`
- Can the AI offer discounts or special offers? `[No — strictly refer to admissions team]`
- Accepted payment modes: `[e.g., UPI, Bank Transfer, Card, Cash at Campus]`
- Refund / cancellation policy summary: `[Fill approved policy]`

---

## 4. Student Qualifications & Eligibility

> Specify eligibility criteria so the AI can accurately check whether a student qualifies.

| Course Name | Minimum Educational Qualification | Age Limit (if any) | Prior Experience / Skills Required | Required Documents at Admission |
| :--- | :--- | :--- | :--- | :--- |
| `[Course Title]` | `[e.g., 10th / 12th / Any Degree / Diploma]` | `[e.g., 18+ or None]` | `[e.g., Basic computer knowledge / None]` | `[e.g., ID proof, Marksheet]` |

### Qualification Questions the AI Should Ask
1. `[e.g., Current education / highest qualification completed]`
2. `[e.g., Whether currently studying, fresh graduate, or working professional]`
3. `[e.g., Preferred course or career goal]`
4. `[e.g., Preferred learning mode (Online / Classroom) and timing]`

---

## 5. Admission FAQs

> Approved answers for common student/parent questions.

1. **Q: Where is WeGrow Skill Campus located?**  
   **A:** `[Fill official campus location(s) and directions]`
2. **Q: Are classes conducted in Tamil or English?**  
   **A:** `[Fill teaching language policy]`
3. **Q: Do you provide certificates upon completion?**  
   **A:** `[Fill certificate details & accreditation]`
4. **Q: Can I attend a demo class before joining?**  
   **A:** `[Fill demo session policy]`
5. **Q: What happens if I miss a class?**  
   **A:** `[Fill backup/recording/doubt-clearing policy]`
6. **Q: How do I complete admission?**  
   **A:** `[Fill admission process steps]`

*(Add additional FAQs here as needed.)*

---

## 6. Placement-Related Information

> **Strict Compliance Rule:** The AI must **never** guarantee job placement or specific salary packages unless explicitly written as an approved, legally vetted policy below.

- **Placement Support Provided:** `[e.g., Resume building, mock interviews, interview scheduling, career guidance]`
- **Job Guarantee Allowed in AI Speech?** `No` *(Default strict rule — change only if legally approved)*
- **Approved Wording for Placement Questions:**  
  `"[e.g., WeGrow Skill Campus provides dedicated placement assistance, resume support, and interview preparation, while final selection depends on student performance and employer criteria.]"`
- **Partner Companies / Hiring Sectors (if approved to mention):** `[Fill approved list or leave blank]`

---

## 7. Calling Hours & Telecom Compliance Rules

> Must comply with Indian TRAI / DLT / DND regulations before live outbound calling.

- **Timezone:** `Asia/Kolkata (IST)`
- **Permitted Calling Window:** `[e.g., 09:30 AM to 07:30 PM IST]` *(Must stay within TRAI allowed hours, e.g., 9:00 AM – 9:00 PM)*
- **Permitted Days:** `[e.g., Monday to Saturday — Exclude Sundays & public holidays]`
- **Maximum Retry Attempts per Lead:** `[e.g., 3 attempts]`
- **Minimum Delay Between Retries:** `[e.g., 4 hours / Next day]`
- **Opt-Out / Do-Not-Call Rule:** Immediately mark `doNotCall = true` and `status = opted_out` if the student asks not to be called again.
- **Call Recording Disclosure:** `[Specify whether calls will be recorded and exact consent/notice line required]`

---

## 8. Languages Supported

- **Supported Languages:**
  1. **Tamil (`ta`)** – Natural spoken Tamil (polite conversational register, not overly literary).
  2. **English (`en`)** – Clear, polite Indian English.
  3. **Tanglish (`ta-en`)** – Natural Tamil-English code-switching common among students in Tamil Nadu (e.g., using English terms like "course", "fees", "batch", "placement", "timing" inside Tamil sentences).
- **Language Selection Behavior:**
  - Start in the lead's `preferredLanguage` (if provided in CSV/Excel), otherwise default to `[e.g., Tamil/Tanglish or English]`.
  - Automatically adapt if the student responds in a different supported language.

---

## 9. AI Agent Communication Guidelines

### Identity & Tone
- **Role:** Polite virtual admission executive representing **WeGrow Skill Campus**.
- **AI Transparency:** Clearly identify as an AI assistant when appropriate or if asked; **never** impersonate a human employee.
- **Tone:** Warm, respectful, concise, patient, and professional. Avoid robotic repetition or long monologues (keep turns conversational, typically 1–3 short sentences).

### Call Flow Expectations
1. **Greeting & Identity:** Greet the student politely, introduce WeGrow Skill Campus, and mention the enquiry purpose.
2. **Permission Check:** Ask if it is a good time to talk for a minute.
3. **Discovery & Qualification:** Confirm course interest, current qualification, and preferred mode/timing.
4. **Approved Q&A:** Answer questions strictly from approved course knowledge.
5. **Escalation / Human Handover:** If the student asks complex fee negotiation questions, complaints, or requests a human counselor, politely offer a human callback and log `followUpRequired = true`.
6. **Respectful Closing:** Summarize next steps (if interested) or thank them politely and end the call cleanly.

---

## 10. Lead Import & Duplicate Policy (Approved)

- **Required Columns:** `student_name`, `mobile_number`
- **Recommended / Optional Columns:** `course`, `qualification`, `language`, `enquiry_date`
- **Duplicate Detection Policy:**
  - Normalize mobile numbers (e.g., E.164 `+91XXXXXXXXXX`) before comparing.
  - Display detected duplicate records clearly in the **Import Preview** screen.
  - **Admin Decision Required:** The Admin explicitly chooses whether to **Skip duplicates** or **Update existing lead details**.
  - **Strict Rule:** Never automatically overwrite existing lead records without Admin confirmation.

---

## 11. Telephony Strategy

- **Current Stage:** Keep telephony provider integration **modular and generic** via an adapter interface in `ai-engine/app/telephony/`.
- **Selection Timing:** Evaluate Indian-compatible providers (e.g., Exotel, Plivo, Twilio, Knowlarity, Ozonetel) and verify DLT/TRAI compliance during the Telephony Integration phase.

---

## 12. Module 6 Step 6E – Simulated Speech E2E Scope, Privacy & Test Environment

- **Verified End-to-End Flow:** `Student simulated audio -> Node.js /api/calls/:id/speech-turns -> Python FastAPI HMAC bridge -> MockSTTProvider -> KnowledgeGroundedConversationEngine -> MockTTSProvider -> Output Audio Validation -> Node.js MongoDB Persistence -> GET /api/calls/:id/turns`.
- **Safety Locks & Mock Restrictions:** All 9 master safety flags (`LIVE_CALLING_ENABLED`, `RECORDING_ENABLED`, `STT_ENABLED`, `TTS_ENABLED`, `LLM_ENABLED`, `OPENAI_ENABLED`, `SARVAM_ENABLED`, `DIRECT_DB_ACCESS_ENABLED`, `RUN_OPENAI_MANUAL_TEST`) remain `false`; `mockScenario` / `ttsMockScenario` remain restricted strictly to `NODE_ENV=test`.
- **Privacy Rules:** No raw audio bytes or Base64 waveforms are persisted in MongoDB; no unnecessary or unmasked sensitive PII is written to server logs or audit logs; automated tests use synthetic data.
- **Deferred Scope / Known Limitations:** Frontend calling/audio simulator UI and Redis migration for multi-worker Python nonce/dedupe state remain deferred; Python replay-nonce and Step 5 turn-dedupe caches are single-instance in-memory in the current stage.
- **Environment Requirements:**
  - **MongoDB:** Replica set (`wegrow_voice_ai_test` for automated tests; `127.0.0.1:27017` default or ephemeral isolated `mongod --replSet` spawned by Step 6D/6E test suites). Standalone deployments fail closed with `503 TRANSACTIONS_UNSUPPORTED`.
  - **Python FastAPI (`ai-engine/`):** Port `8000` (or ephemeral loopback test port), `APP_ENV=test`, `SIMULATION_ENDPOINTS_ENABLED=false`, `INTERNAL_SERVICE_SECRET` (>=32 chars matching Node.js). Run tests with `Set-Location D:\WeGrow-Voice-AI\ai-engine; .\.venv\Scripts\python.exe -m pytest -v`.
  - **Node.js Backend (`backend/`):** Port `5000`, `NODE_ENV=test`, `FASTAPI_BASE_URL`, matching `INTERNAL_SERVICE_SECRET`, `INTERNAL_SPEECH_TURN_TIMEOUT_MS=15000`. Run E2E with `node --test tests/e2e-speech-step6e.test.js` and full sequential regression with `node --test --test-concurrency=1`.

---

## 13. Module 9 Phase 3B – Reports APIs, Permission Sync, Dashboard & Campaign Call Metrics

- **Simulation-Only Notice:** All 9 master safety flags (`live_calling_enabled`, `recording_enabled`, `stt_enabled`, `tts_enabled`, `llm_enabled`, `openai_enabled`, `sarvam_enabled`, `direct_db_access_enabled`, `run_openai_manual_test`) remain `false`; `telephonyProvider` stays `simulated`; Python never accesses MongoDB. All reports and call analytics represent simulation and compliance-dry-run activity only (`isSimulatedOnly: true`).
- **Standard Admin Permission Sync (`syncStandardAdminReportPermissions`):**
  - Runs idempotently on bootstrap/seed alongside `syncBootstrapAdminPermissions()`.
  - Grants `reports:read` and `reports:export` **only** to standard Admin accounts that already hold the full pre-report standard Admin permission baseline (preserving restricted/custom Admins, unrelated custom permissions, and Staff). `STAFF_ASSIGNABLE_PERMISSIONS` continues to exclude both report permissions.
- **Activated Dashboard & Campaign Analytics (`dashboardService.js`, `campaignService.js`, `callAnalyticsService.js`):**
  - `GET /api/dashboard/overview` now sets `moduleAvailability.calls = true`, activates `callAnalytics.available = true`, populates live call KPIs (`totalCalls`, `connectedCalls`, `interestedStudents`, `pendingFollowUps`), populates privacy-safe `recentActivities.calls` (masked mobile only, zero transcripts/audio/hashes/tokens), and populates `campaignOverview.items` call stats (`completedCalls`, `remainingCalls`, `callStatsAvailable: true`).
  - `GET /api/campaigns` and `GET /api/campaigns/:id` activate live `analytics.callMetrics` without inflating retry attempts across `CallQueue` and `CallSession`.
- **View Reports Quick Action & Module 9 Phase 3C Frontend (`QuickActionsBar.jsx`, `ReportsPage.jsx`, `components/reports/*`, `App.jsx`):**
  - Added conditional `View Reports` action link (and `/reports` sidebar navigation link) visible exclusively to `admin` users with `reports:read` (hidden from Staff and Admins lacking `reports:read`).
  - Implemented the full `/reports` Reports & Analytics dashboard (`ReportsPage.jsx`) with date/campaign/agent/simulated-only filters, simulation-only banner, KPI summary grid, daily calls SVG trend chart, outcome & language breakdowns, campaign & agent comparison tables, follow-up analytics, interested students summary, and CSV/XLSX export controls (requiring `reports:export`).
- **Known Limitations (Module 9):**
  - No `followUpDueAt` or callback SLA overdue calculation exists.
  - No real call latency, token cost, CSAT, agent quality score, or audio recording analytics are supported while safety locks remain `false`.
  - Exports strictly enforce a 5,000-row cap (`400 EXPORT_LIMIT_EXCEEDED`).
