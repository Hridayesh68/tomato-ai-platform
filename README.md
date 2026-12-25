# 🍅 Tomato AI Platform

Internal multi-tenant **OpenAI-compatible LLM Gateway, Control Plane, Prompt Registry, Eval Runner, Async Trace Pipeline, and Refund-Resolution Reference Agent** built for Tomato's 40 product teams.

---

## Live Deployed URLs

| Service | URL | Stack |
| :--- | :--- | :--- |
| **Control Plane & Admin UI (Frontend)** | https://tomato-ai-platform.vercel.app | Next.js (App Router) on Vercel |
| **LLM Gateway Data Plane (Backend)** | https://tomato-gateway-production.up.railway.app | Node.js + Fastify on Railway |
| **Gateway Health Check** | https://tomato-gateway-production.up.railway.app/health | JSON status + circuit breaker state |
| **Database & Vector Store** | Supabase Postgres + `pgvector` (`ap-south-1`) | Schema in `supabase/schema.sql` |
| **GitHub Repository** | https://github.com/Hridayesh68/tomato-ai-platform | Public monorepo |

---

## Feature Checklist

- **M1 Gateway API:** OpenAI-compatible `POST /v1/chat/completions` with SSE streaming (`stream: true`), tool calling (`tools`), per-team virtual API keys (`Authorization: Bearer tmt_live_...`), and 2 real LLM providers (**Groq** + **Google Gemini**).
- **M2 Routing & Resilience:** Per-team routing policies (`cheapest`, `fastest`, `best_quality`), `"model": "auto"` resolution, automatic fallback on `429`/`5xx`/timeouts, retries with exponential backoff, per-provider circuit breaker (`CLOSED` → `OPEN` → `HALF_OPEN`), and `X-Tomato-Chaos: fail-provider=<name>` chaos hook.
- **M3 Budgets & Rate Limits:** Per-key RPM rate limiting (Redis / in-memory sliding window) and per-team ₹ + token budget enforcement with clear `429` responses and exact provider token accounting.
- **M4 Semantic Cache:** Embedding-based semantic cache (`pgvector` cosine similarity), configurable similarity threshold (`0.90` default) and TTL, strictly isolated by `team_id`, with hit-rate metrics.
- **M5 Guardrails:** Input PII redaction (Indian phone, email, Aadhaar, PAN + **Hindi Devanagari PII bonus**) before provider calls and logs, per-team blocked-topics policy, and JSON-schema output validation with 1 automatic repair retry.
- **M6 Prompt Registry & Evals:** Versioned prompts with `{{variable}}` interpolation, eval runner comparing `v1` vs `v2` across 2 models on accuracy, latency, and ₹ cost, and zero-deploy live version promotion.
- **M7 Async Observability:** Non-blocking trace pipeline (`gateway → Redis Streams / async buffer → Supabase traces`) that never blocks the hot path, plus live dashboard with p50/p95 latency, error rate, cache hit rate, and spend by team.
- **M8 Reference Agent:** Tomato Refund-Resolution Agent with `lookup_order` and `issue_refund` tools over a mock orders database (`TOM-1001`..`TOM-1004`), talking exclusively through `/v1/chat/completions` with all traces visible.
- **Good to Have & Bonus:**
  - **G1 Admin UI:** Manage teams, virtual keys, budgets, policies, prompts, evals, and live chaos testing.
  - **G2 Load Test:** 50-concurrent-stream load test script (`scripts/loadtest.mjs`).
  - **G3 Shadow Traffic:** Fire-and-forget shadow execution to a candidate provider logged with `is_shadow = true`.
  - **Bonus — MCP Server (`POST /mcp`):** JSON-RPC MCP endpoint exposing `top_spending_teams`, `gateway_health`, and `recent_errors`.
  - **Bonus — Hindi PII Redaction:** Normalizes Devanagari digits (`०-९`) and masks Hindi phone/Aadhaar/PAN patterns.

---

## Repository Structure

```text
tomato-ai-platform/
├── apps/
│   ├── gateway/          # Node.js + Fastify Data Plane, Trace Worker, Evals, Refund Agent, MCP
│   │   ├── src/
│   │   │   ├── server.js
│   │   │   ├── config.js
│   │   │   ├── providers.js
│   │   │   ├── circuitBreaker.js
│   │   │   ├── rateLimit.js
│   │   │   ├── guardrails.js
│   │   │   ├── semanticCache.js
│   │   │   ├── traces.js
│   │   │   ├── promptsAndEvals.js
│   │   │   ├── refundAgent.js
│   │   │   ├── mcp.js
│   │   │   └── db.js
│   │   └── test/gateway.test.js
│   └── web/              # Next.js App Router Control Plane, Dashboard & Refund Agent UI
├── supabase/
│   └── schema.sql        # Postgres + pgvector tables & seed orders
├── scripts/
│   └── loadtest.mjs      # 50-concurrent-stream SSE load test
├── ARCHITECTURE.md       # System design & walkthrough deep-dive
└── .env.example          # Environment variable template
```

---

## Local Development Steps

### 1. Clone & Install
```bash
git clone https://github.com/Hridayesh68/tomato-ai-platform.git
cd tomato-ai-platform
npm install
```

### 2. Configure Environment Variables
```bash
cp .env.example .env
```
Edit `.env`:
```env
GEMINI_API_KEY=your_gemini_api_key
GROQ_API_KEY=your_groq_api_key
DATABASE_URL=postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres
REDIS_URL=                         # Optional locally (falls back to in-memory)
PORT=4000
ENABLE_EVAL_HOOKS=true
NEXT_PUBLIC_GATEWAY_URL=http://localhost:4000
```

### 3. Initialize Supabase Database
Open your Supabase project's **SQL Editor** and run [`supabase/schema.sql`](supabase/schema.sql). This enables `pgvector`, creates all 9 tables, and seeds 4 mock orders (`TOM-1001`–`TOM-1004`).

### 4. Run Locally
```bash
# Terminal 1 — Gateway (http://localhost:4000)
npm run dev:gateway

# Terminal 2 — Next.js Control Plane UI (http://localhost:3000)
npm run dev:web
```

---

## Testing & Verification

### Automated Gateway Unit & Integration Tests
```bash
npm run test:gateway
```
Covers eval hooks, virtual key auth, `auto` routing, semantic cache hit, `X-Tomato-Chaos` fallback, SSE streaming, 429 RPM enforcement, PII redaction (including Hindi PII), blocked topics, and MCP server.

### Load Test (50 Concurrent SSE Streams)
```bash
GATEWAY_URL=https://tomato-gateway-production.up.railway.app npm run loadtest
```

### Quick `curl` Checks Against Live Gateway
```bash
# 1. List available providers for chaos testing
curl https://tomato-gateway-production.up.railway.app/api/eval/providers

# 2. Provision a test team & virtual API key
curl -X POST https://tomato-gateway-production.up.railway.app/api/eval/team \
  -H "Content-Type: application/json" \
  -d '{"rpm": 60, "budget_inr": 500, "blocked_topics": ["competitor_pricing"]}'

# 3. Call /v1/chat/completions with chaos fallback
curl -X POST https://tomato-gateway-production.up.railway.app/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <API_KEY>" \
  -H "X-Tomato-Chaos: fail-provider=groq" \
  -d '{"model": "auto", "messages": [{"role": "user", "content": "Hello Tomato!"}]}'
```

---

## Test Logins & Demo Credentials

No login wall is required on the Admin UI (`https://tomato-ai-platform.vercel.app`) so evaluators can inspect all tabs immediately:
- **Default Virtual API Key:** Auto-seeded on gateway startup (`refund-support` team) and auto-populated in the **Refund Agent** and **Chaos & PII Tester** tabs.
- **Create a Fresh Key Anytime:** Use the **Teams & Budgets** tab or `POST /api/eval/team` (returns `{"api_key": "tmt_live_..."}`).
- **Mock Order IDs for Refund Agent (M8):** `TOM-1001` (delayed 65m, ₹840), `TOM-1002` (delivered, missing item, ₹420), `TOM-1003` (cancelled, ₹1290), `TOM-1004` (already refunded, ₹350).

## AI Usage Log

- **Tooling used:** Antigravity AI coding assistant (Gemini) for architecture planning, monorepo scaffolding, Fastify gateway modules, Next.js dashboard, Supabase `pgvector` schema, automated test suite, and Railway/Vercel deployment verification.
- **Human review & verification:** Reviewed all data-plane routing, circuit breaker state transitions, PII regexes (including Hindi Devanagari normalization), semantic cache tenant isolation, and live end-to-end `curl` checks against Groq and Gemini.

## Deployment Guide

1. **Database (Supabase):** Create a Postgres project and execute `supabase/schema.sql`.
2. **Backend (Railway):** Connect `Hridayesh68/tomato-ai-platform` (`main` branch). Set `GEMINI_API_KEY`, `GROQ_API_KEY`, `DATABASE_URL`, `ENABLE_EVAL_HOOKS=true`, and `PORT=4000`. Railway runs `npm start` (`node apps/gateway/src/server.js`) and exposes `https://tomato-gateway-production.up.railway.app`.
3. **Frontend (Vercel):** Connect `Hridayesh68/tomato-ai-platform` with **Root Directory** set to `apps/web`. Set `NEXT_PUBLIC_GATEWAY_URL=https://tomato-gateway-production.up.railway.app`. Deployed live at `https://tomato-ai-platform.vercel.app`.

For deep-dive answers on the hot path boundary, circuit breaker state machine, semantic cache safety, and 10x traffic bottlenecks, see [`ARCHITECTURE.md`](ARCHITECTURE.md).
