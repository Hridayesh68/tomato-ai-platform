import crypto from 'node:crypto';
import { config, PROVIDERS, ROUTING_POLICIES, KNOWN_MODELS } from './config.js';
import { circuitBreakers } from './circuitBreaker.js';

export function resolveProviderOrder(requestedModel, teamPolicy = 'cheapest') {
  const policyOrder = ROUTING_POLICIES[teamPolicy] || ROUTING_POLICIES.cheapest;
  if (requestedModel && KNOWN_MODELS.has(requestedModel)) {
    const primary = KNOWN_MODELS.get(requestedModel);
    const fallbacks = policyOrder.filter((p) => p !== primary);
    return [primary, ...fallbacks].map((p) => ({
      provider: p,
      model: p === primary ? requestedModel : PROVIDERS[p].models[teamPolicy] || PROVIDERS[p].models.cheapest,
    }));
  }
  // Unknown model (e.g. "auto") routes strictly by team policy
  return policyOrder.map((p) => ({
    provider: p,
    model: PROVIDERS[p].models[teamPolicy] || PROVIDERS[p].models.cheapest,
  }));
}

export function parseChaosHeader(headerVal) {
  if (!headerVal) return null;
  const match = String(headerVal).match(/fail-provider=([a-zA-Z0-9_-]+)/);
  return match ? match[1].toLowerCase() : null;
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500 || status === 408;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildMockResponse(providerName, model, body) {
  const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === 'user')?.content || 'Hello';
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const wantsOrder = typeof lastUser === 'string' && /TOM-\d+/i.test(lastUser);

  if (hasTools && wantsOrder && !body.messages.some((m) => m.role === 'tool')) {
    const orderId = lastUser.match(/TOM-\d+/i)[0].toUpperCase();
    return {
      id: `chatcmpl-${crypto.randomBytes(6).toString('hex')}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: `call_${crypto.randomBytes(4).toString('hex')}`,
                type: 'function',
                function: {
                  name: body.tools[0].function.name,
                  arguments: JSON.stringify({ order_id: orderId }),
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
    };
  }

  return {
    id: `chatcmpl-${crypto.randomBytes(6).toString('hex')}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: `[${providerName}/${model}] Processed request: ${String(lastUser).slice(0, 120)}`,
        },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 35, completion_tokens: 24, total_tokens: 59 },
  };
}

async function callSingleProvider(providerName, model, body, { stream }) {
  const provider = PROVIDERS[providerName];
  if (!provider) throw Object.assign(new Error(`Unknown provider: ${providerName}`), { status: 400 });

  const apiKey = provider.apiKey();
  if (config.mockProviders || !apiKey) {
    const mock = buildMockResponse(providerName, model, body);
    if (!stream) return { type: 'json', data: mock };
    return { type: 'mock-stream', data: mock };
  }

  const payload = {
    ...body,
    model,
    stream: Boolean(stream),
  };
  if (stream) {
    payload.stream_options = { include_usage: true };
  }

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.requestTimeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = Object.assign(new Error(`${providerName} HTTP ${res.status}: ${errText.slice(0, 200)}`), {
          status: res.status,
        });
        if (isRetryableStatus(res.status) && attempt === 0) {
          await sleep(150 + Math.random() * 150);
          lastErr = err;
          continue;
        }
        throw err;
      }

      if (stream) {
        return { type: 'stream', response: res };
      }
      const data = await res.json();
      return { type: 'json', data };
    } catch (err) {
      lastErr = err;
      if (attempt === 0 && (err.name === 'TimeoutError' || isRetryableStatus(err.status))) {
        await sleep(150 + Math.random() * 150);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function executeWithFallback({ body, teamPolicy, chaosFailProvider, stream = false }) {
  const candidates = resolveProviderOrder(body.model, teamPolicy);
  const errors = [];
  let fallbackUsed = false;

  for (let idx = 0; idx < candidates.length; idx++) {
    const { provider, model } = candidates[idx];
    if (idx > 0) fallbackUsed = true;

    // Chaos hook: force failure for this provider on this request (do not poison circuit breaker)
    if (chaosFailProvider && chaosFailProvider === provider) {
      errors.push(`${provider}: chaos-injected failure`);
      continue;
    }

    if (!circuitBreakers.canRequest(provider)) {
      errors.push(`${provider}: circuit breaker OPEN`);
      continue;
    }

    try {
      const result = await callSingleProvider(provider, model, body, { stream });
      circuitBreakers.recordSuccess(provider);
      return { ...result, provider, model, fallbackUsed };
    } catch (err) {
      circuitBreakers.recordFailure(provider, err.message);
      errors.push(`${provider}: ${err.message}`);
    }
  }

  const err = new Error(`All providers failed: ${errors.join(' | ')}`);
  err.status = 502;
  throw err;
}
