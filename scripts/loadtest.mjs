// G2 Load Test: 50 concurrent SSE streams measuring gateway overhead p50/p95
const BASE_URL = process.env.GATEWAY_URL || 'http://127.0.0.1:4000';
const CONCURRENCY = Number(process.env.CONCURRENCY || 50);

async function run() {
  const teamRes = await fetch(`${BASE_URL}/api/eval/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `loadtest-${Date.now()}`, rpm: 5000, budget_inr: 10000 }),
  });
  const { api_key } = await teamRes.json();
  if (!api_key) throw new Error('Failed to create loadtest team');

  const latencies = [];
  let failures = 0;

  const tasks = Array.from({ length: CONCURRENCY }, async (_, i) => {
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE_URL}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${api_key}`,
        },
        body: JSON.stringify({
          model: 'auto',
          stream: true,
          messages: [{ role: 'user', content: `Load test stream #${i}` }],
        }),
      });
      if (!res.ok) failures++;
      await res.text();
      latencies.push(performance.now() - t0);
    } catch {
      failures++;
    }
  });

  await Promise.all(tasks);
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)] || 0;
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  console.log(JSON.stringify({ concurrency: CONCURRENCY, completed: latencies.length, failures, p50_ms: Number(p50.toFixed(2)), p95_ms: Number(p95.toFixed(2)) }, null, 2));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
