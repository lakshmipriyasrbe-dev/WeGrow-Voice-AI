# WeGrow Voice AI — Database Documentation

> **Database Name:** `wegrow_voice_ai` (Development/Production) | `wegrow_voice_ai_test` (Automated Tests)  
> **Status:** Module 1 schemas implemented; future module collections remain planned.

## Collection Ownership & Rules

1. **Node.js (`backend/`)** owns core application collections: `users`, `revoked_tokens`, `audit_logs`, `uploaded_files`, `leads`, `campaigns`, `ai_agents`, `knowledge_base`.
2. **Python FastAPI (`ai-engine/`)** will manage active call execution (`call_queue`, `conversations`, `call_logs`).
3. Large uploaded files (Excel/CSV) and audio recordings must be stored in file/object storage, never embedded in MongoDB documents.

## Module 1 Implemented Collections

1. **`users`**
   - Fields: `name`, `email` (unique, lowercase), `passwordHash` (`select: false`), `role` (`admin` \| `staff`), `permissions[]`, `isActive`, `tokenVersion`, `lastLoginAt`, `createdBy`, `createdAt`, `updatedAt`.
   - Indexes: unique `email`, compound `{ role: 1, isActive: 1 }`.
2. **`revoked_tokens`**
   - Fields: `jti` (unique), `userId`, `reason` (`logout` \| `security` \| `admin_action`), `expiresAt`, `createdAt`, `updatedAt`.
   - Indexes: unique `jti`, `userId`, TTL index `{ expiresAt: 1 }` (`expireAfterSeconds: 0`) for automatic cleanup.
3. **`audit_logs`**
   - Fields: `actorId`, `actorEmail`, `actorRole`, `action`, `resourceType`, `resourceId`, `status` (`success` \| `failure`), `ipAddress`, `userAgent`, `details`, `createdAt`.
   - Indexes: `{ createdAt: -1 }`, `{ action: 1, createdAt: -1 }`, `{ actorId: 1, createdAt: -1 }`, `{ status: 1, createdAt: -1 }`.

## Future Planned Collections
4. `uploaded_files` – Excel/CSV metadata, row counts, validation errors, storage path
5. `leads` – Normalized mobile numbers (`+91...`), student info, status, opt-out flags
6. `ai_agents` – Configurable voice agent profiles, prompts, voice settings
7. `knowledge_base` – Approved course, fee, schedule, and FAQ entries
8. `campaigns` – Calling campaign setup, calling windows, retry policies, summary stats
9. `call_queue` – Controlled queue items with idempotency keys and retry timestamps
10. `call_logs` – Provider call IDs, timestamps, duration, call status, outcome, follow-up due date
11. `conversations` – Structured call transcripts and extracted student entities
