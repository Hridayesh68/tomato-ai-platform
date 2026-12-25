# Tomato AI Platform

Internal multi-tenant OpenAI-compatible LLM Gateway, Control Plane, Prompt Registry, Eval Runner, Async Trace Pipeline, and Refund-Resolution Reference Agent built for Tomato's 40 product teams.

## Architecture

- **Gateway (Data Plane)** (`apps/gateway`): Node.js + Fastify, OpenAI-compatible `POST /v1/chat/completions` with SSE streaming, tool calling, `auto` policy routing (`cheapest`, `fastest`, `best_quality`), retries + backoff, per-provider circuit breaker, `X-Tomato-Chaos` hook, PII redaction (Indian phone, email, Aadhaar, PAN + Hindi PII), blocked topics, JSON-schema output repair retry, per-team `pgvector` semantic cache, shadow traffic, async trace pipeline, and MCP server (`POST /mcp`).
- **Control Plane + Admin UI + Refund Agent** (`apps/web`): Next.js App Router dashboard deployed on Vercel for managing teams, virtual API keys, ₹/token budgets, prompt versions & zero-deploy promotion, v1 vs v2 evals, live observability (p50/p95, error rate, cache hit rate, spend by team), and the Tomato Refund Agent.
- **Database**: Supabase Postgres + `pgvector` (`supabase/schema.sql`).
- **Providers**: Google Gemini (`gemini-2.5-flash`, `gemini-2.5-pro`) + xAI Grok (`grok-3-mini`, `grok-3`).

## Quick Start (Local)

```bash
cp .env.example .env
# Add GEMINI_API_KEY, XAI_API_KEY, and Supabase DATABASE_URL (optional locally; falls back to in-memory)

npm install
npm run dev:gateway   # http://localhost:4000
npm run dev:web       # http://localhost:3000
```

## Automated Test Hooks (Env-Flagged via `ENABLE_EVAL_HOOKS=true`)

- `POST /api/eval/team` — creates a team with optional `{ rpm, budget_inr, blocked_topics }` and returns `{ api_key }`.
- `GET /api/eval/providers` — returns `{ providers: ["gemini", "grok"] }`.
- `X-Tomato-Chaos: fail-provider=<name>` — forces provider failure for that request and triggers automatic fallback.

## Running Tests & Load Test

```bash
npm run test:gateway
# 50 concurrent SSE streams load test (run with gateway up):
npm run loadtest
```

## Bonus Features Included

1. **MCP Server (`POST /mcp`)**: JSON-RPC MCP endpoint exposing `top_spending_teams`, `gateway_health`, and `recent_errors`.
2. **Hindi PII Redaction**: Normalizes Devanagari digits (`०-९`) and redacts Hindi phone/Aadhaar/PAN patterns before reaching providers or logs.
3. **Shadow Traffic (G3)**: Fire-and-forget shadow execution to a candidate provider logged with `is_shadow = true`.

## Deployment

- **Frontend (`apps/web`)**: Deployed on Vercel. Set `NEXT_PUBLIC_GATEWAY_URL` to your Railway Gateway URL.
- **Backend (`apps/gateway`)**: Deployed on Railway (`apps/gateway/railway.json`). Set `GEMINI_API_KEY`, `XAI_API_KEY`, `DATABASE_URL`, `REDIS_URL`, `ENABLE_EVAL_HOOKS=true`.
- **Database**: Run `supabase/schema.sql` in Supabase SQL Editor.
