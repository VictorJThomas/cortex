// The tree and file endpoints, for a source with chunks only (see exact-files.test.ts for documents).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, createUser, createRepo, type TestApp, toolContext } from './setup';

let t: TestApp;
let cookie: string;
let outsider: string;
let repoId: string;

const SHA = '0123456789abcdef0123456789abcdef01234567';
const numbered = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);

async function addChunk(filePath: string, startLine: number, lines: string[]) {
  await t.db.insert(t.schema.chunks).values({
    repositoryId: repoId, filePath, fileType: 'code', startLine,
    endLine: startLine + lines.length - 1, content: lines.join('\n'), contentHash: `${filePath}:${startLine}`,
  });
}

before(async () => {
  t = await startTestApp();
  const owner = await createUser(t, 'files-owner');
  cookie = owner.cookie;
  outsider = (await createUser(t, 'files-outsider')).cookie;
  repoId = await createRepo(t, owner.workspaceId, 'files');
  await t.db.update(t.schema.repositories).set({ lastSyncedCommitSha: SHA })
    .where(t.schema.eq(t.schema.repositories.id, repoId));

  // Stored with a backslash, two overlapping chunks, then a hole at lines 6-8.
  await addChunk('src\\gappy.ts', 2, ['two', 'three', 'four']);
  await addChunk('src\\gappy.ts', 4, ['FOUR (second chunk)', 'five']);
  await addChunk('src\\gappy.ts', 9, ['nine']);
  await addChunk('big.ts', 1, numbered(1, 2500));
});
after(async () => { await t?.close(); });

async function get(path: string, session = cookie) {
  const res = await t.app.request(path, { headers: { Cookie: session } });
  return { status: res.status, body: await res.json() as any, headers: res.headers };
}
const file = (path: string, query = '') =>
  get(`/repositories/${repoId}/file?path=${encodeURIComponent(path)}${query}`);

describe('GET /repositories/:id/tree', () => {
  it('lists each path once, with forward slashes and its chunk count', async () => {
    const res = await get(`/repositories/${repoId}/tree`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      files: [{ path: 'big.ts', chunks: 1 }, { path: 'src/gappy.ts', chunks: 3 }],
      commitSha: SHA,
    });
    assert.equal(res.headers.get('X-RateLimit-Limit'), '60');
  });

  it('is 404 for a non-member and for a malformed id', async () => {
    assert.equal((await get(`/repositories/${repoId}/tree`, outsider)).status, 404);
    assert.equal((await get('/repositories/nope/tree')).status, 404);
  });
});

describe('GET /repositories/:id/file', () => {
  it('dedupes overlapping chunks and reports gaps without closing them up', async () => {
    const res = await file('src/gappy.ts');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      path: 'src/gappy.ts',
      lines: [
        { n: 2, text: 'two' }, { n: 3, text: 'three' }, { n: 4, text: 'four' },
        { n: 5, text: 'five' }, { n: 9, text: 'nine' },
      ],
      totalLines: 9,
      start: 1,
      end: 9,
      gaps: [{ start: 1, end: 1 }, { start: 6, end: 8 }],
      truncated: false,
      exact: false,
      commitSha: SHA,
    });
  });

  it('serves a requested range, clamped to the last indexed line', async () => {
    const res = await file('src\\gappy.ts', '&start=7&end=100');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.lines, [{ n: 9, text: 'nine' }]);
    assert.deepEqual(res.body.gaps, [{ start: 7, end: 8 }]);
    assert.deepEqual([res.body.path, res.body.start, res.body.end, res.body.truncated], ['src/gappy.ts', 7, 9, false]);
  });

  it('cuts at 2,000 lines and pages the rest', async () => {
    const first = (await file('big.ts')).body;
    assert.equal(first.lines.length, 2000);
    assert.deepEqual([first.start, first.end, first.totalLines, first.truncated], [1, 2000, 2500, true]);

    const rest = (await file('big.ts', `&start=${first.end + 1}`)).body;
    assert.deepEqual(rest.lines[0], { n: 2001, text: 'line 2001' });
    assert.deepEqual([rest.lines.length, rest.end, rest.truncated], [500, 2500, false]);
  });

  it('is 404 for a non-member and for an unknown path', async () => {
    const hidden = await get(`/repositories/${repoId}/file?path=big.ts`, outsider);
    assert.equal(hidden.status, 404);
    assert.deepEqual(hidden.body, { error: 'Not found' });
    for (const path of ['nope.ts', '../../package.json', 'src']) {
      assert.equal((await file(path)).status, 404, path);
    }
  });

  it('is 400 for a missing path or a bad range', async () => {
    assert.equal((await get(`/repositories/${repoId}/file`)).status, 400);
    assert.equal((await file('big\u0000.ts')).status, 400);
    for (const query of ['&start=0', '&start=-1', '&start=1.5', '&start=abc', '&start=', '&end=0',
      '&start=5&end=4', '&start=2501', '&end=99999999999999999999']) {
      assert.equal((await file('big.ts', query)).status, 400, query);
    }
  });
});

// The agent tool shares the reassembly code; its output is part of what the model sees.
describe('read_file tool', () => {
  it('keeps its output', async () => {
    const { readFile } = await import('@cortex/agent');
    const ctx = await toolContext(repoId);
    const run = (input: object) => readFile.handler(input as never, ctx);
    const fallback = 'Rebuilt from the search index, not the file itself: some lines may be missing or differ.';

    assert.deepEqual(await run({ file_path: 'src/gappy.ts' }), {
      file_path: 'src/gappy.ts', start_line: 1, end_line: 9, total_lines: 9, truncated: false,
      content: '   2  two\n   3  three\n   4  four\n   5  five\n   9  nine', note: fallback,
    });
    const big = await run({ file_path: 'big.ts' }) as { end_line: number; truncated: boolean; note?: string };
    assert.deepEqual([big.end_line, big.truncated, big.note],
      [500, true, `${fallback} Truncated to 500 lines. Request a narrower range.`]);
    assert.deepEqual(await run({ file_path: 'nope.ts' }), { error: 'File not found in indexed repository: nope.ts' });
  });
});

describe('GET /chunks/:repositoryId?path=', () => {
  const chunks = (query: string, session = cookie) => get(`/chunks/${repoId}${query}`, session);

  it('returns the chunks of that file only, in line order, whatever slashes were stored', async () => {
    const res = await chunks(`?path=${encodeURIComponent('src/gappy.ts')}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 3);
    assert.deepEqual(res.body.chunks.map((c: any) => [c.startLine, c.endLine]), [[2, 4], [4, 5], [9, 9]]);
    // Nothing reads the previews of one file, and they would be most of the response.
    assert.deepEqual(res.body.chunks.filter((c: any) => 'preview' in c), []);
    assert.ok((await chunks('')).body.chunks[0].preview.length > 0);
  });

  it('is empty for a path that is not indexed, and refuses a NUL byte', async () => {
    const res = await chunks('?path=nope.ts');
    assert.deepEqual([res.status, res.body.total, res.body.chunks], [200, 0, []]);
    assert.equal((await chunks('?path=a%00b')).status, 400);
  });

  it('does not show a non-member anything', async () => {
    assert.equal((await chunks('?path=big.ts', outsider)).status, 404);
  });
});

describe('tree and file rate limits', () => {
  it('are separate, and leave room to browse files by keyboard', async () => {
    // Its own workspace: the limits are counted per workspace.
    const user = await createUser(t, 'files-limits');
    const id = await createRepo(t, user.workspaceId, 'limits');
    await t.db.insert(t.schema.chunks).values({
      repositoryId: id, filePath: 'a.ts', fileType: 'code', startLine: 1, endLine: 1, content: 'a', contentHash: 'a',
    });
    const tree = () => get(`/repositories/${id}/tree`, user.cookie);
    const open = () => get(`/repositories/${id}/file?path=a.ts`, user.cookie);

    const first = await tree();
    assert.equal(first.headers.get('X-RateLimit-Limit'), '60');
    for (let i = 1; i < 60; i++) await tree();
    const refused = await tree();
    assert.deepEqual([refused.status, refused.headers.get('Retry-After')], [429, '60']);

    const file = await open();
    assert.deepEqual([file.status, file.headers.get('X-RateLimit-Limit'), file.headers.get('X-RateLimit-Remaining')], [200, '300', '299']);
  });
});
