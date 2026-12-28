import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import { parseRecording } from '@cortex/shared/demo-recording';

// Every row below is invented: nothing here was recorded from a real model.
let client: typeof import('@cortex/db');
let demo: typeof import('./demo-export');
let workspaceId: string;
let userId: string;
let counter = 0;

const SHA = 'a'.repeat(40);
// 60 numbered lines, so that excerpt borders are easy to read.
const LINES = Array.from({ length: 60 }, (_, i) => `const line${i + 1} = ${i + 1};`);

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  client = await import('@cortex/db');
  demo = await import('./demo-export');
  const { db, users, workspaces } = client;
  const [user] = await db.insert(users).values({ email: 'demo@test.local' }).returning();
  const [ws] = await db.insert(workspaces).values({ ownerId: user.id, name: 'demo', slug: 'demo' }).returning();
  userId = user.id;
  workspaceId = ws.id;
});

after(async () => {
  await client.db.$client.end();
});

type Options = {
  fullName?: string;
  lines?: string[];
  answer?: string;
  query?: string;
  content?: string;
  commit?: string | null;
  sourceRef?: string | null;
  kind?: string;
  questions?: string[];
  finished?: boolean;
  readError?: string;
  /** How a loop recorded an answer cut at the length limit of one response. */
  cut?: 'final_answer' | 'error' | 'ceiling';
};

async function seed(o: Options = {}) {
  const { db, workspaces, repositories, documents, evalDatasets, evalExamples, evalRuns, evalResults } = client;
  const lines = o.lines ?? LINES;
  // The same full name is unique per workspace only.
  const [ws] = await db.insert(workspaces).values({ ownerId: userId, name: 'w', slug: `w${++counter}` }).returning();
  const [repo] = await db.insert(repositories).values({
    workspaceId: ws.id, name: 'hono', githubFullName: o.fullName ?? 'honojs/hono', defaultBranch: 'main',
    lastSyncedCommitSha: o.commit === undefined ? SHA : o.commit,
  }).returning();
  const file = (path: string, body: string[]) => ({
    repositoryId: repo.id, path, fileType: 'code', content: `${body.join('\n')}\n`, contentHash: path,
    size: 1, sourceRef: o.sourceRef === undefined ? SHA : o.sourceRef,
  });
  await db.insert(documents).values([file('src/a.ts', lines), file('src/b.ts', ['b']), file('README.md', ['r'])]);
  const [dataset] = await db.insert(evalDatasets).values({ repositoryId: repo.id, name: 'd' }).returning();
  const examples = await db.insert(evalExamples)
    .values((o.questions ?? ['How does a work?', 'What is b?']).map((question) => ({ datasetId: dataset.id, question })))
    .returning();
  const [run] = await db.insert(evalRuns).values({
    datasetId: dataset.id, name: 'r', config: { kind: o.kind ?? 'agent', agentModel: 'test-model' },
  }).returning();
  const trace = [
    { type: 'turn_start', iteration: 1, ts: 1 },
    { type: 'tool_call', toolUseId: 'toolu_1', toolName: 'search_codebase', input: { query: o.query ?? 'how a works', top_k: 5 } },
    {
      type: 'tool_result', toolUseId: 'toolu_1', toolName: 'search_codebase', isError: false, latencyMs: 12,
      output: { results: [{ id: 'chunk-id-1', file_path: 'src/a.ts', start_line: 30, end_line: 32, symbol: 'line30', symbol_kind: 'block', score: 0.5, content: o.content ?? lines.slice(29, 32).join('\n') }] },
    },
    { type: 'tool_call', toolUseId: 'toolu_2', toolName: 'read_file', input: { file_path: 'src/a.ts', start_line: 1, end_line: 2 } },
    {
      type: 'tool_result', toolUseId: 'toolu_2', toolName: 'read_file', isError: false, latencyMs: 3,
      output: { file_path: 'src/a.ts', start_line: 1, end_line: 2, total_lines: 60, truncated: false, content: `   1  ${lines[0]}\n   2  ${lines[1]}` },
    },
    { type: 'tool_call', toolUseId: 'toolu_3', toolName: 'list_directory', input: { directory: 'src' } },
    o.readError
      ? { type: 'tool_result', toolUseId: 'toolu_3', toolName: 'list_directory', isError: true, latencyMs: 1, output: o.readError }
      : { type: 'tool_result', toolUseId: 'toolu_3', toolName: 'list_directory', isError: false, latencyMs: 1, output: { directory: 'src', entries: [{ name: 'a.ts', type: 'file' }, { name: 'b.ts', type: 'file' }] } },
    ...(o.cut && o.cut !== 'ceiling' ? [{ type: 'turn_end', iteration: 2, stopReason: 'max_tokens' }] : []),
    ...(o.finished === false || o.cut === 'error' || o.cut === 'ceiling'
      ? [{ type: 'error', message: o.cut === 'ceiling' ? 'Cost ceiling of $0.1 reached' : 'Reached max iterations (25) without final answer' }]
      : [{ type: 'final_answer', content: 'x' }]),
  ];
  await db.insert(evalResults).values(examples.map((e) => ({
    runId: run.id, exampleId: e.id, answer: o.answer ?? 'It is in src/a.ts:30-32.', trace,
    latencyMs: 1500, costUsd: 0.05, createdAt: new Date('2026-06-02T10:00:00Z'),
  })));
  return { runId: run.id, exampleIds: examples.map((e) => e.id), workspaceId: ws.id };
}

const outDir = () => mkdtempSync(join(tmpdir(), 'cortex-demo-'));
const read = (dir: string) => readdirSync(dir).sort().map((name) => ({ name, text: readFileSync(join(dir, name), 'utf-8') }));

async function refused(o: Options, reason: RegExp) {
  const { runId, exampleIds } = await seed(o);
  const dir = outDir();
  await assert.rejects(demo.exportRecordings(runId, exampleIds, { outDir: dir }), reason);
  assert.deepEqual(readdirSync(dir), [], 'nothing is written when a question is refused');
}

test('writes one file per selected question, in the order given', async () => {
  const { runId, exampleIds } = await seed();
  const dir = outDir();
  await demo.exportRecordings(runId, [exampleIds[1], exampleIds[0]], { outDir: dir, notes: { [exampleIds[0]]: 'It guessed.' } });
  const files = read(dir);
  assert.deepEqual(files.map((f) => f.name), ['1-what-is-b.json', '2-how-does-a-work.json']);
  const [first, second] = files.map((f) => parseRecording(JSON.parse(f.text)));
  assert.equal(first.struggled, null);
  assert.equal(second.struggled, 'It guessed.');
  assert.equal(second.question, 'How does a work?');
  assert.deepEqual(Object.keys(JSON.parse(files[0].text)), [
    'format', 'slug', 'repository', 'recordedAt', 'model', 'costUsd', 'latencyMs',
    'question', 'struggled', 'answer', 'steps', 'files', 'folders',
  ]);
  assert.deepEqual(first.repository, { fullName: 'honojs/hono', defaultBranch: 'main', commitSha: SHA });
  assert.deepEqual([first.recordedAt, first.model, first.costUsd, first.latencyMs], ['2026-06-02T10:00:00.000Z', 'test-model', 0.05, 1500]);
});

test('the same export gives the same bytes', async () => {
  const { runId, exampleIds } = await seed();
  const [one, two] = [outDir(), outDir()];
  await demo.exportRecordings(runId, exampleIds, { outDir: one });
  await demo.exportRecordings(runId, exampleIds, { outDir: two });
  assert.deepEqual(read(one), read(two));
});

test('keeps the lines around the evidence, the folder counts and no more of the trace', async () => {
  const { runId, exampleIds } = await seed();
  const dir = outDir();
  await demo.exportRecordings(runId, [exampleIds[0]], { outDir: dir });
  const [{ text }] = read(dir);
  const recording = parseRecording(JSON.parse(text));
  assert.deepEqual(recording.files, [{
    path: 'src/a.ts', totalLines: 60,
    excerpts: [{ start: 1, lines: LINES.slice(0, 12) }, { start: 20, lines: LINES.slice(19, 42) }],
  }]);
  assert.deepEqual(recording.folders, [{ path: 'src', files: 2 }]);
  for (const leftOut of ['chunk-id-1', 'toolu_', runId, exampleIds[0], workspaceId, userId, 'turn_start', 'top_k']) {
    assert.ok(!text.includes(leftOut), leftOut);
  }
  assert.deepEqual(recording.steps.map((s) => s.type), ['tool_call', 'tool_result', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'final_answer']);
});

test('a failed step keeps no message, and an unfinished answer stays unfinished', async () => {
  const { runId, exampleIds } = await seed({ readError: 'connect ECONNREFUSED 10.0.0.1:5432', finished: false });
  const dir = outDir();
  await demo.exportRecordings(runId, [exampleIds[0]], { outDir: dir });
  const [{ text }] = read(dir);
  assert.ok(!text.includes('ECONNREFUSED'));
  assert.ok(!text.includes('final_answer'));
});

test('refuses a repository that is not on the list of public ones', async () => {
  await refused({ fullName: 'someone/private' }, /not on the list of public repositories/);
});

test('refuses a retrieval run, an unknown run and a question the run did not answer', async () => {
  await refused({ kind: 'retrieval' }, /retrieval run/);
  const { runId, exampleIds } = await seed();
  const other = await seed();
  const dir = outDir();
  const unknown = '00000000-0000-4000-8000-000000000000';
  await assert.rejects(demo.exportRecordings(unknown, exampleIds, { outDir: dir }), /Run not found/);
  await assert.rejects(demo.exportRecordings(runId, [other.exampleIds[0]], { outDir: dir }), /no answer/);
  await assert.rejects(demo.exportRecordings(runId, [exampleIds[0], exampleIds[0]], { outDir: dir }), /twice/);
  await assert.rejects(demo.exportRecordings(runId, [], { outDir: dir }), /No question/);
  await assert.rejects(demo.exportRecordings(runId, [exampleIds[0]], { outDir: dir, notes: { [unknown]: 'x' } }), /note/i);
  assert.deepEqual(readdirSync(dir), []);
});

test('refuses to mix its files with other recordings', async () => {
  const { runId, exampleIds } = await seed();
  const dir = outDir();
  writeFileSync(join(dir, '1-older.json'), '{}');
  await assert.rejects(demo.exportRecordings(runId, exampleIds, { outDir: dir }), /1-older\.json/);
  assert.deepEqual(readdirSync(dir), ['1-older.json']);
});

test('refuses an index that is not the one the run saw', async () => {
  await refused({ commit: null }, /commit/);
  await refused({ sourceRef: null }, /commit/);
  // The same text, but indexed at a commit that is not the last one synced.
  await refused({ sourceRef: 'b'.repeat(40) }, /another commit/);
  await refused({ content: 'const changed = true;' }, /not the text the run saw/);
});

test('refuses an email address, a token, an absolute path and a workspace or user id', async () => {
  // Assembled here so that this file holds no string that looks like a key.
  const token = `ghp_${'a1B2'.repeat(9)}`;
  await refused({ answer: 'Ask jane@somewhere.org.' }, /an email address/);
  await refused({ lines: [`// ${token}`, ...LINES.slice(1)] }, /a GitHub token/);
  await refused({ query: 'open C:\\Users\\someone\\repo\\a.ts' }, /an absolute path/);
  await refused({ answer: 'See /home/someone/repo/src/a.ts' }, /an absolute path/);
  await refused({ answer: `Workspace ${workspaceId}` }, /a workspace or user id/);
  await refused({ answer: `User ${userId.toUpperCase()}` }, /a workspace or user id/);
});

test('route strings are not taken for absolute paths', async () => {
  const { runId, exampleIds } = await seed({ answer: "app.get('/home', h); app.get('/users/:id', h); see https://hono.dev/docs" });
  await demo.exportRecordings(runId, exampleIds, { outDir: outDir() });
});

test('refuses an answer cut at the length limit, however the loop recorded it', async () => {
  await refused({ cut: 'final_answer' }, /length limit/);
  await refused({ cut: 'error' }, /length limit/);
  await refused({ cut: 'ceiling' }, /cost ceiling/);
});

// [text, refused in a question, answer, note or query, refused in a source excerpt]
const PATHS: [string, boolean, boolean][] = [
  [String.raw`C:\Users\name\x`, true, true],
  [String.raw`C:\\Users\\name`, true, true],
  ['C:/Users/name/x', true, true],
  ['/c/Users/name/x', true, true],
  ['~/OneDrive/Documents/repo/a.ts', true, true],
  [String.raw`d:\work\repo\a.ts`, true, false],
  [String.raw`\\HOST\share\x`, true, false],
  [String.raw`\\\\HOST\\share\\x`, true, false],
  ['/home/name/repo/a.ts', true, false],
  ['path:/home/name/x', true, false],
  ['file:///home/name/x', true, false],
  ['/Users/name/x', true, false],
  ['/Users/list', true, false],
  ['/root/.ssh/config', true, false],
  ['/app/src/a.ts', true, false],
  ['/opt/render/project/a.ts', true, false],
  ['~/projects/repo/a.ts', true, false],
  [String.raw`\\wsl$\Ubuntu\srv`, true, false],
  [String.raw`\\WSL$`, true, false],
  [String.raw`\\\\wsl$\\Ubuntu`, true, false],
  [String.raw`\\wsl.localhost\Ubuntu`, true, false],
  [String.raw`~\projects\a.ts`, true, false],
  [String.raw`~\Documents\a.ts`, true, true],
  ['/cygdrive/c/repo/a.ts', true, false],
  ['/CygDrive/d/repo', true, false],
  ['/srv/repo/a.ts', true, false],
  ['/SRV/repo/a.ts', true, false],
  ['/var/www/site/a.ts', true, false],
  ['/Var/WWW/site', true, false],
  ['/workspace/repo/a.ts', true, false],
  ['/Workspace/repo/a.ts', true, false],
  // Under these two a route looks like anybody's folder, so it counts as one.
  ["app.get('/home/about', handler)", true, false],
  ["app.get('/Users/name/x', handler)", true, false],
  // Route code and ordinary text.
  ["app.request('/app/x')", false, false],
  ["app.mount('/srv/x', other.fetch)", false, false],
  ["mount('/app/x')", false, false],
  ["app.get<Env>('/app/x', h)", false, false],
  ["new Hono<Env>().basePath('/workspace/x')", false, false],
  ["app.get<{ Bindings: Env }>('/root/x', h)", false, false],
  ['app.get(`/app/${id}`, h)', false, false],
  ['Use `app.request(`/var/www/x`)` in a test.', false, false],
  [String.raw`new RegExp('\\bfoo\\b')`, false, false],
  [String.raw`"pattern": "\\bapp\\s+\\d"`, false, false],
  [String.raw`/~\d+/`, false, false],
  ['/workspaces/current/usage', false, false],
  ["app.get('/workspace/:id', h)", false, false],
  [String.raw`\\build01\share`, true, false],
  ["app.route('/root/api', api)", false, false],
  ["app.on('GET', '/app/settings', handler)", false, false],
  ["app.use('/opt/*', logger())", false, false],
  [String.raw`console.log('%s:\n', x)`, false, false],
  [String.raw`const message = 'Total:\n' + n`, false, false],
  [String.raw`/^\d+\.\d+$/`, false, false],
  ['https://hono.dev/docs/home/about', false, false],
  ['http://localhost:3000/app/x', false, false],
  ["app.get('/users/:id', h)", false, false],
  ['import x from "~/utils"', false, false],
  ['src/app/home/page.tsx', false, false],
];

test('tells a path of somebody\'s machine from a route and from code', () => {
  for (const [text, inProse, inSource] of PATHS) {
    assert.equal(demo.unpublishable(text, 'prose') !== null, inProse, `prose: ${text}`);
    assert.equal(demo.unpublishable(text, 'source') !== null, inSource, `source: ${text}`);
  }
});

test('addresses at the domains kept for examples may be published', () => {
  for (const text of ['user@example.com', 'a.b+c@mail.example.org', 'x@EXAMPLE.net']) {
    assert.equal(demo.unpublishable(text, 'prose'), null, text);
  }
  for (const text of ['jane@somewhere.org', 'x@example.com.evil.io', 'x@notexample.com', 'a@example.com and b@somewhere.org']) {
    assert.match(demo.unpublishable(text, 'source') ?? '', /email/, text);
  }
});
