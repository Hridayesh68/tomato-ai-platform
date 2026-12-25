import crypto from 'node:crypto';
import { memoryStore } from './db.js';
import { executeWithFallback } from './providers.js';
import { calculateCostInr } from './config.js';

export function renderPromptTemplate(template, variables = {}) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (_, key) =>
    variables[key] !== undefined ? String(variables[key]) : `{{${key}}}`
  );
}

export function listPrompts() {
  return Array.from(memoryStore.prompts.values()).map((p) => ({
    id: p.id,
    slug: p.slug,
    description: p.description,
    live_version: p.live_version,
    versions: Array.from(p.versions.values()).sort((a, b) => a.version - b.version),
  }));
}

export function getLivePrompt(slug, vars = {}) {
  const p = memoryStore.prompts.get(slug);
  if (!p) return null;
  const v = p.versions.get(p.live_version);
  if (!v) return null;
  return {
    slug: p.slug,
    version: p.live_version,
    rendered: renderPromptTemplate(v.template, vars),
  };
}

export function upsertPromptVersion({ slug, description = '', template, variables = [] }) {
  let p = memoryStore.prompts.get(slug);
  if (!p) {
    p = {
      id: crypto.randomUUID(),
      slug,
      description,
      live_version: 1,
      versions: new Map(),
    };
    memoryStore.prompts.set(slug, p);
  }
  const nextVersion = p.versions.size + 1;
  const detectedVars = variables.length
    ? variables
    : Array.from(new Set([...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1])));
  p.versions.set(nextVersion, { version: nextVersion, template, variables: detectedVars });
  return { slug, version: nextVersion, live_version: p.live_version };
}

export function promotePromptVersion(slug, version) {
  const p = memoryStore.prompts.get(slug);
  if (!p) return null;
  const vNum = Number(version);
  if (!p.versions.has(vNum)) return null;
  p.live_version = vNum;
  return { slug, live_version: p.live_version };
}

export async function runPromptEval({
  prompt_slug = 'refund-resolution',
  versions = [1, 2],
  models = ['gemini-2.5-flash', 'grok-3-mini'],
  dataset = [
    { input: 'Order TOM-1001 is delayed by 65 minutes. Can I get a refund?', variables: { city: 'Bengaluru' }, expected_contains: 'refund' },
    { input: 'Order TOM-1003 was cancelled. Where is my money?', variables: { city: 'Mumbai' }, expected_contains: 'TOM-1003' },
  ],
}) {
  const runId = crypto.randomUUID();
  const prompt = memoryStore.prompts.get(prompt_slug);
  if (!prompt) throw new Error(`Prompt not found: ${prompt_slug}`);

  const run = {
    id: runId,
    prompt_slug,
    status: 'running',
    config: { versions, models, dataset_size: dataset.length },
    results: [],
    summary: {},
    created_at: new Date().toISOString(),
    completed_at: null,
  };
  memoryStore.evalRuns.set(runId, run);

  const summaryMap = {};

  for (const v of versions) {
    const verObj = prompt.versions.get(Number(v));
    if (!verObj) continue;

    for (const model of models) {
      const bucketKey = `v${v}__${model}`;
      summaryMap[bucketKey] = { version: v, model, passed: 0, total: 0, avg_latency_ms: 0, total_cost_inr: 0 };
      let latSum = 0;

      for (const item of dataset) {
        const sys = renderPromptTemplate(verObj.template, item.variables || {});
        const t0 = Date.now();
        try {
          const res = await executeWithFallback({
            body: {
              model,
              messages: [
                { role: 'system', content: sys },
                { role: 'user', content: item.input },
              ],
              temperature: 0,
            },
            teamPolicy: 'cheapest',
            stream: false,
          });
          const latency = Date.now() - t0;
          const content = res.data?.choices?.[0]?.message?.content || '';
          const usage = res.data?.usage || { prompt_tokens: 0, completion_tokens: 0 };
          const cost = calculateCostInr(res.provider, res.model, usage.prompt_tokens, usage.completion_tokens);
          const passed = item.expected_contains
            ? content.toLowerCase().includes(item.expected_contains.toLowerCase())
            : content.length > 0;

          summaryMap[bucketKey].total += 1;
          if (passed) summaryMap[bucketKey].passed += 1;
          latSum += latency;
          summaryMap[bucketKey].total_cost_inr = Number((summaryMap[bucketKey].total_cost_inr + cost).toFixed(6));

          run.results.push({
            version: v,
            model,
            provider: res.provider,
            input: item.input,
            output_preview: content.slice(0, 200),
            passed,
            latency_ms: latency,
            cost_inr: cost,
          });
        } catch (err) {
          summaryMap[bucketKey].total += 1;
          run.results.push({
            version: v,
            model,
            input: item.input,
            error: err.message,
            passed: false,
            latency_ms: Date.now() - t0,
            cost_inr: 0,
          });
        }
      }
      summaryMap[bucketKey].accuracy = summaryMap[bucketKey].total
        ? Number(((summaryMap[bucketKey].passed / summaryMap[bucketKey].total) * 100).toFixed(1))
        : 0;
      summaryMap[bucketKey].avg_latency_ms = summaryMap[bucketKey].total
        ? Math.round(latSum / summaryMap[bucketKey].total)
        : 0;
    }
  }

  run.summary = summaryMap;
  run.status = 'completed';
  run.completed_at = new Date().toISOString();
  return run;
}

export function listEvalRuns() {
  return Array.from(memoryStore.evalRuns.values()).reverse();
}
