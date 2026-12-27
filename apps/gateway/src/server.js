import Fastify from 'fastify';
import cors from '@fastify/cors';
import crypto from 'node:crypto';
import { config, PROVIDERS, calculateCostInr } from './config.js';
import { createTeamWithKey, lookupAuth, listTeams, updateTeam, seedDefaults, memoryStore } from './db.js';
import { executeWithFallback, parseChaosHeader } from './providers.js';
import { circuitBreakers } from './circuitBreaker.js';
import { checkRateLimit, checkBudget } from './rateLimit.js';
import { redactMessages, checkBlockedTopics, extractJsonSchema, validateJsonOutput } from './guardrails.js';
import { isCacheableRequest, buildCacheKeyText, lookupSemanticCache, storeSemanticCache } from './semanticCache.js';
import { enqueueTrace, startTraceWorker, getTraces, getObservabilitySummary } from './traces.js';
import { listPrompts, upsertPromptVersion, promotePromptVersion, runPromptEval, listEvalRuns } from './promptsAndEvals.js';
import { runRefundAgent, listOrders } from './refundAgent.js';
import { handleMcpRequest } from './mcp.js';

export function buildServer() {
  const app = Fastify({ logger: false });
  app.register(cors, {
    origin: true,
    exposedHeaders: ['X-Tomato-Provider', 'X-Tomato-Fallback', 'X-Tomato-Cache', 'X-Tomato-Cache-Similarity', 'Retry-After'],
  });

  app.get('/health', async () => ({
    status: 'ok',
    providers: Object.keys(PROVIDERS),
    circuit_breakers: circuitBreakers.snapshot(),
    eval_hooks_enabled: config.enableEvalHooks,
  }));

  // --- Automated Test Hooks (env-flagged) ---
  app.post('/api/eval/team', async (req, reply) => {
    if (!config.enableEvalHooks) return reply.code(404).send({ error: 'Eval hooks disabled' });
    const body = req.body || {};
    const { api_key, team } = await createTeamWithKey({
      name: body.name,
      routing_policy: body.routing_policy || 'cheapest',
      rpm: body.rpm ?? 60,
      budget_inr: body.budget_inr ?? 500,
      blocked_topics: body.blocked_topics || [],
    });
    return { api_key, team_id: team.id };
  });

  app.get('/api/eval/providers', async (req, reply) => {
    if (!config.enableEvalHooks) return reply.code(404).send({ error: 'Eval hooks disabled' });
    return { providers: Object.keys(PROVIDERS) };
  });

  // --- Data Plane: OpenAI-Compatible Chat Completions ---
  app.post('/v1/chat/completions', async (req, reply) => {
    const reqStart = Date.now();
    const requestId = crypto.randomUUID();
    const authHeader = req.headers.authorization || '';
    const rawKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    const auth = await lookupAuth(rawKey);
    if (!auth) {
      return reply.code(401).send({ error: { message: 'Invalid or missing API key', type: 'authentication_error' } });
    }

    const body = req.body || {};
    const requestedModel = body.model || 'auto';
    const teamPolicy = auth.routing_policy || 'cheapest';
    const stream = Boolean(body.stream);
    const chaosFailProvider = parseChaosHeader(req.headers['x-tomato-chaos']);

    // 1. Rate Limit (RPM)
    const rl = await checkRateLimit(auth.key_id, auth.rpm_override || auth.rpm_limit);
    if (!rl.allowed) {
      enqueueTrace({
        request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
        requested_model: requestedModel, routing_policy: teamPolicy, status_code: 429,
        error_message: 'RPM limit exceeded', latency_ms: Date.now() - reqStart, gateway_overhead_ms: Date.now() - reqStart,
      });
      reply.header('Retry-After', String(rl.retryAfterSec));
      return reply.code(429).send({
        error: { message: `Rate limit exceeded (${rl.current}/${rl.limit} RPM)`, type: 'rate_limit_error' },
      });
    }

    // 2. Budget Check (INR + Tokens)
    const budget = checkBudget(auth);
    if (!budget.allowed) {
      enqueueTrace({
        request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
        requested_model: requestedModel, routing_policy: teamPolicy, status_code: 429,
        error_message: budget.reason, latency_ms: Date.now() - reqStart, gateway_overhead_ms: Date.now() - reqStart,
      });
      return reply.code(429).send({ error: { message: budget.reason, type: 'budget_exceeded' } });
    }

    // 3. Input Guardrails: PII Redaction + Blocked Topics
    const { messages: sanitizedMessages, redacted: piiRedacted } = redactMessages(body.messages || []);
    const topicCheck = checkBlockedTopics(sanitizedMessages, auth.blocked_topics);
    if (topicCheck.blocked) {
      enqueueTrace({
        request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
        requested_model: requestedModel, routing_policy: teamPolicy, status_code: 400,
        error_message: `Blocked topic: ${topicCheck.topic}`, pii_redacted: piiRedacted,
        latency_ms: Date.now() - reqStart, gateway_overhead_ms: Date.now() - reqStart,
      });
      return reply.code(400).send({
        error: { message: `Request blocked by policy: topic '${topicCheck.topic}' is not allowed`, type: 'policy_violation' },
      });
    }

    const sanitizedBody = { ...body, messages: sanitizedMessages };
    const promptPreview = sanitizedMessages.map((m) => m.content).filter(Boolean).join(' ').slice(0, 160);

    // 4. Semantic Cache Lookup (per-team isolated)
    const canCache = auth.cache_enabled && isCacheableRequest(sanitizedBody) && !chaosFailProvider;
    let cacheEmbedding = null;
    const cacheKeyText = canCache ? buildCacheKeyText(sanitizedMessages) : '';

    if (canCache) {
      const cacheRes = await lookupSemanticCache({
        teamId: auth.id,
        modelPolicy: `${requestedModel}:${teamPolicy}`,
        promptText: cacheKeyText,
        threshold: auth.cache_threshold,
      });
      cacheEmbedding = cacheRes.embedding;
      if (cacheRes.hit) {
        const latency = Date.now() - reqStart;
        enqueueTrace({
          request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
          requested_model: requestedModel, resolved_provider: 'semantic_cache', resolved_model: cacheRes.response.model,
          routing_policy: teamPolicy, status_code: 200, latency_ms: latency, gateway_overhead_ms: latency,
          cache_hit: true, pii_redacted: piiRedacted, redacted_prompt_preview: promptPreview,
        });
        reply.header('X-Tomato-Cache', 'HIT');
        reply.header('X-Tomato-Cache-Similarity', cacheRes.similarity.toFixed(4));
        return reply.send(cacheRes.response);
      }
    }

    // 5. Provider Execution with Fallback & Circuit Breaker
    const preProviderMs = Date.now() - reqStart;
    try {
      const exec = await executeWithFallback({
        body: sanitizedBody,
        teamPolicy,
        chaosFailProvider,
        stream,
      });

      // Handle SSE Streaming
      if (stream) {
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
          'X-Tomato-Provider': exec.provider,
          'X-Tomato-Fallback': String(exec.fallbackUsed),
        });

        let promptTokens = 0;
        let completionTokens = 0;

        if (exec.type === 'mock-stream') {
          const content = exec.data.choices[0].message.content || '';
          const chunk = {
            id: exec.data.id,
            object: 'chat.completion.chunk',
            created: exec.data.created,
            model: exec.model,
            choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: exec.data.usage,
          };
          reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
          reply.raw.write(`data: [DONE]\n\n`);
          reply.raw.end();
          promptTokens = exec.data.usage.prompt_tokens;
          completionTokens = exec.data.usage.completion_tokens;
        } else {
          const reader = exec.response.body.getReader();
          const decoder = new TextDecoder();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const text = decoder.decode(value, { stream: true });
            reply.raw.write(text);
            // Parse usage if present in final SSE chunk
            for (const line of text.split('\n')) {
              if (line.startsWith('data: ') && !line.includes('[DONE]')) {
                try {
                  const parsed = JSON.parse(line.slice(6));
                  if (parsed.usage) {
                    promptTokens = parsed.usage.prompt_tokens || promptTokens;
                    completionTokens = parsed.usage.completion_tokens || completionTokens;
                  }
                } catch {}
              }
            }
          }
          reply.raw.end();
        }

        const totalTokens = promptTokens + completionTokens;
        const costInr = calculateCostInr(exec.provider, exec.model, promptTokens, completionTokens);
        enqueueTrace({
          request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
          requested_model: requestedModel, resolved_provider: exec.provider, resolved_model: exec.model,
          routing_policy: teamPolicy, status_code: 200, prompt_tokens: promptTokens,
          completion_tokens: completionTokens, total_tokens: totalTokens, cost_inr: costInr,
          latency_ms: Date.now() - reqStart, gateway_overhead_ms: preProviderMs,
          cache_hit: false, fallback_used: exec.fallbackUsed, pii_redacted: piiRedacted,
          redacted_prompt_preview: promptPreview,
        });
        return reply;
      }

      // Non-streaming JSON response
      let responseData = exec.data;
      let schemaRepaired = false;

      // 6. Output Guardrail: JSON-Schema Validation + 1 Auto-Repair Retry
      const schema = extractJsonSchema(body);
      if (schema) {
        const content = responseData?.choices?.[0]?.message?.content || '';
        const check = validateJsonOutput(content, schema);
        if (!check.valid) {
          const repairBody = {
            ...sanitizedBody,
            messages: [
              ...sanitizedMessages,
              { role: 'assistant', content },
              {
                role: 'user',
                content: `Your previous output failed JSON schema validation: ${check.error}. Return ONLY valid JSON matching the schema.`,
              },
            ],
          };
          const repaired = await executeWithFallback({
            body: repairBody,
            teamPolicy,
            chaosFailProvider,
            stream: false,
          });
          responseData = repaired.data;
          schemaRepaired = true;
        }
      }

      const usage = responseData?.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      const totalTokens = usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0);
      const costInr = calculateCostInr(exec.provider, exec.model, usage.prompt_tokens || 0, usage.completion_tokens || 0);

      // Async cache write (off hot path)
      if (canCache && cacheEmbedding) {
        storeSemanticCache({
          teamId: auth.id,
          modelPolicy: `${requestedModel}:${teamPolicy}`,
          promptText: cacheKeyText,
          embedding: cacheEmbedding,
          responseJson: responseData,
          ttlSeconds: auth.cache_ttl_seconds,
        }).catch(() => {});
      }

      // G3 Shadow Traffic (fire-and-forget)
      if (auth.shadow_enabled && auth.shadow_provider && auth.shadow_provider !== exec.provider) {
        const shadowStart = Date.now();
        executeWithFallback({
          body: { ...sanitizedBody, model: PROVIDERS[auth.shadow_provider]?.models?.[teamPolicy] || 'auto' },
          teamPolicy,
          stream: false,
        })
          .then((sRes) => {
            const sUsage = sRes.data?.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
            enqueueTrace({
              request_id: `${requestId}-shadow`, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
              requested_model: requestedModel, resolved_provider: sRes.provider, resolved_model: sRes.model,
              routing_policy: teamPolicy, status_code: 200, prompt_tokens: sUsage.prompt_tokens,
              completion_tokens: sUsage.completion_tokens, total_tokens: sUsage.total_tokens,
              cost_inr: calculateCostInr(sRes.provider, sRes.model, sUsage.prompt_tokens, sUsage.completion_tokens),
              latency_ms: Date.now() - shadowStart, is_shadow: true,
            });
          })
          .catch(() => {});
      }

      enqueueTrace({
        request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
        requested_model: requestedModel, resolved_provider: exec.provider, resolved_model: exec.model,
        routing_policy: teamPolicy, status_code: 200, prompt_tokens: usage.prompt_tokens || 0,
        completion_tokens: usage.completion_tokens || 0, total_tokens: totalTokens, cost_inr: costInr,
        latency_ms: Date.now() - reqStart, gateway_overhead_ms: preProviderMs,
        cache_hit: false, fallback_used: exec.fallbackUsed, pii_redacted: piiRedacted,
        schema_repaired: schemaRepaired, redacted_prompt_preview: promptPreview,
      });

      reply.header('X-Tomato-Provider', exec.provider);
      reply.header('X-Tomato-Fallback', String(exec.fallbackUsed));
      reply.header('X-Tomato-Cache', 'MISS');
      return reply.send(responseData);
    } catch (err) {
      enqueueTrace({
        request_id: requestId, team_id: auth.id, team_name: auth.name, route: '/v1/chat/completions',
        requested_model: requestedModel, routing_policy: teamPolicy, status_code: err.status || 502,
        error_message: err.message, latency_ms: Date.now() - reqStart, gateway_overhead_ms: preProviderMs,
        pii_redacted: piiRedacted, redacted_prompt_preview: promptPreview,
      });
      return reply.code(err.status || 502).send({ error: { message: err.message, type: 'provider_error' } });
    }
  });

  // --- Control Plane & Admin APIs ---
  app.get('/api/admin/teams', async () => ({ teams: await listTeams(), default_demo_key: memoryStore.defaultDemoKey || null }));
  app.post('/api/admin/teams', async (req) => createTeamWithKey(req.body || {}));
  app.patch('/api/admin/teams/:id', async (req, reply) => {
    const updated = await updateTeam(req.params.id, req.body || {});
    if (!updated) return reply.code(404).send({ error: 'Team not found' });
    return { team: updated };
  });

  app.get('/api/admin/traces', async (req) => ({ traces: await getTraces(Number(req.query?.limit || 100)) }));
  app.get('/api/admin/metrics', async () => ({
    ...(await getObservabilitySummary()),
    circuit_breakers: circuitBreakers.snapshot(),
  }));

  app.get('/api/admin/prompts', async () => ({ prompts: listPrompts() }));
  app.post('/api/admin/prompts', async (req) => upsertPromptVersion(req.body || {}));
  app.post('/api/admin/prompts/:slug/promote', async (req, reply) => {
    const res = promotePromptVersion(req.params.slug, req.body?.version);
    if (!res) return reply.code(404).send({ error: 'Prompt or version not found' });
    return res;
  });

  app.get('/api/admin/evals', async () => ({ runs: listEvalRuns() }));
  app.post('/api/admin/evals/run', async (req) => runPromptEval(req.body || {}));

  // --- Reference App: Tomato Refund Agent ---
  app.get('/api/orders', async () => ({ orders: await listOrders() }));
  app.post('/api/agent/refund', async (req, reply) => {
    const { message, api_key, city } = req.body || {};
    if (!message) return reply.code(400).send({ error: 'message is required' });
    const keyToUse = api_key || memoryStore.defaultDemoKey;
    if (!keyToUse) return reply.code(400).send({ error: 'api_key is required' });
    const baseUrl = `http://127.0.0.1:${config.port}`;
    try {
      const result = await runRefundAgent({ message, gatewayBaseUrl: baseUrl, apiKey: keyToUse, city });
      return result;
    } catch (err) {
      return reply.code(502).send({ error: err.message });
    }
  });

  // --- Bonus: MCP Server ---
  app.post('/mcp', async (req) => handleMcpRequest(req.body));

  return app;
}

if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  await seedDefaults();
  startTraceWorker();
  const app = buildServer();
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`[tomato-gateway] listening on http://0.0.0.0:${config.port}`);
}
