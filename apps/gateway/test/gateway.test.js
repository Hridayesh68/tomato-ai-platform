import test from 'node:test';
import assert from 'node:assert/strict';

process.env.MOCK_PROVIDERS = 'true';
process.env.ENABLE_EVAL_HOOKS = 'true';

const { buildServer } = await import('../src/server.js');
const { seedDefaults } = await import('../src/db.js');
const { startTraceWorker } = await import('../src/traces.js');
const { redactPII } = await import('../src/guardrails.js');

await seedDefaults();
startTraceWorker();
const app = buildServer();

test('GET /api/eval/providers returns gemini and groq', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/eval/providers' });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.providers.sort(), ['gemini', 'groq']);
});

test('POST /api/eval/team creates team and returns api_key; unknown model routes by policy', async () => {
  const tRes = await app.inject({
    method: 'POST',
    url: '/api/eval/team',
    payload: { rpm: 10, budget_inr: 100, blocked_topics: ['crypto_scam'] },
  });
  assert.equal(tRes.statusCode, 200);
  const { api_key } = tRes.json();
  assert.ok(api_key.startsWith('tmt_live_'));

  const cRes = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Hello Tomato!' }] },
  });
  assert.equal(cRes.statusCode, 200);
  assert.equal(cRes.headers['x-tomato-provider'], 'groq');
  assert.equal(cRes.headers['x-tomato-cache'], 'MISS');

  // Second identical call hits semantic cache
  const cRes2 = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Hello Tomato!' }] },
  });
  assert.equal(cRes2.statusCode, 200);
  assert.equal(cRes2.headers['x-tomato-cache'], 'HIT');
});

test('Chaos header X-Tomato-Chaos forces fallback to gemini and still succeeds', async () => {
  const tRes = await app.inject({ method: 'POST', url: '/api/eval/team', payload: { rpm: 20 } });
  const { api_key } = tRes.json();

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: {
      authorization: `Bearer ${api_key}`,
      'x-tomato-chaos': 'fail-provider=groq',
    },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Test chaos fallback' }] },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-tomato-provider'], 'gemini');
  assert.equal(res.headers['x-tomato-fallback'], 'true');
});

test('SSE streaming works on /v1/chat/completions', async () => {
  const tRes = await app.inject({ method: 'POST', url: '/api/eval/team', payload: { rpm: 20 } });
  const { api_key } = tRes.json();

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', stream: true, messages: [{ role: 'user', content: 'Stream me' }] },
  });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('data: '));
  assert.ok(res.body.includes('[DONE]'));
});

test('Rate limit returns 429 when RPM exceeded', async () => {
  const tRes = await app.inject({ method: 'POST', url: '/api/eval/team', payload: { rpm: 1 } });
  const { api_key } = tRes.json();

  const r1 = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Req 1' }] },
  });
  assert.equal(r1.statusCode, 200);

  const r2 = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Req 2' }] },
  });
  assert.equal(r2.statusCode, 429);
});

test('PII redaction masks phone, email, Aadhaar, PAN, and Hindi PII', () => {
  const input = 'Call 9876543210, email test@tomato.in, PAN ABCDE1234F, Aadhaar 1234 5678 9012, मेरा फोन नंबर ९८७६५४३२१०';
  const res = redactPII(input);
  assert.equal(res.redacted, true);
  assert.ok(res.text.includes('[REDACTED_PHONE]'));
  assert.ok(res.text.includes('[REDACTED_EMAIL]'));
  assert.ok(res.text.includes('[REDACTED_PAN]'));
  assert.ok(res.text.includes('[REDACTED_AADHAAR]'));
  assert.ok(!res.text.includes('9876543210'));
  assert.ok(!res.text.includes('ABCDE1234F'));
});

test('Blocked topics are rejected with 400', async () => {
  const tRes = await app.inject({
    method: 'POST',
    url: '/api/eval/team',
    payload: { blocked_topics: ['secret_roadmap'] },
  });
  const { api_key } = tRes.json();

  const res = await app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: `Bearer ${api_key}` },
    payload: { model: 'auto', messages: [{ role: 'user', content: 'Tell me about the secret roadmap' }] },
  });
  assert.equal(res.statusCode, 400);
});

test('MCP server answers tools/list and top_spending_teams', async () => {
  const listRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    payload: { id: 1, method: 'tools/list' },
  });
  assert.equal(listRes.statusCode, 200);
  assert.ok(listRes.json().result.tools.some((t) => t.name === 'top_spending_teams'));

  const callRes = await app.inject({
    method: 'POST',
    url: '/mcp',
    payload: { id: 2, method: 'tools/call', params: { name: 'gateway_health' } },
  });
  assert.equal(callRes.statusCode, 200);
  assert.ok(callRes.json().result.content[0].text.includes('p95_latency_ms'));
});
