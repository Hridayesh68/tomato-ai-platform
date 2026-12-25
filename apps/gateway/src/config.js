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
  groqApiKey: process.env.GROQ_API_KEY || '',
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
  groq: {
    name: 'groq',
    baseUrl: 'https://api.groq.com/openai/v1/chat/completions',
    apiKey: () => config.groqApiKey,
    models: {
      cheapest: 'llama-3.1-8b-instant',
      fastest: 'llama-3.1-8b-instant',
      best_quality: 'llama-3.3-70b-versatile',
    },
    pricingInrPer1M: {
      'llama-3.1-8b-instant': { input: 4.25, output: 6.8 },
      'llama-3.3-70b-versatile': { input: 50.15, output: 67.15 },
    },
  },
};

export const ROUTING_POLICIES = {
  cheapest: ['groq', 'gemini'],
  fastest: ['groq', 'gemini'],
  best_quality: ['gemini', 'groq'],
};

export const KNOWN_MODELS = new Map([
  ['gemini-2.5-flash', 'gemini'],
  ['gemini-2.5-pro', 'gemini'],
  ['llama-3.1-8b-instant', 'groq'],
  ['llama-3.3-70b-versatile', 'groq'],
]);

export function calculateCostInr(providerName, model, promptTokens = 0, completionTokens = 0) {
  const provider = PROVIDERS[providerName];
  const rates = provider?.pricingInrPer1M?.[model] || { input: 20, output: 60 };
  const cost = (promptTokens / 1_000_000) * rates.input + (completionTokens / 1_000_000) * rates.output;
  return Number(cost.toFixed(6));
}
