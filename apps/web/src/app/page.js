'use client';

import { useEffect, useState, useCallback } from 'react';

const DEFAULT_GW = process.env.NEXT_PUBLIC_GATEWAY_URL || 'http://localhost:4000';

export default function HomePage() {
  const [gatewayUrl, setGatewayUrl] = useState(DEFAULT_GW);
  const [tab, setTab] = useState('overview');
  const [health, setHealth] = useState(null);
  const [metrics, setMetrics] = useState(null);
  const [traces, setTraces] = useState([]);
  const [teams, setTeams] = useState([]);
  const [demoKey, setDemoKey] = useState('');
  const [prompts, setPrompts] = useState([]);
  const [evalRuns, setEvalRuns] = useState([]);
  const [orders, setOrders] = useState([]);
  const [error, setError] = useState('');

  // Form states
  const [newTeamName, setNewTeamName] = useState('');
  const [newTeamPolicy, setNewTeamPolicy] = useState('cheapest');
  const [newTeamRpm, setNewTeamRpm] = useState('60');
  const [newTeamBudget, setNewTeamBudget] = useState('500');
  const [newTeamBlocked, setNewTeamBlocked] = useState('competitor_pricing');
  const [createdKey, setCreatedKey] = useState('');

  // Prompt form
  const [promptTemplate, setPromptTemplate] = useState(
    'You are Tomato Refund Specialist for {{city}}. Verify order_id via lookup_order before issuing refunds.'
  );
  const [evalBusy, setEvalBusy] = useState(false);

  // Refund Agent state
  const [agentInput, setAgentInput] = useState('My order TOM-1001 is delayed by 65 minutes. Can I get a refund?');
  const [agentKey, setAgentKey] = useState('');
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentOutput, setAgentOutput] = useState(null);

  // Chaos Playground state
  const [pgPrompt, setPgPrompt] = useState('Hi, my phone is 9876543210 and PAN is ABCDE1234F. Where is my order?');
  const [pgChaos, setPgChaos] = useState('');
  const [pgOutput, setPgOutput] = useState(null);
  const [pgBusy, setPgBusy] = useState(false);

  const refreshAll = useCallback(async () => {
    setError('');
    try {
      const [h, m, tr, tm, pr, ev, ord] = await Promise.all([
        fetch(`${gatewayUrl}/health`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/admin/metrics`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/admin/traces?limit=50`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/admin/teams`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/admin/prompts`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/admin/evals`).then((r) => r.json()),
        fetch(`${gatewayUrl}/api/orders`).then((r) => r.json()),
      ]);
      setHealth(h);
      setMetrics(m);
      setTraces(tr.traces || []);
      setTeams(tm.teams || []);
      if (tm.default_demo_key && !demoKey) {
        setDemoKey(tm.default_demo_key);
        setAgentKey((prev) => prev || tm.default_demo_key);
      }
      setPrompts(pr.prompts || []);
      setEvalRuns(ev.runs || []);
      setOrders(ord.orders || []);
    } catch (err) {
      setError(`Cannot reach gateway at ${gatewayUrl}: ${err.message}`);
    }
  }, [gatewayUrl, demoKey]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  async function handleCreateTeam(e) {
    e.preventDefault();
    const res = await fetch(`${gatewayUrl}/api/admin/teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newTeamName || undefined,
        routing_policy: newTeamPolicy,
        rpm: Number(newTeamRpm),
        budget_inr: Number(newTeamBudget),
        blocked_topics: newTeamBlocked.split(',').map((s) => s.trim()).filter(Boolean),
      }),
    });
    const data = await res.json();
    if (data.api_key) {
      setCreatedKey(data.api_key);
      setAgentKey(data.api_key);
      setNewTeamName('');
      refreshAll();
    }
  }

  async function handleAddPromptVersion() {
    await fetch(`${gatewayUrl}/api/admin/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'refund-resolution', template: promptTemplate }),
    });
    refreshAll();
  }

  async function handlePromote(slug, version) {
    await fetch(`${gatewayUrl}/api/admin/prompts/${slug}/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    });
    refreshAll();
  }

  async function handleRunEval() {
    setEvalBusy(true);
    try {
      await fetch(`${gatewayUrl}/api/admin/evals/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt_slug: 'refund-resolution',
          versions: [1, 2],
          models: ['openai/gpt-oss-20b', 'gemini-3.5-flash-lite'],
        }),
      });
      await refreshAll();
    } finally {
      setEvalBusy(false);
    }
  }

  async function handleRunAgent(e) {
    e.preventDefault();
    setAgentBusy(true);
    try {
      const res = await fetch(`${gatewayUrl}/api/agent/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: agentInput, api_key: agentKey || demoKey }),
      });
      setAgentOutput(await res.json());
      await refreshAll();
    } finally {
      setAgentBusy(false);
    }
  }

  async function handlePlayground(e) {
    e.preventDefault();
    setPgBusy(true);
    try {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${agentKey || demoKey}`,
      };
      if (pgChaos) headers['X-Tomato-Chaos'] = `fail-provider=${pgChaos}`;
      const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: pgPrompt }],
        }),
      });
      const json = await res.json();
      setPgOutput({
        status: res.status,
        provider: res.headers.get('x-tomato-provider'),
        fallback: res.headers.get('x-tomato-fallback'),
        cache: res.headers.get('x-tomato-cache'),
        body: json,
      });
      await refreshAll();
    } finally {
      setPgBusy(false);
    }
  }

  return (
    <div className="container">
      <header className="header">
        <div>
          <div className="brand">
            <span>🍅 Tomato AI Platform</span>
            <span className={`badge ${health?.status === 'ok' ? 'badge-ok' : ''}`}>
              {health?.status === 'ok' ? 'Gateway Online' : 'Gateway Disconnected'}
            </span>
          </div>
          <div className="muted">Multi-tenant OpenAI-compatible LLM Gateway · Gemini + Grok · Supabase pgvector</div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input
            className="input"
            style={{ width: 260, marginBottom: 0 }}
            value={gatewayUrl}
            onChange={(e) => setGatewayUrl(e.target.value)}
            placeholder="Gateway URL (Railway)"
          />
          <button className="btn btn-secondary" onClick={refreshAll}>Refresh</button>
        </div>
      </header>

      {error && (
        <div className="card" style={{ borderColor: '#ef4444', color: '#fca5a5' }}>
          {error} — Start the gateway (`npm run dev:gateway`) or paste your Railway Gateway URL above.
        </div>
      )}

      <nav className="tabs">
        {[
          ['overview', 'Observability & Traces'],
          ['teams', 'Teams & Budgets'],
          ['prompts', 'Prompts & Evals'],
          ['agent', 'Refund Agent (M8)'],
          ['playground', 'Chaos & PII Tester'],
        ].map(([id, label]) => (
          <button key={id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </nav>

      {tab === 'overview' && (
        <>
          <div className="grid-4">
            <div className="card">
              <div className="stat-label">Total Requests</div>
              <div className="stat-val">{metrics?.total_requests ?? 0}</div>
            </div>
            <div className="card">
              <div className="stat-label">Latency (p50 / p95)</div>
              <div className="stat-val">{metrics?.p50_latency_ms ?? 0}ms / {metrics?.p95_latency_ms ?? 0}ms</div>
            </div>
            <div className="card">
              <div className="stat-label">Error Rate / Fallbacks</div>
              <div className="stat-val">{metrics?.error_rate ?? 0}% · {metrics?.fallback_count ?? 0}</div>
            </div>
            <div className="card">
              <div className="stat-label">Semantic Cache Hit Rate</div>
              <div className="stat-val">{metrics?.cache_hit_rate ?? 0}%</div>
            </div>
          </div>

          <div className="card">
            <h3>Spend by Team (INR)</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Team</th><th>Requests</th><th>Tokens</th><th>Spend (₹)</th><th>Errors</th></tr>
                </thead>
                <tbody>
                  {(metrics?.spend_by_team || []).map((s) => (
                    <tr key={s.team_name}>
                      <td>{s.team_name}</td>
                      <td>{s.requests}</td>
                      <td>{s.tokens}</td>
                      <td>₹{Number(s.cost_inr).toFixed(4)}</td>
                      <td>{s.errors}</td>
                    </tr>
                  ))}
                  {(!metrics?.spend_by_team || metrics.spend_by_team.length === 0) && (
                    <tr><td colSpan={5} className="muted">No traffic yet. Try the Refund Agent or Chaos Tester.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card">
            <h3>Recent Async Traces</h3>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Team</th><th>Provider / Model</th><th>Status</th><th>Tokens</th><th>Cost (₹)</th><th>Latency</th><th>Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {traces.map((t) => (
                    <tr key={t.id}>
                      <td>{t.team_name || '-'}</td>
                      <td className="mono">{t.resolved_provider || '-'} / {t.resolved_model || t.requested_model}</td>
                      <td>{t.status_code}</td>
                      <td>{t.total_tokens}</td>
                      <td>₹{Number(t.cost_inr || 0).toFixed(4)}</td>
                      <td>{t.latency_ms}ms</td>
                      <td className="mono">
                        {t.cache_hit ? 'CACHE ' : ''}
                        {t.fallback_used ? 'FALLBACK ' : ''}
                        {t.pii_redacted ? 'PII_REDACTED ' : ''}
                        {t.schema_repaired ? 'REPAIRED ' : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {tab === 'teams' && (
        <div className="grid-2">
          <div className="card">
            <h3>Create Team & Virtual API Key</h3>
            <form onSubmit={handleCreateTeam}>
              <input className="input" placeholder="Team name (e.g. checkout-team)" value={newTeamName} onChange={(e) => setNewTeamName(e.target.value)} />
              <select className="select" value={newTeamPolicy} onChange={(e) => setNewTeamPolicy(e.target.value)}>
                <option value="cheapest">cheapest (Gemini Flash → Grok Mini)</option>
                <option value="fastest">fastest (Gemini Flash → Grok Mini)</option>
                <option value="best_quality">best_quality (Grok 3 → Gemini Pro)</option>
              </select>
              <input className="input" type="number" placeholder="RPM limit" value={newTeamRpm} onChange={(e) => setNewTeamRpm(e.target.value)} />
              <input className="input" type="number" placeholder="Budget (INR)" value={newTeamBudget} onChange={(e) => setNewTeamBudget(e.target.value)} />
              <input className="input" placeholder="Blocked topics (comma-separated)" value={newTeamBlocked} onChange={(e) => setNewTeamBlocked(e.target.value)} />
              <button className="btn" type="submit">Create Team & Key</button>
            </form>
            {createdKey && (
              <div style={{ marginTop: 12 }}>
                <div className="muted">New Virtual API Key (copy now):</div>
                <pre className="mono">{createdKey}</pre>
              </div>
            )}
          </div>

          <div className="card">
            <h3>Registered Teams</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Name</th><th>Policy</th><th>RPM</th><th>Spent / Budget</th></tr></thead>
                <tbody>
                  {teams.map((t) => (
                    <tr key={t.id}>
                      <td>{t.name}</td>
                      <td className="mono">{t.routing_policy}</td>
                      <td>{t.rpm_limit}</td>
                      <td>₹{Number(t.spent_inr || 0).toFixed(3)} / ₹{Number(t.budget_inr || 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'prompts' && (
        <div className="grid-2">
          <div className="card">
            <h3>Prompt Registry (Zero-Deploy Promotion)</h3>
            {prompts.map((p) => (
              <div key={p.slug} style={{ marginBottom: 14 }}>
                <div><strong>{p.slug}</strong> · Live: <span className="badge badge-ok">v{p.live_version}</span></div>
                {p.versions.map((v) => (
                  <div key={v.version} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, marginTop: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="mono">v{v.version} (vars: {v.variables.join(', ')})</span>
                      {p.live_version !== v.version && (
                        <button className="btn btn-secondary" onClick={() => handlePromote(p.slug, v.version)}>Promote Live</button>
                      )}
                    </div>
                    <div className="muted" style={{ marginTop: 6 }}>{v.template}</div>
                  </div>
                ))}
              </div>
            ))}
            <textarea className="textarea" rows={3} value={promptTemplate} onChange={(e) => setPromptTemplate(e.target.value)} />
            <button className="btn" onClick={handleAddPromptVersion}>Add New Version</button>
          </div>

          <div className="card">
            <h3>Eval Runner (v1 vs v2 across Gemini & Grok)</h3>
            <button className="btn" disabled={evalBusy} onClick={handleRunEval}>
              {evalBusy ? 'Running Eval...' : 'Run v1 vs v2 Comparison'}
            </button>
            <div style={{ marginTop: 14 }}>
              {evalRuns.map((run) => (
                <div key={run.id} style={{ marginBottom: 12 }}>
                  <div className="mono">Run {run.id.slice(0, 8)} · {run.status}</div>
                  <pre>{JSON.stringify(run.summary, null, 2)}</pre>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {tab === 'agent' && (
        <div className="grid-2">
          <div className="card">
            <h3>Tomato Refund-Resolution Agent</h3>
            <p className="muted">Calls ONLY your gateway&apos;s <span className="mono">/v1/chat/completions</span> with tool calling (<span className="mono">lookup_order</span>, <span className="mono">issue_refund</span>).</p>
            <form onSubmit={handleRunAgent}>
              <input className="input mono" placeholder="Virtual API Key (tmt_live_...)" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} />
              <textarea className="textarea" rows={3} value={agentInput} onChange={(e) => setAgentInput(e.target.value)} />
              <button className="btn" disabled={agentBusy} type="submit">{agentBusy ? 'Agent Thinking...' : 'Send to Refund Agent'}</button>
            </form>
            {agentOutput && (
              <div style={{ marginTop: 12 }}>
                <div style={{ marginBottom: 8 }}>
                  <strong>Agent Reply</strong> (Prompt v{agentOutput.prompt_version || 1} · {agentOutput.model || 'auto'}):
                  <div style={{ background: 'var(--surface-2)', padding: 10, borderRadius: 8, marginTop: 6 }}>
                    {agentOutput.reply || agentOutput.error || 'No reply'}
                  </div>
                </div>
                {Array.isArray(agentOutput.tool_steps) && agentOutput.tool_steps.length > 0 && (
                  <div style={{ marginBottom: 8 }}>
                    <strong>Tool Steps ({agentOutput.tool_steps.length}):</strong>
                    {agentOutput.tool_steps.map((s, idx) => (
                      <div key={idx} className="mono" style={{ background: '#090b10', border: '1px solid var(--border)', borderRadius: 8, padding: 8, marginTop: 6 }}>
                        <div>Step {idx + 1}: <strong>{s.tool}</strong>({JSON.stringify(s.args)})</div>
                        <div className="muted" style={{ marginTop: 4 }}>Result: {JSON.stringify(s.result)}</div>
                      </div>
                    ))}
                  </div>
                )}
                <pre>{JSON.stringify(agentOutput, null, 2)}</pre>
              </div>
            )}
          </div>

          <div className="card">
            <h3>Mock Orders Database</h3>
            <div className="table-wrap">
              <table>
                <thead><tr><th>Order ID</th><th>Customer</th><th>Amount</th><th>Status</th><th>Delay</th></tr></thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.order_id}>
                      <td className="mono">{o.order_id}</td>
                      <td>{o.customer_name}</td>
                      <td>₹{o.amount_inr}</td>
                      <td>{o.status}</td>
                      <td>{o.delivery_delay_mins}m</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'playground' && (
        <div className="card">
          <h3>Live Chaos &amp; PII Redaction Tester</h3>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
            <button type="button" className="btn btn-secondary" onClick={() => { setPgChaos(''); setPgPrompt('Hi, my phone is 9876543210 and PAN is ABCDE1234F. Where is my order?'); }}>
              1. PII Redaction Preset
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => { setPgChaos('groq'); setPgPrompt('Test chaos fallback to Gemini'); }}>
              2. Chaos Fallback (Fail Groq)
            </button>
          </div>
          <form onSubmit={handlePlayground}>
            <input className="input mono" placeholder="Virtual API Key" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} />
            <select className="select" value={pgChaos} onChange={(e) => setPgChaos(e.target.value)}>
              <option value="">No Chaos (Normal Routing)</option>
              <option value="gemini">X-Tomato-Chaos: fail-provider=gemini (Force Fallback to Groq)</option>
              <option value="groq">X-Tomato-Chaos: fail-provider=groq (Force Fallback to Gemini)</option>
            </select>
            <textarea className="textarea" rows={3} value={pgPrompt} onChange={(e) => setPgPrompt(e.target.value)} />
            <button className="btn" disabled={pgBusy} type="submit">{pgBusy ? 'Sending...' : 'Send /v1/chat/completions'}</button>
          </form>
          {pgOutput && (
            <div style={{ marginTop: 12 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <span className={`badge ${pgOutput.status === 200 ? 'badge-ok' : ''}`}>HTTP {pgOutput.status}</span>
                <span className="badge">Provider: {pgOutput.provider || '-'}</span>
                <span className="badge">Cache: {pgOutput.cache || '-'}</span>
                <span className="badge">Fallback: {pgOutput.fallback || 'false'}</span>
              </div>
              <pre>{JSON.stringify(pgOutput, null, 2)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
