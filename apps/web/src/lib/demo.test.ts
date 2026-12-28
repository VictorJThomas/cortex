import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseRecording, type Recording } from '@cortex/shared/demo-recording';
import { LICENSES, recordingLoader, recordingView } from './demo';
import { loadRecordings, recordingsFrom } from './demo-files';

// Invented: no model produced any of this.
const synthetic: Recording = {
  format: 1,
  slug: 'synthetic-question',
  repository: { fullName: 'honojs/hono', defaultBranch: 'main', commitSha: 'a'.repeat(40) },
  recordedAt: '2026-01-01T00:00:00.000Z',
  model: 'synthetic-model',
  costUsd: 0.01,
  latencyMs: 1000,
  question: 'SYNTHETIC question?',
  struggled: null,
  answer: 'SYNTHETIC answer, see src/a.ts:5-6.',
  steps: [
    { type: 'tool_call', toolUseId: 'step-1', toolName: 'search_codebase', input: { query: 'synthetic' } },
    {
      type: 'tool_result', toolUseId: 'step-1', toolName: 'search_codebase', isError: false, latencyMs: 4,
      output: { results: [{ file_path: 'src/a.ts', start_line: 5, end_line: 6, symbol: 'f', symbol_kind: 'function', score: 0.9 }] },
    },
    { type: 'final_answer' },
  ],
  files: [{ path: 'src/a.ts', totalLines: 20, excerpts: [{ start: 3, lines: ['c', 'd', 'e', 'f', 'g'] }] }],
  folders: [{ path: 'src', files: 4 }],
  synthetic: true,
};

const folder = (files: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), 'cortex-recordings-'));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value));
  return dir;
};

test('every committed recording matches the current format and is not synthetic', () => {
  const dir = join(__dirname, '../demo');
  const names = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
  const slugs = names.map((name) => {
    const recording = parseRecording(JSON.parse(readFileSync(join(dir, name), 'utf-8')));
    assert.equal(recording.synthetic, undefined, name);
    return recording.slug;
  });
  assert.equal(new Set(slugs).size, slugs.length);
});

test('a stale or widened format is rejected', () => {
  assert.deepEqual(parseRecording(synthetic), synthetic);
  const bad: [unknown, RegExp][] = [
    [{ ...synthetic, format: 2 }, /format/],
    [{ ...synthetic, userId: 'x' }, /userId/],
    [{ ...synthetic, answer: undefined }, /answer/],
    [{ ...synthetic, costUsd: '1' }, /costUsd/],
    [{ ...synthetic, files: [{ ...synthetic.files[0], path: '/etc/a.ts' }] }, /path/],
    [{ ...synthetic, files: [{ ...synthetic.files[0], totalLines: 3 }] }, /excerpt/],
    [{ ...synthetic, steps: [{ type: 'tool_call', toolUseId: '1', toolName: 'web_search', input: {} }] }, /toolName/],
    [{ ...synthetic, steps: [{ ...synthetic.steps[1], output: { results: [{ content: 'x' }] } }] }, /content/],
  ];
  for (const [value, message] of bad) assert.throws(() => parseRecording(value), message);
});

test('a synthetic recording is refused where the committed ones are read', () => {
  const dir = folder({ '1-a.json': synthetic });
  assert.throws(() => recordingsFrom(dir, { synthetic: false }), /synthetic/);
  assert.equal(recordingsFrom(dir, { synthetic: true }).length, 1);
});

test('another folder of recordings is refused on a Vercel build', () => {
  const dir = folder({ '1-a.json': synthetic });
  assert.throws(() => loadRecordings({ CORTEX_DEMO_DIR: dir, VERCEL: '1' }), /CORTEX_DEMO_DIR/);
  assert.equal(loadRecordings({ CORTEX_DEMO_DIR: dir }).length, 1);
});

test('recordings come in the order of their file names, and none is not an error', () => {
  const real: Recording = { ...synthetic };
  delete real.synthetic;
  const dir = folder({ '10-c.json': { ...real, slug: 'c' }, '2-b.json': { ...real, slug: 'b' }, 'notes.txt': 'x' });
  assert.deepEqual(recordingsFrom(dir, { synthetic: false }).map((r) => r.slug), ['b', 'c']);
  assert.deepEqual(recordingsFrom(join(dir, 'missing'), { synthetic: false }), []);
  const twice = folder({ '1-a.json': real, '2-a.json': real });
  assert.throws(() => recordingsFrom(twice, { synthetic: false }), /slug/);
});

test('the workspace gets the same evidence a saved answer gives', () => {
  const { messages, evidence } = recordingView(synthetic);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(messages[1].interrupted, undefined);
  assert.equal(messages[1].usage, undefined, 'cost and time are the recorded ones, not recomputed');
  assert.deepEqual(evidence[messages[1].id].map((e) => [e.id, e.symbol, e.hits[0].rank]), [['src/a.ts:5-6', 'f', 1]]);
  const unfinished = recordingView({ ...synthetic, steps: synthetic.steps.slice(0, 2) });
  assert.equal(unfinished.messages[1].interrupted, 'unfinished');
});

test('lines outside the excerpts are gaps of the recording, not of the index', async () => {
  const load = recordingLoader(synthetic);
  const file = await load('src/a.ts', 1);
  assert.deepEqual(file?.lines.map((l) => [l.n, l.text]), [[3, 'c'], [4, 'd'], [5, 'e'], [6, 'f'], [7, 'g']]);
  assert.deepEqual(file?.gaps, [{ start: 1, end: 2 }, { start: 8, end: 20 }]);
  assert.equal(file?.commitSha, 'a'.repeat(40));
  assert.match(file?.recording?.note ?? '', /4 files.*src\//);
  assert.match(file?.recording?.note ?? '', /MIT License/);
  // A cited file the run never retrieved: nothing shows whether it was indexed.
  const other = await load('src/unknown.ts', 1);
  assert.deepEqual([other?.lines, other?.gaps], [[], []]);
  assert.match(other?.recording?.note ?? '', /no lines of this file/);
});

test('the license travels with the committed copies of the source', () => {
  const file = readFileSync(join(__dirname, '../demo/LICENSE'), 'utf-8').replace(/\s+/g, ' ');
  const { copyright, terms } = LICENSES['honojs/hono'];
  for (const text of [copyright, ...terms]) assert.ok(file.includes(text), text.slice(0, 40));
});
