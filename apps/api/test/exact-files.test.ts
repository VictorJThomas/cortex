// read_file, list_directory and the file endpoints read `documents` first and chunks second.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile as readDisk } from 'node:fs/promises';
import { resolve } from 'node:path';
import { listFiles } from '@cortex/indexer';
import { startTestApp, createUser, createRepo, toolContext, type TestApp } from './setup';

let t: TestApp;
let cookie: string;
let workspaceId: string;
let repoId: string;

type ReadResult = {
  content: string; start_line: number; end_line: number; total_lines: number; truncated: boolean; note?: string;
};

async function read(repositoryId: string, input: object) {
  const { readFile } = await import('@cortex/agent');
  return await readFile.handler(input as never, await toolContext(repositoryId)) as ReadResult;
}
async function list(repositoryId: string, directory?: string) {
  const { listDirectory } = await import('@cortex/agent');
  const res = await listDirectory.handler({ directory } as never, await toolContext(repositoryId));
  return (res as { entries: object[] }).entries;
}
async function get(path: string) {
  const res = await t.app.request(path, { headers: { Cookie: cookie } });
  return { status: res.status, body: await res.json() as any };
}
const file = (path: string, query = '') =>
  get(`/repositories/${repoId}/file?path=${encodeURIComponent(path)}${query}`);

const document = (repositoryId: string, path: string, content: string) => ({
  repositoryId, path, content, fileType: 'code', contentHash: path, size: Buffer.byteLength(content),
});
async function addDocument(path: string, content: string, repositoryId = repoId) {
  await t.db.insert(t.schema.documents).values(document(repositoryId, path, content));
}
async function addChunk(filePath: string, startLine: number, content: string, part = 0) {
  await t.db.insert(t.schema.chunks).values({
    repositoryId: repoId, filePath, fileType: 'code', startLine, part,
    endLine: startLine + content.split('\n').length - 1, content, contentHash: `${filePath}:${startLine}:${part}`,
  });
}

const MANY = 200_000; // past what a spread into Math.max can take

before(async () => {
  t = await startTestApp();
  const owner = await createUser(t, 'exact-owner');
  cookie = owner.cookie;
  workspaceId = owner.workspaceId;
  repoId = await createRepo(t, workspaceId, 'exact');

  // Synced, with chunks that disagree with the document.
  await addDocument('src/blank.ts', '\nfirst\n\nlast\n\n');
  await addChunk('src/blank.ts', 2, 'stale chunk text');
  // Synced, no chunks at all.
  await addDocument('src/no-chunks.ts', 'no trailing newline');
  await addDocument('empty.ts', '');
  await addDocument('newline.ts', '\n');
  await addDocument('crlf.ts', 'one\r\n\r\ntwo\r\n');
  // Not synced yet: chunks only, one of them a long line cut into parts (inserted out of order).
  await addChunk('old/long.ts', 1, 'before');
  await addChunk('old/long.ts', 2, 'CC', 2);
  await addChunk('old/long.ts', 2, 'AA');
  await addChunk('old/long.ts', 2, 'BB', 1);
  await addChunk('old/long.ts', 3, 'after');
  await addChunk('old/many.ts', 1, 'x\n'.repeat(MANY - 1) + 'x');
});
after(async () => { await t?.close(); });

describe('a synced file', () => {
  it('is read from its document, blank lines included', async () => {
    assert.deepEqual(await read(repoId, { file_path: 'src\\blank.ts' }), {
      file_path: 'src\\blank.ts', start_line: 1, end_line: 5, total_lines: 5, truncated: false,
      content: '   1  \n   2  first\n   3  \n   4  last\n   5  ',
    });
    const res = await file('src/blank.ts');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.lines.map((l: { text: string }) => l.text), ['', 'first', '', 'last', '']);
    assert.deepEqual([res.body.totalLines, res.body.gaps, res.body.exact], [5, [], true]);
  });

  it('keeps no carriage return in the lines of a CRLF document', async () => {
    assert.deepEqual((await read(repoId, { file_path: 'crlf.ts' })).content, '   1  one\n   2  \n   3  two');
    const res = await file('crlf.ts');
    assert.deepEqual(res.body.lines.map((l: { text: string }) => l.text), ['one', '', 'two']);
  });

  it('counts no line for a trailing newline, and none at all in an empty file', async () => {
    assert.equal((await read(repoId, { file_path: 'src/no-chunks.ts' })).total_lines, 1);
    assert.equal((await read(repoId, { file_path: 'newline.ts' })).total_lines, 1);
    const empty = await read(repoId, { file_path: 'empty.ts' });
    assert.deepEqual([empty.total_lines, empty.end_line, empty.content, empty.truncated], [0, 0, '', false]);

    const res = await file('empty.ts');
    assert.equal(res.status, 200);
    assert.deepEqual([res.body.lines, res.body.gaps, res.body.totalLines, res.body.end], [[], [], 0, 0]);
    assert.equal((await file('empty.ts', '&start=2')).status, 400);
  });
});

describe('a file that is not synced yet', () => {
  it('joins the parts of a long line and says it is not exact', async () => {
    const res = await read(repoId, { file_path: 'old/long.ts' });
    assert.equal(res.content, '   1  before\n   2  AABBCC\n   3  after');
    assert.equal(res.total_lines, 3);
    assert.match(res.note ?? '', /search index/);
    assert.equal((await file('old/long.ts')).body.exact, false);
  });

  it('takes a file with very many lines', async () => {
    const res = await read(repoId, { file_path: 'old/many.ts', start_line: MANY });
    assert.deepEqual([res.total_lines, res.content], [MANY, `${MANY}  x`]);
    const page = await file('old/many.ts', `&start=${MANY}`);
    assert.equal(page.status, 200);
    assert.equal(page.body.totalLines, MANY);
  });
});

describe('listing a partly synced source', () => {
  it('shows synced files without chunks and files that only have chunks', async () => {
    assert.deepEqual(await list(repoId), [
      { name: 'old', type: 'directory', file_count: 2 },
      { name: 'src', type: 'directory', file_count: 2 },
      { name: 'crlf.ts', type: 'file' },
      { name: 'empty.ts', type: 'file' },
      { name: 'newline.ts', type: 'file' },
    ]);
    assert.deepEqual(await list(repoId, 'src'), [
      { name: 'blank.ts', type: 'file' },
      { name: 'no-chunks.ts', type: 'file' },
    ]);
    const tree = (await get(`/repositories/${repoId}/tree`)).body;
    assert.deepEqual(tree.files, [
      { path: 'crlf.ts', chunks: 0 },
      { path: 'empty.ts', chunks: 0 },
      { path: 'newline.ts', chunks: 0 },
      { path: 'old/long.ts', chunks: 5 },
      { path: 'old/many.ts', chunks: 1 },
      { path: 'src/blank.ts', chunks: 1 },
      { path: 'src/no-chunks.ts', chunks: 0 },
    ]);
  });
});

describe('every file of this repository', () => {
  it('comes back from read_file as it is on disk', async () => {
    const { files } = await listFiles(resolve(__dirname, '../../..'));
    assert.ok(files.length > 50, `only ${files.length} files listed`);
    const self = await createRepo(t, workspaceId, 'self');
    const sources = new Map<string, string>();
    for (const f of files) {
      // `documents` keeps the file's line endings, and read_file returns lines without them.
      const content = await readDisk(f.absolutePath, 'utf-8');
      await addDocument(f.relativePath, content, self);
      sources.set(f.relativePath, content.replace(/\r\n/g, '\n'));
    }

    for (const [path, content] of sources) {
      const lines: string[] = [];
      let start = 1;
      let page: ReadResult;
      do {
        page = await read(self, { file_path: path, start_line: start });
        lines.push(...page.content.split('\n').map((line) => line.replace(/^ *\d+  /, '')));
        start = page.end_line + 1;
      } while (page.truncated);
      assert.equal(lines.join('\n') + (content.endsWith('\n') ? '\n' : ''), content, path);
      assert.equal(lines.length, page.total_lines, path);
    }
  });
});
