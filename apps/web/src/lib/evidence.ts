import { summarizeToolResult } from '../../../../packages/agent/src/tool-summary';
import { normalizePath, parseCitations } from './citations';
import type { ToolCall, ToolSummary } from './use-cortex-chat';

/**
 * One piece of code an answer drew on. Found by search when `hits` is not empty,
 * read by the agent when `read` is true. "Cited" comes from `matchCitations`.
 */
export type Evidence = {
  /** `path:start-end`, so live and reloaded answers agree. */
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  symbol: string | null;
  symbolKind: string | null;
  read: boolean;
  /** One per search that returned it. Ranks only compare within one query. */
  hits: { query: string; rank: number; score: number }[];
};

export type Citation = {
  text: string;
  path: string;
  startLine: number;
  endLine: number;
  matched: boolean;
  evidenceIds: string[];
};

/** Also maps a step's `summary.hits` and `lineRange` to evidence items. */
export function evidenceId(path: string, startLine: number, endLine: number): string {
  return `${normalizePath(path)}:${startLine}-${endLine}`;
}

/** Ordered by best rank, then path and line; items that were only read come last. */
export function evidenceFromToolCalls(calls: ToolCall[]): Evidence[] {
  const items = new Map<string, Evidence>();

  function item(filePath: string, startLine: number, endLine: number): Evidence {
    const id = evidenceId(filePath, startLine, endLine);
    let found = items.get(id);
    if (!found) {
      found = { id, path: normalizePath(filePath), startLine, endLine, symbol: null, symbolKind: null, read: false, hits: [] };
      items.set(id, found);
    }
    return found;
  }

  for (const { status, summary } of calls) {
    if (status !== 'done' || !summary) continue;
    if (summary.kind === 'search') {
      for (const hit of summary.hits ?? []) {
        const e = item(hit.filePath, hit.startLine, hit.endLine);
        e.symbol ??= hit.symbol;
        e.symbolKind ??= hit.symbolKind;
        e.hits.push({ query: summary.query, rank: hit.rank, score: hit.score });
      }
    } else if (summary.kind === 'read_file') {
      const [start, end] = summary.lineRange;
      // A read that failed inside the tool reports lines 0-0.
      if (summary.filePath && start >= 1 && end >= start) item(summary.filePath, start, end).read = true;
    }
  }

  const best = (e: Evidence) => Math.min(Number.MAX_SAFE_INTEGER, ...e.hits.map((h) => h.rank));
  return [...items.values()].sort(
    (a, b) => best(a) - best(b) || a.path.localeCompare(b.path) || a.startLine - b.startLine || a.endLine - b.endLine,
  );
}

/**
 * Rebuilds the steps of a saved answer with the summaries the live stream sent.
 * Results pair with calls by id. Older traces have none: there a result belongs
 * to the oldest open call of the same tool.
 */
export function toolCallsFromTrace(trace: unknown): ToolCall[] | undefined {
  if (!Array.isArray(trace)) return undefined;
  const calls: ToolCall[] = [];
  for (const ev of trace) {
    if (typeof ev?.toolName !== 'string') continue;
    if (ev.type === 'tool_call') {
      calls.push({ toolUseId: ev.toolUseId || `${ev.toolName}-${calls.length}`, toolName: ev.toolName, input: ev.input, status: 'running' });
    } else if (ev.type === 'tool_result') {
      const call = calls.find(
        (c) => c.status === 'running' && (ev.toolUseId ? c.toolUseId === ev.toolUseId : c.toolName === ev.toolName),
      );
      if (!call) continue;
      call.status = ev.isError ? 'error' : 'done';
      call.latencyMs = ev.latencyMs;
      call.summary = ev.isError ? errorSummary(String(ev.output)) : summarizeToolResult(call.toolName, call.input, ev.output);
    }
  }
  return calls.length ? calls : undefined;
}

// Mirrors the error summaries of both agent loops.
function errorSummary(message: string): ToolSummary {
  return { kind: 'generic', text: message.startsWith('Unknown tool:') ? message : `Error: ${message}` };
}

/** Every citation in the answer, with the evidence on the same path whose lines overlap it. */
export function matchCitations(answer: string, evidence: Evidence[]): Citation[] {
  return parseCitations(answer).map(({ text, path, startLine, endLine = startLine }) => {
    const evidenceIds = evidence
      .filter((e) => e.path === path && e.startLine <= endLine && e.endLine >= startLine)
      .map((e) => e.id);
    return { text, path, startLine, endLine, matched: evidenceIds.length > 0, evidenceIds };
  });
}
