import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeToolResult } from '../../../../packages/agent/src/tool-summary';
import { evidenceFromToolCalls, evidenceId, matchCitations, toolCallsFromTrace } from './evidence';
import { parseCitations } from './citations';
import type { ToolCall } from './use-cortex-chat';

const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
// What a reloaded answer is shown with.
const evidenceFromTrace = (trace: unknown) => evidenceFromToolCalls(toolCallsFromTrace(trace) ?? []);

function result(file_path: string, start_line: number, end_line: number, score: number, symbol: string | null = null) {
  return { id: file_path, file_path, start_line, end_line, symbol, symbol_kind: symbol && 'function', score, content: 'secret body' };
}

type Step = { name: string; input: unknown; output: unknown; isError?: boolean };

const steps: Step[] = [
  {
    name: 'search_codebase',
    input: { query: 'routing' },
    output: { results: [result('src\\router.ts', 1, 20, 0.9, 'match'), result('src/app.ts', 5, 9, 0.5)] },
  },
  { name: 'search_codebase', input: { query: 'broken' }, output: 'timed out', isError: true },
  { name: 'read_file', input: { file_path: 'src/app.ts' }, output: { file_path: 'src/app.ts', start_line: 30, end_line: 60 } },
  { name: 'search_codebase', input: { query: 'dispatch' }, output: { results: [result('src/router.ts', 1, 20, 0.7, 'match')] } },
  { name: 'read_file', input: { file_path: 'nope.ts' }, output: { error: 'File not found' } },
];

const trace = wire([
  { type: 'turn_start', iteration: 1, ts: 1 },
  ...steps.flatMap((s) => [
    { type: 'tool_call', iteration: 1, toolName: s.name, input: s.input, ts: 1 },
    { type: 'tool_result', iteration: 1, toolName: s.name, output: s.output, latencyMs: 7, isError: !!s.isError },
  ]),
  { type: 'final_answer', content: 'done' },
]);

// What the hook holds once the SSE events of the same run have been applied.
const liveCalls: ToolCall[] = steps.map((s, i) => wire({
  toolUseId: `toolu_${i}`,
  toolName: s.name,
  input: s.input,
  status: s.isError ? 'error' as const : 'done' as const,
  summary: s.isError ? { kind: 'generic' as const, text: `Error: ${s.output}` } : summarizeToolResult(s.name, s.input, s.output),
  latencyMs: 7,
}));

test('a search summary carries ranked hits without content', () => {
  const summary = summarizeToolResult('search_codebase', steps[0].input, steps[0].output);
  assert.equal(summary.kind, 'search');
  if (summary.kind !== 'search') return;
  assert.deepEqual(summary.hits[0], {
    filePath: 'src\\router.ts', startLine: 1, endLine: 20, symbol: 'match', symbolKind: 'function', rank: 1, score: 0.9,
  });
  assert.equal(summary.hits[1].rank, 2);
  assert.deepEqual(summary.topFiles, ['src\\router.ts:1', 'src/app.ts:5']);
});

test('evidence from live tool calls: merged across searches, ordered by rank', () => {
  assert.deepEqual(evidenceFromToolCalls(liveCalls), [
    {
      id: 'src/router.ts:1-20', path: 'src/router.ts', startLine: 1, endLine: 20, symbol: 'match', symbolKind: 'function', read: false,
      hits: [{ query: 'routing', rank: 1, score: 0.9 }, { query: 'dispatch', rank: 1, score: 0.7 }],
    },
    {
      id: 'src/app.ts:5-9', path: 'src/app.ts', startLine: 5, endLine: 9, symbol: null, symbolKind: null, read: false,
      hits: [{ query: 'routing', rank: 2, score: 0.5 }],
    },
    { id: 'src/app.ts:30-60', path: 'src/app.ts', startLine: 30, endLine: 60, symbol: null, symbolKind: null, read: true, hits: [] },
  ]);
  assert.equal(evidenceId('src\\app.ts', 30, 60), 'src/app.ts:30-60');
});

test('a reloaded answer gives the same evidence and step summaries as the live one', () => {
  assert.deepEqual(evidenceFromTrace(trace), evidenceFromToolCalls(liveCalls));
  const rebuilt = toolCallsFromTrace(trace) ?? [];
  const comparable = (calls: ToolCall[]) => calls.map((c) => ({ ...c, toolUseId: '' }));
  assert.deepEqual(wire(comparable(rebuilt)), comparable(liveCalls));
});

test('an unknown tool is labelled like the live event', () => {
  const [call] = toolCallsFromTrace([
    { type: 'tool_call', toolName: 'nope', input: {} },
    { type: 'tool_result', toolName: 'nope', output: 'Unknown tool: nope', latencyMs: 0, isError: true },
  ]) ?? [];
  assert.deepEqual(call.summary, { kind: 'generic', text: 'Unknown tool: nope' });
});

test('empty and malformed traces give no evidence', () => {
  for (const bad of [undefined, null, 'x', {}, [], [null, 3, 'x', {}, { type: 'tool_result', toolName: 'read_file' }]]) {
    assert.deepEqual(evidenceFromTrace(bad), []);
  }
  for (const output of [undefined, null, 'x', { results: 'x' }, { results: [null, 3, {}, { file_path: 'a.ts' }] }]) {
    assert.deepEqual(evidenceFromTrace([
      { type: 'tool_call', toolName: 'search_codebase', input: null },
      { type: 'tool_result', toolName: 'search_codebase', output, isError: false, latencyMs: 1 },
    ]), []);
  }
  assert.deepEqual(evidenceFromToolCalls([
    { toolUseId: 'a', toolName: 'search_codebase', input: {}, status: 'running' },
    // An event from a server that does not send hits yet.
    { toolUseId: 'b', toolName: 'search_codebase', input: {}, status: 'done', summary: { kind: 'search', query: 'q', resultCount: 1, topFiles: ['a.ts:1'] } },
  ]), []);
});

test('citations match on path and overlapping lines; the rest are flagged', () => {
  const evidence = evidenceFromToolCalls(liveCalls);
  const answer = 'See src\\router.ts:20-25, src/app.ts:8 and src/app.ts:45–50. Not src/app.ts:12 or lib/gone.ts:1.';
  assert.deepEqual(
    matchCitations(answer, evidence).map((c) => [c.path, c.startLine, c.endLine, c.matched, c.evidenceIds]),
    [
      ['src/router.ts', 20, 25, true, ['src/router.ts:1-20']],
      ['src/app.ts', 8, 8, true, ['src/app.ts:5-9']],
      ['src/app.ts', 45, 50, true, ['src/app.ts:30-60']],
      ['src/app.ts', 12, 12, false, []],
      ['lib/gone.ts', 1, 1, false, []],
    ],
  );
  assert.deepEqual(matchCitations('No citations here.', evidence), []);
});

test('a read past the end of the file stops at the last line', () => {
  const summary = summarizeToolResult('read_file', {}, { file_path: 'a.ts', start_line: 1, end_line: 500, total_lines: 40 });
  assert.equal(summary.kind, 'read_file');
  const evidence = evidenceFromToolCalls([{ toolUseId: 'a', toolName: 'read_file', input: {}, status: 'done', summary }]);
  assert.deepEqual(evidence.map((e) => e.id), ['a.ts:1-40']);
  assert.equal(matchCitations('a.ts:200', evidence)[0].matched, false);
});

test('paths with route segments and scopes parse whole, without the wrapping around them', () => {
  const paths = (text: string) => parseCitations(text).map((c) => c.path);
  for (const path of [
    'app/repositories/[id]/chat/page.tsx',
    'app/(auth)/login/page.tsx',
    'app/docs/[[...slug]]/page.tsx',
    'app/@modal/(.)photo/page.tsx',
    'node_modules/@hono/node-server/index.js',
  ]) {
    for (const wrapped of [`${path}:12`, `(${path}:12)`, `[${path}:12-19]`, `see (${path}:12), then`]) {
      assert.deepEqual(paths(wrapped), [path], wrapped);
    }
  }
  assert.deepEqual(paths('(src/a.ts:1) [src/a.ts:1-9] call(b.ts:2)'), ['src/a.ts', 'src/a.ts', 'b.ts']);
});

test('a URL is not a citation', () => {
  assert.deepEqual(parseCitations('Calls http://api.github.com:443 and (https://example.com:8080/x).'), []);
  assert.deepEqual(parseCitations('At http://api.github.com:443, see src/a.ts:1').map((c) => c.path), ['src/a.ts']);
});

test('a citation keeps the text as written and a normalized path', () => {
  const answer = 'See src\\router.ts:20 and ./src/app.ts:8.';
  const expected = [['src\\router.ts:20', 'src/router.ts'], ['./src/app.ts:8', 'src/app.ts']];
  assert.deepEqual(parseCitations(answer).map((c) => [c.text, c.path]), expected);
  const matched = matchCitations(answer, evidenceFromToolCalls(liveCalls));
  assert.deepEqual(matched.map((c) => [c.text, c.path]), expected);
  assert.deepEqual(matched.map((c) => c.matched), [true, true]);
});

test('results that finish out of order pair with their call by id', () => {
  const call = (toolUseId: string, query: string) => ({ type: 'tool_call', toolUseId, toolName: 'search_codebase', input: { query } });
  const done = (toolUseId: string, path: string) => ({
    type: 'tool_result', toolUseId, toolName: 'search_codebase', output: { results: [result(path, 1, 2, 0.5)] }, latencyMs: 1, isError: false,
  });
  const parallel = [call('t1', 'first'), call('t2', 'second'), done('t2', 'two.ts'), done('t1', 'one.ts')];
  assert.deepEqual(
    evidenceFromTrace(parallel).map((e) => [e.path, e.hits[0].query]),
    [['one.ts', 'first'], ['two.ts', 'second']],
  );
  assert.deepEqual(toolCallsFromTrace(parallel)?.map((c) => c.toolUseId), ['t1', 't2']);
});

test('citations next to punctuation and markdown are found', () => {
  for (const [text, paths] of [
    ['(src/a.ts:1)', ['src/a.ts']],
    ['[src/a.ts:1-9]', ['src/a.ts']],
    ['`src\\r.ts:20`', ['src/r.ts']],
    ['**src/a.ts:3**', ['src/a.ts']],
    ['see:src/a.ts:4', ['src/a.ts']],
    ['src/a.ts:1,src/b.ts:2', ['src/a.ts', 'src/b.ts']],
  ] as const) {
    assert.deepEqual(parseCitations(text).map((c) => c.path), paths, text);
  }
});

// Parsing runs on every render of a streamed answer. The bound is generous so a slow machine passes.
test('long tokens parse in linear time', () => {
  for (const text of [
    'a/'.repeat(20000),
    'a.b-'.repeat(10000),
    '(a)/'.repeat(10000) + 'x',
    '[a]'.repeat(10000),
    '[[a]'.repeat(10000),
    'The router in `src/router.ts:10-40` calls (src/app.ts:5), see http://api.github.com:443.\n'.repeat(400),
  ]) {
    const start = performance.now();
    parseCitations(text);
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${text.slice(0, 20)}: ${ms} ms`);
  }
});
