import test from 'node:test';
import assert from 'node:assert/strict';
import { matchCitations, type Evidence } from '../../lib/evidence';
import type { ChatMessage, ToolCall } from '../../lib/use-cortex-chat';
import {
  answerStatus, citedIds, githubUrl, latestAnswerId, mapItems, parseEvidenceId, savedInterruption, savedReason,
  sourceRows, sourceStart, stepItemIds, whyRetrieved, announcement, evidenceByMessage, evidenceKnown, missingEvidence,
  costParts, stepLabel,
} from './model';

const item = (path: string, startLine: number, endLine: number, hits: Evidence['hits'] = [], read = false): Evidence => ({
  id: `${path}:${startLine}-${endLine}`, path, startLine, endLine, symbol: null, symbolKind: null, read, hits,
});
const answer = (patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: 'a1', role: 'assistant', content: 'x', ...patch });
const searched: ToolCall = { toolUseId: 't1', toolName: 'search_codebase', input: {}, status: 'done', summary: { kind: 'search', query: 'q', resultCount: 0, topFiles: [], hits: [] } };

test('interrupted, no evidence and no results are told apart', () => {
  assert.equal(answerStatus(answer({ interrupted: 'stopped' }), []), 'stopped');
  assert.equal(answerStatus(answer({ interrupted: 'failed' }), [item('a.ts', 1, 2)]), 'failed');
  // A lost connection says nothing about whether the answer searched.
  assert.equal(answerStatus(answer({ interrupted: 'dropped' }), []), 'dropped');
  assert.equal(answerStatus(answer({ streaming: true }), []), 'streaming');
  assert.equal(answerStatus(answer(), []), 'no-search');
  assert.equal(answerStatus(answer({ toolCalls: [searched] }), []), 'no-results');
  assert.equal(answerStatus(answer(), [item('a.ts', 1, 2)]), 'ok');
});

test('a saved turn says whether it was stopped or failed', () => {
  assert.equal(savedInterruption('complete', []), 'stopped');
  assert.equal(savedInterruption('error', []), 'failed');
  assert.equal(savedInterruption('complete', [{ type: 'final_answer' }]), undefined);
  // Cancelled during a tool, out of time or out of budget: a trace, but no final answer.
  assert.equal(savedInterruption('complete', [{ type: 'turn_start' }, { type: 'tool_call' }]), 'unfinished');
  assert.equal(savedInterruption('streaming', null), undefined);
  assert.equal(savedInterruption('complete', null), undefined);
});

test('a citation no search returned is listed as cited only', () => {
  const evidence = [item('src/a.ts', 1, 20, [{ query: 'q', rank: 1, score: 0.9 }])];
  const citations = matchCitations('see src/a.ts:5-9 and src/b.ts:3 twice src/b.ts:3', evidence);
  const items = mapItems(evidence, citations);
  assert.deepEqual(items.map((e) => e.id), ['src/a.ts:1-20', 'src/b.ts:3-3']);
  assert.deepEqual([...citedIds(citations)], ['src/a.ts:1-20', 'src/b.ts:3-3']);
});

test('ids round-trip, including paths with colons and brackets', () => {
  assert.deepEqual(parseEvidenceId('app/[id]/a:b.ts:10-12'), { path: 'app/[id]/a:b.ts', startLine: 10, endLine: 12 });
  assert.equal(parseEvidenceId('nonsense'), null);
});

test('a step lists the evidence it produced', () => {
  assert.deepEqual(stepItemIds({ ...searched, summary: { kind: 'search', query: 'q', resultCount: 1, topFiles: [], hits: [{ filePath: 'a\\b.ts', startLine: 1, endLine: 2, symbol: null, symbolKind: null, rank: 1, score: 1 }] } }), ['a/b.ts:1-2']);
  assert.deepEqual(stepItemIds({ ...searched, toolName: 'read_file', summary: { kind: 'read_file', filePath: 'a.ts', lineRange: [3, 9], truncated: false } }), ['a.ts:3-9']);
  assert.deepEqual(stepItemIds({ ...searched, status: 'running', summary: undefined }), []);
});

test('the source page that holds a range', () => {
  assert.equal(sourceStart(1, 40), 1);
  assert.equal(sourceStart(2201, 2240), 2001);
  // A range across two pages starts a little above itself instead.
  assert.equal(sourceStart(1990, 2010), 1890);
});

test('source rows keep gaps in place', () => {
  const rows = sourceRows([{ n: 1, text: 'a' }, { n: 4, text: 'd' }], [{ start: 2, end: 3 }]);
  assert.deepEqual(rows, [{ n: 1, text: 'a' }, { start: 2, end: 3 }, { n: 4, text: 'd' }]);
});

test('GitHub links encode each segment and keep the slashes', () => {
  assert.equal(
    githubUrl('o/r', 'abc123', 'app/[id]/my file#.ts', 2, 5),
    'https://github.com/o/r/blob/abc123/app/%5Bid%5D/my%20file%23.ts#L2-L5',
  );
  assert.match(githubUrl('o/r', 'feat/x', 'a.ts', 3, 3), /blob\/feat\/x\/a\.ts#L3$/);
});

test('the reason is the query, the rank and the rerank score, never a percentage', () => {
  const [line] = whyRetrieved(item('a.ts', 1, 2, [{ query: 'routing', rank: 2, score: 0.8137 }]));
  assert.equal(line, 'Rank 2 for “routing”, rerank score 0.81');
  assert.deepEqual(whyRetrieved(item('a.ts', 1, 2, [], true)), ['Read by the agent.']);
});

test('the latest answer is the one shown when nothing is selected', () => {
  assert.equal(latestAnswerId([answer(), answer({ id: 'a2' }), { id: 'u', role: 'user', content: '' }]), 'a2');
  assert.equal(latestAnswerId([]), null);
});

test('a failed search is not an empty result', () => {
  const failed: ToolCall = { ...searched, status: 'error', summary: { kind: 'generic', text: 'Error: boom' } };
  const unread: ToolCall = { ...searched, toolName: 'read_file', summary: { kind: 'read_file', filePath: 'a.ts', lineRange: [0, 0], truncated: false } };
  assert.equal(answerStatus(answer({ toolCalls: [failed] }), []), 'search-failed');
  assert.equal(answerStatus(answer({ toolCalls: [unread] }), []), 'search-failed');
  assert.equal(answerStatus(answer({ toolCalls: [searched, failed] }), []), 'search-failed');
  // A search still running when the answer ended says nothing about results.
  assert.equal(answerStatus(answer({ toolCalls: [{ ...searched, status: 'running', summary: undefined }] }), []), 'no-search');
  assert.equal(answerStatus(answer({ interrupted: 'unfinished' }), []), 'unfinished');
});

test('when evidence was not saved, a citation is not known to be unmatched', () => {
  assert.equal(evidenceKnown(answer()), true);
  assert.equal(evidenceKnown(answer({ interrupted: 'unfinished' })), true);
  for (const interrupted of ['stopped', 'failed', 'dropped'] as const) {
    assert.equal(evidenceKnown(answer({ interrupted })), false);
  }
});

test('the end of an answer is announced once', () => {
  const live = answer({ streaming: true });
  assert.equal(announcement(null, [live]), 'Answering');
  assert.equal(announcement('a1', [answer()]), 'Answer ready');
  assert.equal(announcement('a1', [answer({ interrupted: 'stopped' })]), 'Answer stopped');
  assert.equal(announcement('a1', [answer({ interrupted: 'dropped' })]), 'Answer incomplete');
  // Another conversation replaced the messages.
  assert.equal(announcement('a1', [answer({ id: 'b' })]), '');
  assert.equal(announcement(null, [answer()]), '');
});

test('an answer whose saved form is still loading is not announced yet', () => {
  const waiting = answer({ interrupted: 'dropped', awaitingHistory: true });
  assert.equal(announcement('a1', [waiting]), 'Answering');
  assert.equal(announcement('a1', [answer()]), 'Answer ready');
});

test('lost evidence is only called unsaved when that is known', () => {
  assert.equal(missingEvidence(answer()), 'not-returned');
  assert.equal(missingEvidence(answer({ interrupted: 'stopped' })), 'not-saved');
  assert.equal(missingEvidence(answer({ interrupted: 'failed' })), 'not-saved');
  assert.equal(missingEvidence(answer({ interrupted: 'dropped' })), 'unknown');
});

test('an unchanged message keeps the same evidence array', () => {
  const found: ToolCall = { ...searched, summary: { kind: 'search', query: 'q', resultCount: 1, topFiles: [], hits: [{ filePath: 'a.ts', startLine: 1, endLine: 2, symbol: null, symbolKind: null, rank: 1, score: 1 }] } };
  const first = answer({ toolCalls: [found] });
  const live = answer({ id: 'a2', streaming: true, toolCalls: [] });
  const before = evidenceByMessage([first, live]);
  const after = evidenceByMessage([first, { ...live, content: 'more' }]);
  assert.equal(before.a1.length, 1);
  assert.equal(after.a1, before.a1);
  assert.equal(after.a2, before.a2);
});

test('a saved answer says why it was cut off, when that was recorded', () => {
  assert.equal(savedReason([{ type: 'turn_start' }, { type: 'error', message: 'The limit.' }]), 'The limit.');
  assert.equal(savedReason([{ type: 'turn_start' }, { type: 'final_answer' }]), undefined);
  assert.equal(savedReason([]), undefined);
  assert.equal(savedReason(null), undefined);
});

test('a step says what it is doing, then what it found', () => {
  const read: ToolCall = { toolUseId: 't2', toolName: 'read_file', input: { filePath: 'a.ts' }, status: 'running' };
  assert.equal(stepLabel(read), 'Reading a.ts');
  assert.equal(stepLabel({ ...searched, status: 'running', input: { query: 'auth' } }), 'Searching for “auth”');
  assert.equal(stepLabel(searched), 'Searched for “q” · 0 results');
  const missing: ToolCall = { ...read, status: 'done', summary: { kind: 'read_file', filePath: 'a.ts', lineRange: [0, 0], truncated: false } };
  assert.equal(stepLabel(missing), 'Could not read a.ts');
});

test('the cost line shows only what is known, and never calls a lost turn free', () => {
  const usage = { inputTokens: 250, outputTokens: 100, cacheReadTokens: 750, cacheWriteTokens: 0, iterations: 1, latencyMs: 1500 };
  const [model, cost, ...rest] = costParts(answer({ usage, model: 'deepseek-v4-flash' }));
  assert.equal(model, 'DeepSeek');
  assert.match(cost, /\$/);
  assert.deepEqual(rest, ['1.5 s', '1 turn', '75% cached']);
  assert.equal(costParts(answer({ usage: { ...usage, iterations: 0, latencyMs: 0, cacheReadTokens: 0 } })).length, 1);
  assert.deepEqual(costParts(answer({ usage, interrupted: 'stopped' })), []);
  assert.equal(costParts(answer({ usage, interrupted: 'unfinished' })).length, 4);
  assert.deepEqual(costParts(answer({ usage, streaming: true })), []);
  assert.deepEqual(costParts(answer()), []);
});
