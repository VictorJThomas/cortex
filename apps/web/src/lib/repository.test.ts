import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chunkMarks, embedState, fileError, parseLines, pollDelay, repositorySearch, runEnded, STALLED_MS } from './repository';

describe('parseLines', () => {
  it('reads one line or a range', () => {
    assert.deepEqual(parseLines('12'), { startLine: 12, endLine: 12 });
    assert.deepEqual(parseLines('12-40'), { startLine: 12, endLine: 40 });
  });
  it('gives no range for anything else', () => {
    for (const bad of [null, '', '0', '4-2', '-3', '1.5', 'a', '1-', '99999999999999999999']) {
      assert.deepEqual(parseLines(bad), { startLine: 0, endLine: 0 }, String(bad));
    }
  });
});

describe('repositorySearch', () => {
  it('encodes a path once, so it reads back as written', () => {
    const path = 'docs/My Notes #1?&%20.md';
    const search = repositorySearch('', { path });
    assert.equal(new URLSearchParams(search).get('path'), path);
  });
  it('keeps the filter and drops the lines of another file', () => {
    assert.equal(repositorySearch('q=ts&lines=3', { path: 'a.ts' }), '?q=ts&path=a.ts');
  });
  it('removes what is set to nothing', () => {
    assert.equal(repositorySearch('path=a.ts&lines=3', { path: null }), '');
    assert.equal(repositorySearch('path=a.ts&q=x', { q: '' }), '?path=a.ts');
  });
});

describe('chunkMarks', () => {
  const chunk = (startLine: number, endLine: number, symbolName: string | null, symbolKind: string | null) =>
    ({ startLine, endLine, symbolName, symbolKind });
  it('labels each chunk at its first line with its symbol', () => {
    assert.deepEqual([...chunkMarks([chunk(1, 4, 'compose', 'function'), chunk(5, 5, null, 'block'), chunk(9, 12, null, null)])], [
      [1, 'Chunk: function compose, lines 1–4'],
      [5, 'Chunk: block, line 5'],
      [9, 'Chunk: lines 9–12'],
    ]);
  });
  it('joins chunks that start on the same line, once each', () => {
    const marks = chunkMarks([chunk(3, 3, null, 'block'), chunk(3, 3, null, 'block'), chunk(3, 8, 'A', 'class')]);
    assert.equal(marks.get(3), 'Chunk: block, line 3; class A, lines 3–8');
  });
});

describe('embedState', () => {
  const base = { canReembed: true, embedEnabled: true, statusMessage: null, lastError: null, requested: null, now: 1000 };
  const requested = { at: 1000, lastError: null };
  it('offers to embed when chunks lack vectors, and nothing otherwise', () => {
    assert.equal(embedState(base), 'idle');
    assert.equal(embedState({ ...base, canReembed: false }), 'none');
  });
  it('says done once a requested run has covered everything', () => {
    assert.equal(embedState({ ...base, canReembed: false, requested }), 'done');
  });
  it('does not claim success when embeddings were turned off', () => {
    const off = { ...base, canReembed: false, embedEnabled: false };
    assert.equal(embedState({ ...off, requested }), 'off');
    // Nothing was asked for, so there is nothing to report.
    assert.equal(embedState(off), 'none');
  });
  it('is under way after a request, or while the worker reports progress', () => {
    assert.equal(embedState({ ...base, requested }), 'running');
    assert.equal(embedState({ ...base, statusMessage: 'Embedding chunks: 1/9' }), 'running');
  });
  it('is failed when a new error appears, not for the one seen at the request', () => {
    assert.equal(embedState({ ...base, requested, lastError: 'down' }), 'failed');
    assert.equal(embedState({ ...base, requested: { at: 1000, lastError: 'down' }, lastError: 'down' }), 'running');
  });
  it('is stalled when nothing has reported for a while', () => {
    assert.equal(embedState({ ...base, requested, now: 1000 + STALLED_MS }), 'stalled');
    assert.equal(embedState({ ...base, requested, now: 1000 + STALLED_MS, statusMessage: 'Embedding chunks: 1/9' }), 'running');
  });
});

it('pollDelay keeps asking, more slowly, about a run that has gone quiet', () => {
  assert.equal(pollDelay('running'), 3000);
  assert.equal(pollDelay('stalled'), 15_000);
  for (const state of ['none', 'idle', 'failed', 'done', 'off'] as const) assert.equal(pollDelay(state), null, state);
});

describe('fileError', () => {
  const limited = { error: 'Rate limit exceeded. Please slow down.' };
  it('says for a 429 that too many files were opened, and when to try again', () => {
    // The API's own sentence would only say the same thing first.
    assert.equal(fileError(429, limited, '60'), 'Too many files were opened. Try again in 60 seconds.');
    assert.equal(fileError(429, limited, '1'), 'Too many files were opened. Try again in 1 second.');
  });
  it('does not invent a time without a usable Retry-After', () => {
    for (const header of [null, '', 'soon', '-1', '0']) {
      assert.equal(fileError(429, null, header), 'Too many files were opened. Try again in a minute.', String(header));
    }
  });
  it("passes on the API's text for anything else", () => {
    assert.equal(fileError(400, { error: 'path is required' }, null), 'path is required');
    assert.equal(fileError(502, null, null), 'The server answered with status 502.');
  });
});

it('a run that ends on a ready repository asks for a reload', () => {
  const ready = { status: 'ready', statusMessage: null, canReembed: true };
  const working = { ...ready, statusMessage: 'Cloning repository...' };
  assert.equal(runEnded(working, ready), true);
  // A run quicker than the poll shows no progress.
  assert.equal(runEnded(ready, { ...ready, canReembed: false }), true);
  assert.equal(runEnded(ready, working), false);
  assert.equal(runEnded(working, { ...working, statusMessage: 'Indexed 1/2 files' }), false);
  assert.equal(runEnded(ready, ready), false);
  // Other statuses have their own way of reloading.
  assert.equal(runEnded({ ...working, status: 'embedding' }, ready), false);
});
