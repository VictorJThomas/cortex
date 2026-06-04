import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

export const DEFAULT_MODEL = 'claude-sonnet-4-6';
export const MAX_TOKENS_PER_TURN = 4096;

// opencode zen exposes an OpenAI-compatible /chat/completions endpoint that
// proxies DeepSeek. Configurable via env so the host/model can change without
// a code change.
export const OPENCODE_BASE_URL = process.env.OPENCODE_BASE_URL ?? 'https://opencode.ai/zen/v1';
export const DEEPSEEK_MODEL = process.env.OPENCODE_MODEL ?? 'deepseek-v4-flash';

export function createClient() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
}

export function createOpenAIClient() {
  return new OpenAI({ apiKey: process.env.OPENCODE_API_KEY!, baseURL: OPENCODE_BASE_URL });
}
