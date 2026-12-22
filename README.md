# WeGrow Voice AI

An independent AI-powered voice-calling and lead qualification platform for **WeGrow Skill Campus**.

## Architecture Overview

WeGrow Voice AI uses a 3-tier service-separated architecture:

1. **Frontend (`frontend/`)** – React.js + JavaScript + Tailwind CSS admin dashboard.
2. **Main Backend (`backend/`)** – Node.js + Express.js API for authentication, RBAC, lead Excel/CSV imports, campaigns, audit logs, and dashboard analytics.
3. **AI & Voice Backend (`ai-engine/`)** – Python + FastAPI service for AI conversation orchestration, OpenAI integration, Tamil/English/Tanglish speech processing, and modular telephony adapters.
4. **Database** – Dedicated MongoDB database (`wegrow_voice_ai` for dev/prod, `wegrow_voice_ai_test` for tests).

## Backend Commands (`backend/`)

1. Copy `backend/.env.example` to `backend/.env` and set strong random values for `JWT_SECRET`, `CSRF_SECRET`, and `INITIAL_ADMIN_PASSWORD`.
2. Install dependencies:
   ```bash
   cd backend
   npm install
   ```
3. Seed the initial Admin account (idempotent; runs only when no Admin exists):
   ```bash
   npm run seed:admin
   ```
4. Start the backend server:
   ```bash
   npm run dev
   ```
5. Run automated backend tests sequentially (isolated to `wegrow_voice_ai_test`; requires local replica-set MongoDB support for full Step 5C/6D & Module 7 suites):
   ```bash
   npm test
   ```

## Python AI Engine Commands (`ai-engine/`)

1. Copy `ai-engine/.env.example` to `ai-engine/.env` (keep all nine master safety flags `false` and `TELEPHONY_PROVIDER=simulated`).
2. Activate the virtual environment and run tests:
   ```bash
   .\.venv\Scripts\python.exe -m pytest -v
   ```

## Frontend Commands (`frontend/`)

1. Copy `frontend/.env.example` to `frontend/.env`.
2. Install dependencies:
   ```bash
   cd frontend
   npm install
   ```
3. Start the Vite development server (`http://localhost:5173`):
   ```bash
   npm run dev
   ```
4. Run automated frontend tests (`vitest`):
   ```bash
   npm test
   ```
5. Build for production:
   ```bash
   npm run build
   ```

## Documentation

- [Project Documentation](docs/PROJECT_DOCUMENTATION.md) – Business rules, approved courses, fee policies, calling hours, and AI guidelines.
- [API Documentation](docs/API_DOCUMENTATION.md) – Endpoint contracts across React, Node.js, and FastAPI.
- [Database Documentation](docs/DATABASE_DOCUMENTATION.md) – MongoDB collections, indexes, and ownership boundaries.

## Development Status

- **Modules 1–6:** Backend Auth/RBAC, Admin Dashboard shell, Lead Excel/CSV Import & Opt-Out, Campaign Management, Knowledge Base & AI Agent Management, and Simulated AI Conversation + STT/TTS Speech Engine (`mock`-first, offline-safe) implemented and verified.
- **Module 7 (Stages 1A–2D):** Simulation-only Telephony Adapters, HMAC Internal Bridge & Webhooks, Centralized Opt-Out Propagation, Async Queue Dispatch, Campaign Pause/Cancel Propagation, Claim-Fenced Recovery & Python Restart Reconciliation, Public Call History/Follow-Up/Cancel APIs, and E2E Integration Hardening implemented and verified (`all nine master safety flags = false`, `telephonyProvider = simulated`).
- **Next:** Modules 8–9 (Call History/Follow-Up UI, Reports API/UI, and Live Dashboard Call Analytics Activation by Developer B) plus future live telephony/regulatory approvals.
