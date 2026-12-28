/** One search result, without its content. `rank` is 1-based within its search. */
export type SearchHit = {
  filePath: string;
  startLine: number;
  endLine: number;
  symbol: string | null;
  symbolKind: string | null;
  rank: number;
  score: number;
};

export type ToolSummary =
  | { kind: 'search'; query: string; resultCount: number; topFiles: string[]; hits: SearchHit[] }
  | { kind: 'read_file'; filePath: string; lineRange: [number, number]; truncated: boolean }
  | { kind: 'list_directory'; directory: string; entryCount: number }
  | { kind: 'github_issues'; query: string; issueCount: number }
  | { kind: 'web_search'; query: string }
  | { kind: 'generic'; text: string };

export type AgentUsage = {
  totalInputTokens: number;
  totalOutputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  iterations: number;
};

export type StreamEvent =
  | { type: 'turn_start'; iteration: number }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; toolUseId: string; toolName: string; input: unknown }
  | { type: 'tool_call_end'; toolUseId: string; toolName: string; summary: ToolSummary; isError: boolean; latencyMs: number }
  | { type: 'done'; usage: AgentUsage; latencyMs?: number; model?: string; conversationId: string }
  | { type: 'error'; message: string };
