# WeGrow Voice AI — API Documentation

> **Status:** Module 1 Backend Implemented & Verified. Future modules remain planned.

## 1. Service Boundaries & Security

- **React Frontend -> Node.js Backend (`/api/*`):**
  - Browser authentication uses `HttpOnly`, `SameSite` cookies (`COOKIE_SAME_SITE=lax` by default; `none` + `Secure=true` supported for cross-site deployment).
  - State-changing browser requests (including `POST /api/auth/login`) validate `Origin` / `Referer` against `CORS_ORIGIN` and verify a **signed, session-bound double-submit CSRF token** (`X-CSRF-Token` bound to `HttpOnly` `wg_csrf_sid` cookie and rotated upon login).
- **Postman / API Testing (`Authorization: Bearer <token>`):**
  - Send `X-Auth-Client: bearer` on `POST /api/auth/login` (non-browser clients without `Origin`/cookies) to receive a JWT in the JSON response body, then pass `Authorization: Bearer <token>`.
- **Node.js Backend -> Python FastAPI (`/internal/v1/*`):** Planned for FastAPI module.
- **Telephony Provider -> Python FastAPI (`/webhooks/telephony/*`):** Planned for Telephony module.

## 2. Module 1 – Authentication, Users & Audit Logs (Implemented)

### Health
- `GET /api/health` – Service health check (`200 OK`)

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
- `GET /api/audit-logs` – Paginated security & admin audit trail with `action`, `status`, and `actorEmail` filters

### Module 2 – Admin Dashboard (`/api/dashboard` — Admin Role + `dashboard:read` Required)
- `GET /api/dashboard/overview?range=today|7d|30d|all` – Returns live `teamSummary`, `securitySummary`, and `recentActivities.securityEvents` from MongoDB, along with `moduleAvailability` and structured `available: false` contracts for unimplemented Lead, Campaign, AI Agent, and Calling modules

## 3. Future Modules (Planned)
- **Leads & Excel/CSV Import:** `/api/leads/*`
- **Campaigns:** `/api/campaigns/*`
- **AI Agents & Knowledge Base:** `/api/agents/*`, `/api/knowledge/*`
- **Calls & Reports:** `/api/calls/*`, `/api/reports/*`
- **PHP Website Integration (Optional future):** `POST /api/integrations/php-leads`