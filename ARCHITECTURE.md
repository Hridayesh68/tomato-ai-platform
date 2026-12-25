# Tomato AI Platform — Architecture & Walkthrough Guide

## System Overview

```text
Clients / Refund Agent
        │  Authorization: Bearer tmt_live_...
        ▼
┌──────────────────────────────────────────────────────────┐
│  Gateway Data Plane (Node.js + Fastify on Railway)       │
│  1. Auth lookup (SHA-256 key hash)                       │
│  2. Rate limit (RPM) & Budget check (INR + tokens)       │
│  3. Input Guardrails (PII redaction + Blocked topics)    │
│  4. Semantic Cache lookup (Supabase pgvector, per-team)  │
│  5. Router + Circuit Breaker + Retries (Gemini / Grok)   │
│  6. Output Guardrail (JSON Schema + 1 repair retry)      │
│  7. Non-blocking enqueueTrace() ──────────────┐          │
└───────────────────────────────────────────────┼──────────┘
                                                │ Async (Redis Streams / Buffer)
                                                ▼
                                     ┌─────────────────────┐
                                     │ Async Trace Worker  │
                                     │ → Supabase `traces` │
                                     │ → Update team spend │
                                     └─────────────────────┘
```

## Data Model (Supabase Postgres + `pgvector`)

Defined in `supabase/schema.sql`:

| Table | Purpose | Key Columns |
| :--- | :--- | :--- |
| `teams` | Multi-tenant policies & budgets | `id`, `name`, `routing_policy`, `rpm_limit`, `budget_inr`, `spent_inr`, `token_budget`, `tokens_used`, `blocked_topics[]`, `cache_threshold`, `cache_ttl_seconds`, `shadow_enabled` |
| `api_keys` | Virtual team keys (hashed) | `id`, `team_id` (FK), `key_hash` (SHA-256), `key_prefix`, `rpm_override`, `active` |
| `semantic_cache` | Per-team `pgvector` cache | `id`, `team_id` (FK), `model_policy`, `embedding vector(768)`, `response_json`, `hits`, `expires_at` |
| `traces` | Async request telemetry | `request_id`, `team_id`, `resolved_provider`, `resolved_model`, `status_code`, `total_tokens`, `cost_inr`, `latency_ms`, `gateway_overhead_ms`, `cache_hit`, `fallback_used`, `pii_redacted`, `schema_repaired`, `is_shadow` |
| `prompts` & `prompt_versions` | Versioned prompt registry | `slug`, `live_version`, `version`, `template`, `variables[]` |
| `eval_datasets` & `eval_runs` | Prompt & model benchmarks | `prompt_slug`, `config`, `results`, `summary` (accuracy, latency, cost) |
| `mock_orders` | Reference Refund Agent DB | `order_id`, `customer_name`, `amount_inr`, `status`, `delivery_delay_mins`, `refund_amount_inr` |

## Key Architectural Trade-offs

- **Node.js + Fastify vs Go/Python:** Chosen for single-language velocity across gateway + Next.js UI with sub-10ms event-loop overhead on SSE streaming. Trade-off: heavy CPU regex/JSON work must stay lean (and scales horizontally via stateless replicas).
- **Supabase `pgvector` vs dedicated Qdrant:** One managed Postgres database for control plane, traces, and vector cache eliminates cross-service ops and keeps hosting reliable through Jan 31. Trade-off: needs an HNSW index at 10x scale.
- **Redis Streams (with in-memory fallback) vs Kafka:** Zero-ops async trace decoupling that never blocks the hot path, while still running locally with zero external dependencies when `REDIS_URL` is unset.
- **Virtual API Keys (SHA-256 hashed) vs Raw Provider Keys:** Teams never see `GEMINI_API_KEY` or `GROQ_API_KEY`; revoking or throttling a team takes one DB/cache update without rotating provider credentials.

## Walkthrough Deep-Dive Questions

### 1. Where does the hot path end?
The hot path ends the moment the gateway finishes writing the HTTP response (or final SSE `[DONE]` chunk) to the client socket.
- **On the hot path:** Auth lookup, RPM check, budget check, regex PII redaction, blocked-topic check, semantic cache read, provider call/stream, and optional JSON-schema repair.
- **Off the hot path (never blocks the request):** Trace persistence (`enqueueTrace` pushes to Redis Streams / in-memory buffer), team spend/token counter updates, semantic cache writes (`storeSemanticCache`), and shadow traffic (`is_shadow`).

### 2. How does the circuit breaker open and close?
Implemented per provider in `apps/gateway/src/circuitBreaker.js`:
- **CLOSED:** Normal traffic flows. Consecutive provider failures increment `failures`.
- **OPEN:** When `failures >= 3`, state transitions to `OPEN` and `openedAt` is recorded. All requests immediately skip this provider and fall back to the secondary provider without waiting for a timeout.
- **HALF_OPEN:** After `cooldownMs` (30s), the next request is allowed through as a probe.
  - Probe succeeds → resets to `CLOSED` (`failures = 0`).
  - Probe fails → immediately returns to `OPEN` for another cooldown window.
- **Chaos isolation:** `X-Tomato-Chaos: fail-provider=<name>` injects a per-request failure *without* poisoning the global circuit breaker for other concurrent tenants.

### 3. How do we stop the semantic cache from serving a wrong answer?
Four strict guards in `apps/gateway/src/semanticCache.js`:
1. **Strict tenant isolation:** Every `pgvector` similarity query filters `WHERE team_id = $2`. Team A can never read Team B's cached answers.
2. **Policy & model scoping:** Cache keys include `model_policy` (`requestedModel:teamPolicy`) so a `cheapest` response is never served to a `best_quality` route.
3. **Conservative cacheability:** Requests with `tools`, `role: "tool"`, `stream: true`, or `temperature > 0.3` bypass the cache completely.
4. **High similarity threshold + TTL:** Default cosine similarity threshold is `0.90` (configurable per team) and entries expire automatically via `expires_at > now()`.

### 4. What breaks first at 10x traffic?
1. **Supabase Postgres connection pool & `pgvector` sequential scans:** At 10x traffic, `semantic_cache` vector search without an HNSW index and per-request auth DB lookups become the first bottleneck.
   - *Fix:* Add an HNSW index (`create index on semantic_cache using hnsw (embedding vector_cosine_ops)`), cache `api_keys -> team` in Redis with 60s TTL, and batch trace inserts (`COPY` / multi-row `INSERT`) in the background worker.
2. **Single-process Node.js event loop under heavy regex/JSON load:** Horizontal scaling behind a load balancer with Redis-backed RPM limits and Redis Streams (already wired) scales stateless gateway replicas linearly.
3. **Upstream provider RPM/TPM quotas:** Mitigated by multi-provider fallback, circuit breakers, and semantic caching, and next by adding multiple provider accounts/keys with weighted round-robin.
