export { createClient, createOpenAIClient, DEFAULT_MODEL, DEEPSEEK_MODEL, MAX_TOKENS_PER_TURN } from './client';
export { SYSTEM_PROMPT } from './system-prompt';
export { runAgent, streamAgent, COST_CEILING_ERROR } from './loop';
export { streamAgentOpenAI } from './loop-openai';
export type { AgentOptions, AgentResult, TraceEvent } from './loop';
export { searchCodebase } from './tools/search-codebase';
export { readFile } from './tools/read-file';
export { readIndexedFile, listIndexedFiles } from './tools/file-lines';
export { listDirectory } from './tools/list-directory';
export { searchGithubIssues } from './tools/search-github-issues';
export { webSearchDef } from './tools/web-search';
export type { Tool, ToolContext } from './tools/types';
export { saveTurn, saveStreamedTurn, startTurn, finalizeTurn, loadConversation } from './persist';
export type { StreamEvent, ToolSummary, SearchHit, AgentUsage } from './stream-events';
export { summarizeToolResult } from './tool-summary';
export { emptyUsage } from './usage';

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
