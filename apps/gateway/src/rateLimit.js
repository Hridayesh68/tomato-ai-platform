import Redis from 'ioredis';
import { config } from './config.js';

export const redis = config.redisUrl ? new Redis(config.redisUrl, { maxRetriesPerRequest: 2 }) : null;

const memoryBuckets = new Map(); // keyId -> [timestamps]

export async function checkRateLimit(keyId, rpmLimit) {
  const limit = Number(rpmLimit || 60);
  const now = Date.now();
  const windowMs = 60_000;

  if (redis) {
    const rKey = `rpm:${keyId}:${Math.floor(now / windowMs)}`;
    const count = await redis.incr(rKey);
    if (count === 1) await redis.pexpire(rKey, windowMs + 1000);
    return {
      allowed: count <= limit,
      current: count,
      limit,
      retryAfterSec: Math.ceil((windowMs - (now % windowMs)) / 1000),
    };
  }

  const timestamps = (memoryBuckets.get(keyId) || []).filter((t) => now - t < windowMs);
  timestamps.push(now);
  memoryBuckets.set(keyId, timestamps);
  return {
    allowed: timestamps.length <= limit,
    current: timestamps.length,
    limit,
    retryAfterSec: 60,
  };
}

export function checkBudget(team) {
  const spent = Number(team.spent_inr || 0);
  const budget = Number(team.budget_inr || 0);
  if (budget > 0 && spent >= budget) {
    return {
      allowed: false,
      reason: `Team INR budget exceeded (₹${spent.toFixed(4)} / ₹${budget.toFixed(2)})`,
    };
  }
  const usedTokens = Number(team.tokens_used || 0);
  const tokenBudget = Number(team.token_budget || 0);
  if (tokenBudget > 0 && usedTokens >= tokenBudget) {
    return {
      allowed: false,
      reason: `Team token budget exceeded (${usedTokens} / ${tokenBudget})`,
    };
  }
  return { allowed: true };
}
