import { getObservabilitySummary, getTraces } from './traces.js';
import { circuitBreakers } from './circuitBreaker.js';

// Bonus (+30): MCP Server over HTTP JSON-RPC (POST /mcp)
// Answers operational queries like "which team spent the most yesterday?"

const MCP_TOOLS = [
  {
    name: 'top_spending_teams',
    description: 'Returns teams ranked by total INR spend and token usage across the Tomato AI Gateway.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', default: 5 } } },
  },
  {
    name: 'gateway_health',
    description: 'Returns gateway latency (p50/p95), error rate, cache hit rate, and circuit breaker states.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'recent_errors',
    description: 'Returns recent failed requests (4xx/5xx) with error messages and providers.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', default: 10 } } },
  },
];

export async function handleMcpRequest(body) {
  const { id = 1, method, params = {} } = body || {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'tomato-ai-platform-mcp', version: '1.0.0' },
        capabilities: { tools: {} },
      },
    };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  }

  if (method === 'tools/call') {
    const { name, arguments: args = {} } = params;
    if (name === 'top_spending_teams') {
      const summary = await getObservabilitySummary();
      const top = summary.spend_by_team.slice(0, args.limit || 5);
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(top, null, 2) }] },
      };
    }
    if (name === 'gateway_health') {
      const summary = await getObservabilitySummary();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...summary, circuit_breakers: circuitBreakers.snapshot() }, null, 2),
            },
          ],
        },
      };
    }
    if (name === 'recent_errors') {
      const traces = await getTraces(200);
      const errs = traces.filter((t) => Number(t.status_code) >= 400).slice(0, args.limit || 10);
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(errs, null, 2) }] },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } };
}
