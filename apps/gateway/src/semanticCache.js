import crypto from 'node:crypto';
import { config, PROVIDERS } from './config.js';
import { pool, memoryStore } from './db.js';

const EMBEDDING_DIM = 768;

// Deterministic local fallback embedding (bag-of-trigrams hashed into 768-dim unit vector)
// Used when GEMINI_API_KEY is not set; in production uses Gemini text-embedding-004.
function localEmbedding(text) {
  const vec = new Float32Array(EMBEDDING_DIM);
  const clean = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const tokens = clean.split(' ');
  for (const tok of tokens) {
    const h = crypto.createHash('sha256').update(tok).digest();
    const idx = h.readUInt16BE(0) % EMBEDDING_DIM;
    vec[idx] += 1;
    for (let i = 0; i < tok.length - 2; i++) {
      const tri = tok.slice(i, i + 3);
      const th = crypto.createHash('md5').update(tri).digest();
      vec[th.readUInt16BE(0) % EMBEDDING_DIM] += 0.5;
    }
  }
  let norm = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  return Array.from(vec, (v) => Number((v / norm).toFixed(6)));
}

export async function embedText(text) {
  if (!config.geminiApiKey || config.mockProviders) {
    return localEmbedding(text);
  }
  try {
    const res = await fetch(`${PROVIDERS.gemini.embeddingUrl}?key=${config.geminiApiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'models/text-embedding-004',
        content: { parts: [{ text: String(text).slice(0, 4000) }] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return localEmbedding(text);
    const data = await res.json();
    const values = data?.embedding?.values;
    if (Array.isArray(values) && values.length === EMBEDDING_DIM) return values;
    return localEmbedding(text);
  } catch {
    return localEmbedding(text);
  }
}

function cosineSimilarity(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export function isCacheableRequest(body) {
  if (body.stream) return false;
  if (Array.isArray(body.tools) && body.tools.length > 0) return false;
  if (body.temperature !== undefined && Number(body.temperature) > 0.3) return false;
  if (body.messages?.some((m) => m.role === 'tool')) return false;
  return true;
}

export function buildCacheKeyText(messages = []) {
  return messages.map((m) => `${m.role}:${typeof m.content === 'string' ? m.content : ''}`).join('\n');
}

export async function lookupSemanticCache({ teamId, modelPolicy, promptText, threshold = 0.9 }) {
  const embedding = await embedText(promptText);

  if (pool) {
    const vecLiteral = `[${embedding.join(',')}]`;
    const res = await pool.query(
      `select id, response_json, 1 - (embedding <=> $1::vector) as similarity
       from semantic_cache
       where team_id = $2 and model_policy = $3 and expires_at > now()
       order by embedding <=> $1::vector
       limit 1`,
      [vecLiteral, teamId, modelPolicy]
    );
    const row = res.rows[0];
    if (row && Number(row.similarity) >= Number(threshold)) {
      pool.query(`update semantic_cache set hits = hits + 1 where id = $1`, [row.id]).catch(() => {});
      return { hit: true, similarity: Number(row.similarity), response: row.response_json, embedding };
    }
    return { hit: false, embedding };
  }

  const now = Date.now();
  let best = null;
  for (const item of memoryStore.semanticCache) {
    if (item.team_id !== teamId || item.model_policy !== modelPolicy || item.expires_at <= now) continue;
    const sim = cosineSimilarity(embedding, item.embedding);
    if (!best || sim > best.similarity) best = { item, similarity: sim };
  }
  if (best && best.similarity >= Number(threshold)) {
    best.item.hits += 1;
    return { hit: true, similarity: best.similarity, response: best.item.response_json, embedding };
  }
  return { hit: false, embedding };
}

export async function storeSemanticCache({ teamId, modelPolicy, promptText, embedding, responseJson, ttlSeconds = 3600 }) {
  const expiresAt = new Date(Date.now() + Number(ttlSeconds) * 1000);
  if (pool) {
    const vecLiteral = `[${embedding.join(',')}]`;
    await pool.query(
      `insert into semantic_cache (team_id, model_policy, prompt_text, embedding, response_json, expires_at)
       values ($1, $2, $3, $4::vector, $5::jsonb, $6)`,
      [teamId, modelPolicy, promptText.slice(0, 2000), vecLiteral, JSON.stringify(responseJson), expiresAt]
    );
    return;
  }
  memoryStore.semanticCache.push({
    id: crypto.randomUUID(),
    team_id: teamId,
    model_policy: modelPolicy,
    prompt_text: promptText.slice(0, 2000),
    embedding,
    response_json: responseJson,
    hits: 0,
    expires_at: expiresAt.getTime(),
  });
}
