# ERP-Backend

Node.js (Express + TypeScript) API for the Hedgeone ERP. It verifies **Supabase Auth** JWTs and uses the **service role** key to read/write Postgres (bypassing RLS). **All business rules and role checks live here.**

## Setup

1. Copy `.env.example` to `.env` and set:
   - `SUPABASE_URL` — project URL
   - `SUPABASE_SERVICE_ROLE_KEY` — **the `service_role` secret** from Supabase → Project Settings → API.  
     **Do not use the `anon` key here** — if you do, inserts into `public.users` fail with Row Level Security errors.
   - `CORS_ORIGIN` — your Next.js origin(s), comma-separated (e.g. `http://localhost:3000`)

   **Invoice seller block:** default company and bank profiles are stored in `invoice_settings_profiles` (Finance → Settings in the UI). Optional legacy fallback: `PI_COMPANY_NAME`, `PI_COMPANY_ADDRESS`, `PI_PAN_CIN`, `PI_TEL_EMAIL`, `PI_BANK` (server-only; do not use `NEXT_PUBLIC_PI_*`).

2. Apply Supabase migrations: `supabase db push` (or run `supabase/migrations/*.sql` in filename order on a fresh project).  
   Three consolidated files under `supabase/migrations/` extend the base ERP schema (inventory/HR/production → commercial/platform → multi-tenant/onboarding).

3. In Supabase, set the first user’s role in `public.users` to `admin` after first login (default bootstrap role is `sales`).

```bash
npm install
npm run dev
```

Health: `GET http://localhost:4000/health`  
API: `GET http://localhost:4000/api/me` with `Authorization: Bearer <access_token>`.

## AI Assistant (read-only)

Requires OpenAI-compatible API credentials:

- `LLM_API_KEY` — API key (server-only)
- `LLM_MODEL` — optional, default `gpt-4o-mini`
- `LLM_BASE_URL` — optional, default `https://api.openai.com/v1`
- `ASSISTANT_MAX_TOOL_ROUNDS` — optional, default `5`
- `ASSISTANT_RATE_LIMIT_PER_HOUR` — optional, default `20`
- `LLM_RETRY_ON_429` — optional, retries on Gemini/OpenAI 429 (default `3`)

**Gemini:** Free tier has low requests-per-minute. Each assistant reply may call the LLM several times (tool loop). If you see HTTP 429, wait ~60s, set `LLM_MODEL=gemini-2.0-flash-lite`, reduce `ASSISTANT_MAX_TOOL_ROUNDS=3`, or enable billing in [Google AI Studio](https://aistudio.google.com/).

Endpoints (authenticated):

- `POST /api/assistant/chat` — JSON response
- `POST /api/assistant/chat/stream` — SSE stream with tool steps
- `GET /api/analytics/dashboard-summary` — aggregated counts
- `GET /api/analytics/production-pipeline`
- `GET /api/analytics/cash-position` (admin, accountant, sales)
- `GET /api/analytics/inventory-health` (admin, store, production, accountant)

The assistant only uses read-only tools; it cannot create, approve, or post documents.

## Deploy

- **Railway / Render / Fly**: run `npm run build` and `npm start` (Node 20+).
- **Vercel**: Express is not ideal as a serverless monolith; prefer Railway for this service.

## Tests

```bash
npm test
```
