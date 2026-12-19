"""
Database boundary placeholder (Module 6 Step 3).

Python FastAPI MUST NOT connect directly to MongoDB business collections
(`users`, `leads`, `campaigns`, `campaign_leads`, `ai_agents`, `knowledge_base`).
Node.js remains the exclusive business control plane and system of record.
"""

DIRECT_DB_ACCESS_ENABLED = False

