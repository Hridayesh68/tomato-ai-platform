import { pool, memoryStore } from './db.js';
import { getLivePrompt } from './promptsAndEvals.js';

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Look up a Tomato food delivery order by order_id (e.g., TOM-1001).',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'issue_refund',
      description: 'Issue a refund in INR for a Tomato order.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          amount_inr: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['order_id', 'amount_inr', 'reason'],
      },
    },
  },
];

export async function listOrders() {
  if (pool) {
    const res = await pool.query(`select * from mock_orders order by order_id asc`);
    return res.rows;
  }
  return Array.from(memoryStore.mockOrders.values());
}

async function lookupOrder(orderId) {
  const id = String(orderId || '').toUpperCase();
  if (pool) {
    const res = await pool.query(`select * from mock_orders where order_id = $1`, [id]);
    return res.rows[0] || { error: `Order ${id} not found` };
  }
  return memoryStore.mockOrders.get(id) || { error: `Order ${id} not found` };
}

async function issueRefund({ order_id, amount_inr, reason }) {
  const id = String(order_id || '').toUpperCase();
  const amt = Number(amount_inr || 0);
  if (pool) {
    const res = await pool.query(
      `update mock_orders set status = 'refunded', refund_amount_inr = $1, refund_reason = $2 where order_id = $3 returning *`,
      [amt, reason, id]
    );
    return res.rows[0] || { error: `Order ${id} not found` };
  }
  const order = memoryStore.mockOrders.get(id);
  if (!order) return { error: `Order ${id} not found` };
  order.status = 'refunded';
  order.refund_amount_inr = amt;
  order.refund_reason = reason;
  return order;
}

// Reference agent: talks ONLY through the gateway's /v1/chat/completions endpoint
export async function runRefundAgent({ message, gatewayBaseUrl, apiKey, city = 'Bengaluru' }) {
  const livePrompt = getLivePrompt('refund-resolution', { city });
  const messages = [
    { role: 'system', content: livePrompt?.rendered || 'You are Tomato Refund Support.' },
    { role: 'user', content: message },
  ];

  const steps = [];

  for (let turn = 0; turn < 4; turn++) {
    const res = await fetch(`${gatewayBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'auto',
        messages,
        tools: AGENT_TOOLS,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || `Gateway returned ${res.status}`);
    }

    const msg = data.choices?.[0]?.message;
    if (!msg) break;
    messages.push(msg);

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        const fnName = tc.function?.name;
        let args = {};
        try {
          args = JSON.parse(tc.function?.arguments || '{}');
        } catch {}

        let toolResult;
        if (fnName === 'lookup_order') toolResult = await lookupOrder(args.order_id);
        else if (fnName === 'issue_refund') toolResult = await issueRefund(args);
        else toolResult = { error: `Unknown tool ${fnName}` };

        steps.push({ tool: fnName, args, result: toolResult });
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
      continue;
    }

    return {
      reply: msg.content,
      prompt_version: livePrompt?.version || 1,
      tool_steps: steps,
      model: data.model,
    };
  }

  return {
    reply: messages[messages.length - 1]?.content || 'Refund workflow completed.',
    prompt_version: livePrompt?.version || 1,
    tool_steps: steps,
  };
}
