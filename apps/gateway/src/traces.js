import crypto from 'node:crypto';
import { pool, memoryStore, incrementTeamUsage } from './db.js';
import { redis } from './rateLimit.js';

const STREAM_KEY = 'tomato:traces:stream';
const pendingBuffer = [];

// Non-blocking enqueue on the hot path
export function enqueueTrace(trace) {
  const event = {
    id: crypto.randomUUID(),
    created_at: new Date().toISOString(),
    ...trace,
  };

  if (redis) {
    redis.xadd(STREAM_KEY, 'MAXLEN', '~', 10000, '*', 'payload', JSON.stringify(event)).catch((err) => {
      console.error('[trace-stream] xadd failed, falling back to memory:', err.message);
      pendingBuffer.push(event);
    });
  } else {
    pendingBuffer.push(event);
  }
}

async function persistTrace(event) {
  if (pool) {
    await pool.query(
      `insert into traces (
        id, request_id, team_id, team_name, route, requested_model, resolved_provider, resolved_model,
        routing_policy, status_code, error_message, prompt_tokens, completion_tokens, total_tokens,
        cost_inr, latency_ms, gateway_overhead_ms, cache_hit, fallback_used, pii_redacted,
        schema_repaired, is_shadow, redacted_prompt_preview
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [
        event.id, event.request_id, event.team_id || null, event.team_name || null, event.route,
        event.requested_model, event.resolved_provider || null, event.resolved_model || null,
        event.routing_policy || null, event.status_code, event.error_message || null,
        event.prompt_tokens || 0, event.completion_tokens || 0, event.total_tokens || 0,
        event.cost_inr || 0, event.latency_ms || 0, event.gateway_overhead_ms || 0,
        Boolean(event.cache_hit), Boolean(event.fallback_used), Boolean(event.pii_redacted),
        Boolean(event.schema_repaired), Boolean(event.is_shadow), event.redacted_prompt_preview || null,
      ]
    );
  } else {
    memoryStore.traces.unshift(event);
    if (memoryStore.traces.length > 2000) memoryStore.traces.pop();
  }

  if (event.team_id && !event.cache_hit && !event.is_shadow && event.total_tokens > 0) {
    await incrementTeamUsage(event.team_id, event.total_tokens, event.cost_inr || 0);
  }
}

let workerTimer = null;
let lastStreamId = '0-0';

export function startTraceWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(async () => {
    // Drain in-memory buffer
    while (pendingBuffer.length > 0) {
      const ev = pendingBuffer.shift();
      try {
        await persistTrace(ev);
      } catch (err) {
        console.error('[trace-worker] persist error:', err.message);
      }
    }
    // Drain Redis Stream if connected
    if (redis) {
      try {
        const res = await redis.xread('COUNT', 50, 'STREAMS', STREAM_KEY, lastStreamId);
        if (res && res[0] && res[0][1]) {
          for (const [id, fields] of res[0][1]) {
            lastStreamId = id;
            const idx = fields.indexOf('payload');
            if (idx !== -1) {
              await persistTrace(JSON.parse(fields[idx + 1]));
            }
          }
        }
      } catch {
        // Ignore transient stream read errors
      }
    }
  }, 250);
  workerTimer.unref?.();
}

export async function getTraces(limit = 100) {
  if (pool) {
    const res = await pool.query(`select * from traces order by created_at desc limit $1`, [limit]);
    return res.rows;
  }
  return memoryStore.traces.slice(0, limit);
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export async function getObservabilitySummary() {
  const traces = await getTraces(1000);
  const total = traces.length;
  const errors = traces.filter((t) => Number(t.status_code) >= 400).length;
  const cacheHits = traces.filter((t) => t.cache_hit).length;
  const fallbacks = traces.filter((t) => t.fallback_used).length;
  const piiRedactions = traces.filter((t) => t.pii_redacted).length;
  const latencies = traces.map((t) => Number(t.latency_ms || 0)).sort((a, b) => a - b);
  const overheads = traces.map((t) => Number(t.gateway_overhead_ms || 0)).sort((a, b) => a - b);

  const spendByTeam = {};
  for (const t of traces) {
    const key = t.team_name || 'unknown';
    if (!spendByTeam[key]) {
      spendByTeam[key] = { team_name: key, requests: 0, tokens: 0, cost_inr: 0, errors: 0 };
    }
    spendByTeam[key].requests += 1;
    spendByTeam[key].tokens += Number(t.total_tokens || 0);
    spendByTeam[key].cost_inr = Number((spendByTeam[key].cost_inr + Number(t.cost_inr || 0)).toFixed(6));
    if (Number(t.status_code) >= 400) spendByTeam[key].errors += 1;
  }

  return {
    total_requests: total,
    error_rate: total ? Number(((errors / total) * 100).toFixed(2)) : 0,
    cache_hit_rate: total ? Number(((cacheHits / total) * 100).toFixed(2)) : 0,
    fallback_count: fallbacks,
    pii_redacted_count: piiRedactions,
    p50_latency_ms: percentile(latencies, 50),
    p95_latency_ms: percentile(latencies, 95),
    p95_gateway_overhead_ms: percentile(overheads, 95),
    spend_by_team: Object.values(spendByTeam).sort((a, b) => b.cost_inr - a.cost_inr),
  };
}
