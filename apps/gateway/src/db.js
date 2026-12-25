import pg from 'pg';
import crypto from 'node:crypto';
import { config } from './config.js';

const { Pool } = pg;

export const pool = config.databaseUrl
  ? new Pool({
      connectionString: config.databaseUrl,
      ssl: config.databaseUrl.includes('localhost') ? false : { rejectUnauthorized: false },
      max: 20,
    })
  : null;

// In-memory store used seamlessly when DATABASE_URL is not set (local dev / CI / tests)
export const memoryStore = {
  teams: new Map(),
  apiKeys: new Map(), // keyHash -> { id, team_id, key_prefix, label, rpm_override, active }
  semanticCache: [], // { id, team_id, model_policy, prompt_text, embedding, response_json, hits, expires_at }
  traces: [],
  prompts: new Map(), // slug -> { id, slug, description, live_version, versions: Map<version, {template, variables}> }
  evalDatasets: new Map(),
  evalRuns: new Map(),
  mockOrders: new Map([
    ['TOM-1001', { order_id: 'TOM-1001', customer_name: 'Aarav Sharma', customer_phone: '+91-9876543210', customer_email: 'aarav@example.com', item_summary: '2x Butter Chicken, 4x Garlic Naan', amount_inr: 840, status: 'delayed', delivery_delay_mins: 65, refund_amount_inr: 0, refund_reason: null }],
    ['TOM-1002', { order_id: 'TOM-1002', customer_name: 'Priya Nair', customer_phone: '+91-9123456789', customer_email: 'priya@example.com', item_summary: '1x Veg Biryani, 1x Raita (missing item)', amount_inr: 420, status: 'delivered', delivery_delay_mins: 10, refund_amount_inr: 0, refund_reason: null }],
    ['TOM-1003', { order_id: 'TOM-1003', customer_name: 'Rohan Verma', customer_phone: '+91-9988776655', customer_email: 'rohan@example.com', item_summary: '3x Margherita Pizza', amount_inr: 1290, status: 'cancelled', delivery_delay_mins: 0, refund_amount_inr: 0, refund_reason: null }],
    ['TOM-1004', { order_id: 'TOM-1004', customer_name: 'Sneha Iyer', customer_phone: '+91-9811223344', customer_email: 'sneha@example.com', item_summary: '1x Paneer Tikka Bowl', amount_inr: 350, status: 'refunded', delivery_delay_mins: 0, refund_amount_inr: 350, refund_reason: 'Duplicate charge' }],
  ]),
};

export function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

export function generateApiKey() {
  const raw = `tmt_live_${crypto.randomBytes(24).toString('hex')}`;
  return { raw, hash: hashApiKey(raw), prefix: raw.slice(0, 14) };
}

export async function createTeamWithKey({
  name,
  routing_policy = 'cheapest',
  rpm = 60,
  budget_inr = 500,
  token_budget = 5000000,
  blocked_topics = [],
  cache_enabled = true,
  cache_threshold = 0.9,
  cache_ttl_seconds = 3600,
}) {
  const teamName = name || `team-${crypto.randomBytes(4).toString('hex')}`;
  const { raw, hash, prefix } = generateApiKey();

  if (pool) {
    const teamRes = await pool.query(
      `insert into teams (name, routing_policy, rpm_limit, budget_inr, token_budget, blocked_topics, cache_enabled, cache_threshold, cache_ttl_seconds)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning *`,
      [teamName, routing_policy, rpm, budget_inr, token_budget, blocked_topics, cache_enabled, cache_threshold, cache_ttl_seconds]
    );
    const team = teamRes.rows[0];
    await pool.query(
      `insert into api_keys (team_id, key_hash, key_prefix, label) values ($1, $2, $3, 'default')`,
      [team.id, hash, prefix]
    );
    return { team, api_key: raw };
  }

  const team = {
    id: crypto.randomUUID(),
    name: teamName,
    routing_policy,
    rpm_limit: Number(rpm),
    budget_inr: Number(budget_inr),
    spent_inr: 0,
    token_budget: Number(token_budget),
    tokens_used: 0,
    blocked_topics: Array.isArray(blocked_topics) ? blocked_topics : [],
    cache_enabled,
    cache_threshold,
    cache_ttl_seconds,
    shadow_enabled: false,
    shadow_provider: null,
    created_at: new Date().toISOString(),
  };
  memoryStore.teams.set(team.id, team);
  memoryStore.apiKeys.set(hash, {
    id: crypto.randomUUID(),
    team_id: team.id,
    key_hash: hash,
    key_prefix: prefix,
    label: 'default',
    rpm_override: null,
    active: true,
  });
  return { team, api_key: raw };
}

export async function lookupAuth(rawKey) {
  if (!rawKey) return null;
  const hash = hashApiKey(rawKey);
  if (pool) {
    const res = await pool.query(
      `select k.id as key_id, k.rpm_override, k.active, t.*
       from api_keys k
       join teams t on t.id = k.team_id
       where k.key_hash = $1 and k.active = true`,
      [hash]
    );
    return res.rows[0] || null;
  }
  const keyRec = memoryStore.apiKeys.get(hash);
  if (!keyRec || !keyRec.active) return null;
  const team = memoryStore.teams.get(keyRec.team_id);
  if (!team) return null;
  return { ...team, key_id: keyRec.id, rpm_override: keyRec.rpm_override };
}

export async function listTeams() {
  if (pool) {
    const res = await pool.query(`select * from teams order by created_at desc`);
    return res.rows;
  }
  return Array.from(memoryStore.teams.values());
}

export async function updateTeam(teamId, patch) {
  const allowed = ['routing_policy', 'rpm_limit', 'budget_inr', 'token_budget', 'blocked_topics', 'cache_enabled', 'cache_threshold', 'cache_ttl_seconds', 'shadow_enabled', 'shadow_provider'];
  if (pool) {
    const sets = [];
    const vals = [];
    let i = 1;
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        sets.push(`${k} = $${i++}`);
        vals.push(patch[k]);
      }
    }
    if (!sets.length) return null;
    vals.push(teamId);
    const res = await pool.query(`update teams set ${sets.join(', ')} where id = $${i} returning *`, vals);
    return res.rows[0] || null;
  }
  const team = memoryStore.teams.get(teamId);
  if (!team) return null;
  for (const k of allowed) {
    if (patch[k] !== undefined) team[k] = patch[k];
  }
  return team;
}

export async function incrementTeamUsage(teamId, tokens, costInr) {
  if (!teamId) return;
  if (pool) {
    await pool.query(
      `update teams set tokens_used = tokens_used + $1, spent_inr = spent_inr + $2 where id = $3`,
      [tokens, costInr, teamId]
    );
    return;
  }
  const team = memoryStore.teams.get(teamId);
  if (team) {
    team.tokens_used += tokens;
    team.spent_inr = Number((team.spent_inr + costInr).toFixed(6));
  }
}

export async function seedDefaults() {
  // Seed a default refund-agent team and prompt v1/v2 if empty
  const teams = await listTeams();
  if (teams.length === 0) {
    const created = await createTeamWithKey({
      name: 'refund-support',
      routing_policy: 'cheapest',
      rpm: 120,
      budget_inr: 1000,
      blocked_topics: ['competitor_pricing', 'internal_salaries'],
    });
    memoryStore.defaultDemoKey = created.api_key;
    console.log(`[seed] Created default team 'refund-support' with key: ${created.api_key}`);
  }
  if (!memoryStore.prompts.has('refund-resolution')) {
    memoryStore.prompts.set('refund-resolution', {
      id: crypto.randomUUID(),
      slug: 'refund-resolution',
      description: 'Tomato customer refund resolution system prompt',
      live_version: 1,
      versions: new Map([
        [1, { version: 1, template: 'You are Tomato Refund Support for {{city}}. Help resolve order issues politely using tools.', variables: ['city'] }],
        [2, { version: 2, template: 'You are Tomato Senior Refund Specialist for {{city}}. Always verify order_id via lookup_order before issuing refunds. Delays >45 mins qualify for 50% refund; cancelled orders qualify for 100% refund.', variables: ['city'] }],
      ]),
    });
  }
}
