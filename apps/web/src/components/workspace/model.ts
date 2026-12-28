// What the workspace components derive from messages and evidence. Pure, so it is tested here.
import { evidenceFromToolCalls, evidenceId, type Citation, type Evidence } from '../../lib/evidence';
import { computeCost, formatCost, pricingModelFor } from '../../lib/pricing';
import type { ChatMessage, ToolCall } from '../../lib/use-cortex-chat';

/** The GitHub repository the links point to. */
export type RepoRef = { fullName: string; defaultBranch: string };

/** One page of a file, as `GET /repositories/:id/file` returns it. */
export type SourceFile = {
  path: string;
  lines: { n: number; text: string }[];
  totalLines: number;
  start: number;
  end: number;
  gaps: { start: number; end: number }[];
  truncated: boolean;
  exact: boolean;
  commitSha: string | null;
  /** Set when the lines are excerpts saved with a recorded answer, not the index. */
  recording?: { note: string };
};

/** Resolves to null when the file is not in the index; rejects when loading failed. */
export type SourceLoader = (path: string, start: number) => Promise<SourceFile | null>;

export const PAGE_LINES = 2000;

export type AnswerStatus =
  | 'streaming' | 'stopped' | 'failed' | 'dropped' | 'unfinished'
  | 'ok' | 'search-failed' | 'no-results' | 'no-search';

export function answerStatus(message: ChatMessage, evidence: Evidence[]): AnswerStatus {
  if (message.interrupted) return message.interrupted;
  if (message.streaming) return 'streaming';
  if (evidence.length) return 'ok';
  const calls = (message.toolCalls ?? []).filter((c) => c.toolName === 'search_codebase' || c.toolName === 'read_file');
  if (calls.some(callFailed)) return 'search-failed';
  return calls.some((c) => c.status === 'done') ? 'no-results' : 'no-search';
}

/** The read tool reports a missing file as a result with lines 0-0, not as an error. */
export function callFailed(call: ToolCall): boolean {
  return call.status === 'error' || (call.summary?.kind === 'read_file' && call.summary.lineRange[0] < 1);
}

// Tool inputs are model-generated JSON; these are the fields the labels read.
type ToolInput = { query?: string; filePath?: string; file_path?: string; directory?: string };

export function stepLabel(call: ToolCall): string {
  const input = call.input as ToolInput | null | undefined;
  const s = call.summary;
  if (call.status === 'running' || !s) {
    switch (call.toolName) {
      case 'search_codebase': return `Searching for “${input?.query ?? ''}”`;
      case 'read_file': return `Reading ${input?.filePath ?? input?.file_path ?? 'a file'}`;
      case 'list_directory': return `Listing ${input?.directory || 'the root'}`;
      case 'search_github_issues': return `Searching issues for “${input?.query ?? ''}”`;
      case 'web_search': return `Searching the web for “${input?.query ?? ''}”`;
      default: return `Running ${call.toolName}`;
    }
  }
  switch (s.kind) {
    case 'search': return `Searched for “${s.query}” · ${s.resultCount} ${s.resultCount === 1 ? 'result' : 'results'}`;
    case 'read_file':
      return callFailed(call) ? `Could not read ${s.filePath}` : `Read ${s.filePath}, lines ${s.lineRange[0]}–${s.lineRange[1]}`;
    case 'list_directory': return `Listed ${s.directory} · ${s.entryCount} entries`;
    case 'github_issues': return `Searched issues · ${s.issueCount} found`;
    case 'web_search': return `Searched the web for “${s.query}”`;
    default: return s.text;
  }
}

const MODEL_LABEL: Record<string, string> = {
  'claude-sonnet-4-6': 'Claude',
  'deepseek-v4-flash': 'DeepSeek',
};

/** Model, cost, time, turns and cache share of a finished answer; empty when there is nothing to claim. */
export function costParts(message: ChatMessage): string[] {
  const { usage } = message;
  // A stopped or failed turn is stored with zero tokens, which is not a free answer.
  // An unfinished one was run and billed.
  if (!usage || message.streaming || (message.interrupted && message.interrupted !== 'unfinished')) return [];
  const pricingModel = pricingModelFor(message.model);
  const cost = computeCost(usage.inputTokens, usage.cacheReadTokens, usage.outputTokens, pricingModel, usage.cacheWriteTokens);
  const totalIn = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const cachePct = totalIn > 0 ? Math.round((usage.cacheReadTokens / totalIn) * 100) : 0;
  return [
    message.model && (MODEL_LABEL[pricingModel] ?? pricingModel),
    formatCost(cost),
    usage.latencyMs > 0 && `${(usage.latencyMs / 1000).toFixed(1)} s`,
    usage.iterations > 0 && `${usage.iterations} ${usage.iterations === 1 ? 'turn' : 'turns'}`,
    cachePct > 0 && `${cachePct}% cached`,
  ].filter((part): part is string => !!part);
}

/**
 * How a saved turn ended. A cancelled or failed one is stored without a trace.
 * Every version of both loops records `final_answer` when an answer completes, so
 * a trace without it ran out of turns, time or budget, or was cancelled in a tool.
 */
export function savedInterruption(status: string, trace: unknown): ChatMessage['interrupted'] {
  if (status === 'error') return 'failed';
  if (status !== 'complete' || !Array.isArray(trace)) return undefined;
  if (trace.length === 0) return 'stopped';
  return trace.some((event) => event?.type === 'final_answer') ? undefined : 'unfinished';
}

/** Why the saved turn was cut off, when a limit did it. */
export function savedReason(trace: unknown): string | undefined {
  return Array.isArray(trace) ? trace.findLast((event) => event?.type === 'error')?.message : undefined;
}

/** False when evidence was lost, so "these lines were not retrieved" cannot be claimed. */
export function evidenceKnown(message: ChatMessage): boolean {
  return message.interrupted === undefined || message.interrupted === 'unfinished';
}

/** Why a selected citation has no retrieved item. */
export function missingEvidence(message: ChatMessage): 'not-returned' | 'not-saved' | 'unknown' {
  if (evidenceKnown(message)) return 'not-returned';
  // A lost connection says nothing about what the server kept.
  return message.interrupted === 'dropped' ? 'unknown' : 'not-saved';
}

/** Still changing: being written, or about to be replaced by its saved form. */
export const isPending = (message: ChatMessage) => !!(message.streaming || message.awaitingHistory);

/** For the live region. `streamingId` is the answer that was pending until now. */
export function announcement(streamingId: string | null, messages: ChatMessage[]): string {
  if (messages.some(isPending)) return 'Answering';
  const ended = messages.find((m) => m.id === streamingId);
  if (!ended) return '';
  if (!ended.interrupted) return 'Answer ready';
  return ended.interrupted === 'stopped' ? 'Answer stopped' : 'Answer incomplete';
}

// Keyed by the steps array, which a message keeps until a step changes.
const byCalls = new WeakMap<ToolCall[], Evidence[]>();
const NO_EVIDENCE: Evidence[] = [];

export function evidenceByMessage(messages: ChatMessage[]): Record<string, Evidence[]> {
  const out: Record<string, Evidence[]> = {};
  for (const { id, role, toolCalls } of messages) {
    if (role !== 'assistant') continue;
    let evidence = toolCalls ? byCalls.get(toolCalls) : NO_EVIDENCE;
    if (!evidence) {
      evidence = evidenceFromToolCalls(toolCalls!);
      byCalls.set(toolCalls!, evidence);
    }
    out[id] = evidence;
  }
  return out;
}

export function latestAnswerId(messages: ChatMessage[]): string | null {
  return messages.findLast((m) => m.role === 'assistant')?.id ?? null;
}

export function parseEvidenceId(id: string): { path: string; startLine: number; endLine: number } | null {
  const m = /^(.+):(\d+)-(\d+)$/.exec(id);
  return m ? { path: m[1], startLine: Number(m[2]), endLine: Number(m[3]) } : null;
}

/** Ids of the evidence each citation points at; an unmatched one points at itself. */
const citationTargets = (c: Citation) => (c.matched ? c.evidenceIds : [evidenceId(c.path, c.startLine, c.endLine)]);

export function citedIds(citations: Citation[]): Set<string> {
  return new Set(citations.flatMap(citationTargets));
}

/** The evidence plus what the answer cites without having retrieved it, so selecting that stays in step too. */
export function mapItems(evidence: Evidence[], citations: Citation[]): Evidence[] {
  const extra = new Map<string, Evidence>();
  for (const c of citations) {
    if (c.matched) continue;
    const id = evidenceId(c.path, c.startLine, c.endLine);
    extra.set(id, { id, path: c.path, startLine: c.startLine, endLine: c.endLine, symbol: null, symbolKind: null, read: false, hits: [] });
  }
  return [...evidence, ...extra.values()];
}

export function stepItemIds(call: ToolCall): string[] {
  const s = call.summary;
  if (call.status !== 'done' || !s) return [];
  if (s.kind === 'search') return (s.hits ?? []).map((h) => evidenceId(h.filePath, h.startLine, h.endLine));
  if (s.kind === 'read_file' && s.filePath && s.lineRange[0] >= 1) return [evidenceId(s.filePath, ...s.lineRange)];
  return [];
}

/** The first line to request so that the page shows the range. */
export function sourceStart(startLine: number, endLine: number): number {
  const page = Math.floor((startLine - 1) / PAGE_LINES) * PAGE_LINES + 1;
  return endLine < page + PAGE_LINES ? page : Math.max(1, startLine - 100);
}

export type SourceRow = SourceFile['lines'][number] | SourceFile['gaps'][number];

export function sourceRows(lines: SourceFile['lines'], gaps: SourceFile['gaps']): SourceRow[] {
  const at = (row: SourceRow) => ('n' in row ? row.n : row.start);
  return [...lines, ...gaps].sort((a, b) => at(a) - at(b));
}

export function githubUrl(fullName: string, ref: string, path: string, start: number, end: number): string {
  const enc = (value: string) => value.split('/').map(encodeURIComponent).join('/');
  const anchor = end > start ? `#L${start}-L${end}` : `#L${start}`;
  return `https://github.com/${fullName}/blob/${enc(ref)}/${enc(path)}${anchor}`;
}

/** Says only what the trace holds: the query, the rank and the score of each search. */
export function whyRetrieved(evidence: Evidence): string[] {
  const lines = evidence.hits.map((h) => `Rank ${h.rank} for “${h.query}”, rerank score ${h.score.toFixed(2)}`);
  if (evidence.read) lines.push('Read by the agent.');
  return lines;
}
