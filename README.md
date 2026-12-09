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
5. Run automated backend tests (isolated to `wegrow_voice_ai_test`):
   ```bash
   npm test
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

- **Module 1 (Steps 1–6):** Backend Authentication, RBAC, Admin Seed, Audit Logs, and React Authentication/User Management/Audit Log UI implemented and tested.
- **Next:** Awaiting owner review and approval before starting Module 2.
