import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config();

export const config = {
  port: Number(process.env.PORT || 4000),
  databaseUrl: process.env.DATABASE_URL || '',
  redisUrl: process.env.REDIS_URL || '',
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS || 'true').toLowerCase() === 'true',
  adminSecret: process.env.ADMIN_API_SECRET || 'tomato-admin-dev-secret',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  xaiApiKey: process.env.XAI_API_KEY || '',
  mockProviders: (process.env.MOCK_PROVIDERS || 'false').toLowerCase() === 'true',
  requestTimeoutMs: Number(process.env.PROVIDER_TIMEOUT_MS || 25000),
};

// INR per 1M tokens (approximate realistic rates: 1 USD ≈ 85 INR)
export const PROVIDERS = {
  gemini: {
    name: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    embeddingUrl: 'https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent',
    apiKey: () => config.geminiApiKey,
    models: {
      cheapest: 'gemini-2.5-flash',
      fastest: 'gemini-2.5-flash',
      best_quality: 'gemini-2.5-pro',
    },
    pricingInrPer1M: {
      'gemini-2.5-flash': { input: 12.75, output: 51.0 },
      'gemini-2.5-pro': { input: 106.25, output: 850.0 },
    },
  },
  grok: {
    name: 'grok',
    baseUrl: 'https://api.x.ai/v1/chat/completions',
    apiKey: () => config.xaiApiKey,
    models: {
      cheapest: 'grok-3-mini',
      fastest: 'grok-3-mini',
      best_quality: 'grok-3',
    },
    pricingInrPer1M: {
      'grok-3-mini': { input: 25.5, output: 42.5 },
      'grok-3': { input: 255.0, output: 1275.0 },
    },
  },
};

export const ROUTING_POLICIES = {
  cheapest: ['gemini', 'grok'],
  fastest: ['gemini', 'grok'],
  best_quality: ['grok', 'gemini'],
};

export const KNOWN_MODELS = new Map([
  ['gemini-2.5-flash', 'gemini'],
  ['gemini-2.5-pro', 'gemini'],
  ['grok-3-mini', 'grok'],
  ['grok-3', 'grok'],
]);

export function calculateCostInr(providerName, model, promptTokens = 0, completionTokens = 0) {
  const provider = PROVIDERS[providerName];
  const rates = provider?.pricingInrPer1M?.[model] || { input: 20, output: 60 };
  const cost = (promptTokens / 1_000_000) * rates.input + (completionTokens / 1_000_000) * rates.output;
  return Number(cost.toFixed(6));
}
