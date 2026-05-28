import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_MODEL = 'claude-sonnet-4-6';
export const MAX_TOKENS_PER_TURN = 4096;

export function createClient() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });
}
