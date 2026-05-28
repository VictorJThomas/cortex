export { createClient, DEFAULT_MODEL, MAX_TOKENS_PER_TURN } from './client';
export { SYSTEM_PROMPT } from './system-prompt';
export { runAgent } from './loop';
export type { AgentOptions, AgentResult, TraceEvent } from './loop';
export { searchCodebase } from './tools/search-codebase';
export { readFile } from './tools/read-file';
export { listDirectory } from './tools/list-directory';
export { searchGithubIssues } from './tools/search-github-issues';
export { webSearchDef } from './tools/web-search';
export type { Tool, ToolContext } from './tools/types';
export { saveTurn, loadConversation } from './persist';

import type { TraceEvent } from './loop';
export function extractRetrievedChunkIds(trace: TraceEvent[]): string[] {
  const ids = new Set<string>();
  for (const ev of trace) {
    if (ev.type === 'tool_result' && ev.toolName === 'search_codebase' && !ev.isError) {
      const output = ev.output as { results?: { id?: string }[] };
      for (const r of output.results ?? []) {
        if (r.id) ids.add(r.id);
      }
    }
  }
  return Array.from(ids);
}
