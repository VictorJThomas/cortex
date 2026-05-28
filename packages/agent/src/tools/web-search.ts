// Anthropic-managed server tool. No handler — Anthropic executes server-side.
export const webSearchDef = {
  type: 'web_search_20250305' as const,
  name: 'web_search',
  max_uses: 3,
};
