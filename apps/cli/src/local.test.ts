// The local commands, run as a user runs them, against a scratch database and temporary
// folders. Voyage is replaced by a preload, so nothing leaves the machine.
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createScratchDb } from '@cortex/db/scratch-db';

const ROOT = path.resolve(__dirname, '../../..');
const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-cli-')));
const sent = path.join(temp, 'sent.log');
const preload = path.join(temp, 'fake-voyage.mjs');
// Records every outgoing request and answers it like Voyage.
fs.writeFileSync(preload, `
import fs, { appendFileSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.FAIL_SAVE) {
  fs.renameSync = () => { throw new Error('the disk is full'); };
  syncBuiltinESMExports();
}
if (process.env.FAKE_TTY) process.stdout.isTTY = true;
globalThis.fetch = async (url, init) => {
  appendFileSync(process.env.SENT_LOG, String(url) + ' ' + init.body + '\\n');
  // Keeps the request open until the test has done what it does in the middle of a sync.
  while (process.env.RELEASE_FILE && !existsSync(process.env.RELEASE_FILE)) await new Promise((r) => setTimeout(r, 50));
  const data = JSON.parse(init.body).input.map((_, index) => ({ index, embedding: Array(1024).fill(0.1) }));
  return new Response(JSON.stringify({ data, usage: { total_tokens: 1 } }), { status: 200 });
};
`);

// Empty: the first command to run migrates it.
let url: string;
let t: typeof import('@cortex/db');
let sql: typeof import('@cortex/db').db.$client;

before(async () => {
  url = await createScratchDb();
  process.env.DATABASE_URL = url;
  t = await import('@cortex/db');
  sql = t.db.$client;
});
after(async () => {
  await sql?.end();
  fs.rmSync(temp, { recursive: true, force: true });
});

type Run = { status: number | null; out: string; stdout: string; stderr: string };

function cli(configDir: string, args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      '--import', 'tsx', '--import', pathToFileURL(preload).href, path.join(ROOT, 'apps/cli/src/index.ts'), ...args,
    ], {
      cwd: ROOT,
      timeout: 90_000,
      env: {
        ...process.env,
        // As `pnpm cortex` would load it from .env.local: local commands must not use it.
        DATABASE_URL: 'postgres://none:none@db.invalid:5432/none',
        REDIS_URL: 'redis://db.invalid:6379',
        CORTEX_CONFIG_DIR: configDir,
        INIT_CWD: temp,
        VOYAGE_API_KEY: 'test',
        SENT_LOG: sent,
        ...env,
      },
    });
    let out = '';
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { out += d; stdout += d; });
    child.stderr.on('data', (d) => { out += d; stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out, stdout, stderr }));
  });
}

function folder(files: Record<string, string>) {
  const root = path.join(temp, `p-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(root);
  put(root, files);
  return root;
}
function put(root: string, files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
}

/** A config folder that points at the scratch database. */
function home(databaseUrl = url) {
  const dir = path.join(temp, `home-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ databaseUrl, projects: [] }));
  return dir;
}
const read = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const edit = (dir: string, change: (config: ReturnType<typeof read>) => void) => {
  const config = read(dir);
  change(config);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
};
const snapshot = (root: string) => (fs.readdirSync(root, { recursive: true }) as string[]).sort()
  .filter((name) => fs.statSync(path.join(root, name)).isFile())
  .map((name) => [name, fs.readFileSync(path.join(root, name), 'utf8')]);

const fn = (name: string) => `export function ${name}() {\n  return '${name}';\n}\n`;
// Built at run time so that no key-shaped literal is committed.
const FAKE_KEY = ['sk', 'ant', 'api03', 'a1B2'.repeat(8)].join('-');

const sourceRow = async (name: string) => (await sql`select * from repositories where name = ${name}`)[0];

describe('a local database is required', () => {
  for (const args of [['add', '.'], ['remove', 'x', '--yes'], ['sync'], ['status']]) {
    it(`cortex ${args[0]} refuses a remote host and changes nothing`, async () => {
      const dir = home('postgres://u:secretpass@db.example.com:5432/x');
      const before_ = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
      const run = await cli(dir, args);
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, /databaseUrl.*db\.example\.com.*not this computer/);
      assert.doesNotMatch(run.out, /secretpass/);
      assert.equal(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'), before_);
    });
  }

  const broken = (change: (u: URL) => void) => {
    const changed = new URL(url);
    change(changed);
    return home(changed.href);
  };
  for (const [label, change] of [
    ['a wrong password', (u: URL) => { u.password = 'secretpass'; }],
    ['a database that does not exist', (u: URL) => { u.pathname = '/no_such_database'; }],
  ] as const) {
    it(`points to the config for ${label}`, async () => {
      const dir = broken(change);
      const run = await cli(dir, ['status']);
      assert.equal(run.status, 1, run.out);
      assert.ok(run.out.includes(`check databaseUrl in ${path.join(dir, 'config.json')}`), run.out);
      assert.doesNotMatch(run.out, /docker compose|secretpass/);
    });
  }

  it('says how to start a database that is not there', async () => {
    const run = await cli(home('postgres://u:secretpass@127.0.0.1:1/x'), ['status']);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, /127\.0\.0\.1:1.*docker compose up -d postgres/s);
    assert.doesNotMatch(run.out, /secretpass/);
  });
});

describe('first use', () => {
  it('migrates and creates one user and one workspace when two commands start at once', async () => {
    const [one, two] = [home(), home()];
    const runs = await Promise.all([cli(one, ['status']), cli(two, ['status'])]);
    for (const run of runs) assert.equal(run.status, 0, run.out);
    assert.equal((await cli(one, ['status'])).status, 0);
    for (const table of ['users', 'workspaces', 'workspace_members']) {
      const [{ n }] = await sql`select count(*)::int as n from ${sql(table)}`;
      assert.equal(n, 1, table);
    }
  });

  it('reports a failed migration without its SQL', async () => {
    // Forgetting what was applied makes the first migration run again, and fail.
    const applied = await sql`delete from drizzle.__drizzle_migrations returning hash, created_at`;
    try {
      const run = await cli(home(), ['status']);
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, /already exists/);
      assert.doesNotMatch(run.out, /CREATE |Failed query|docker compose/);
    } finally {
      for (const row of applied) {
        await sql`insert into drizzle.__drizzle_migrations (hash, created_at) values (${row.hash}, ${row.created_at})`;
      }
    }
  });
});

describe('add', () => {
  it('stores the real path, with embeddings off, and says what turning them on sends', async () => {
    const dir = home();
    const root = folder({ 'a.ts': fn('alpha') });
    const name = `add-${randomUUID().slice(0, 8)}`;
    const run = await cli(dir, ['add', path.basename(root), '--name', name, '--include', 'notes/**', '--exclude', 'x/**']);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /1 file/);
    assert.match(run.out, /Embeddings are off[\s\S]*Voyage/);
    assert.deepEqual(read(dir).projects, [{ name, root, include: ['notes/**'], exclude: ['x/**'] }]);
    const row = await sourceRow(name);
    assert.deepEqual([row.kind, row.root_path, row.embed_enabled], ['local', root, false]);
  });

  it('refuses a duplicate name, the same folder twice, a file and a missing folder', async () => {
    const dir = home();
    const root = folder({ 'a.ts': fn('alpha') });
    const name = `dup-${randomUUID().slice(0, 8)}`;
    assert.equal((await cli(dir, ['add', root, '--name', name])).status, 0);
    const config = read(dir);
    const attempts: [string[], RegExp][] = [
      [['add', folder({}), '--name', name], /already a project named/],
      [['add', `${root}${path.sep}.`, '--name', `${name}-b`], /already added/],
      [['add', path.join(root, 'a.ts')], /not a folder/],
      [['add', path.join(temp, 'nowhere')], /does not exist/],
    ];
    for (const [args, message] of attempts) {
      const run = await cli(dir, args);
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, message);
    }
    assert.deepEqual(read(dir), config);
  });
});

describe('add refuses or warns', () => {
  it('a file system root, the home folder, and a folder around the config folder', async () => {
    const dir = home();
    const fakeHome = folder({ 'a.ts': fn('alpha') });
    const config = read(dir);
    for (const [target, message] of [
      [path.parse(temp).root, /a whole drive/],
      [fakeHome, /your home folder/],
      [temp, /holds the config folder/],
      [dir, /holds the config folder/],
    ] as const) {
      const run = await cli(dir, ['add', target, '--name', `no-${randomUUID().slice(0, 8)}`], {
        HOME: fakeHome, USERPROFILE: fakeHome,
      });
      assert.equal(run.status, 1, run.out);
      assert.match(run.out, message);
    }
    assert.deepEqual(read(dir), config);
  });

  it('a name that is still indexed, in any case', async () => {
    const name = `Orphan-${randomUUID().slice(0, 8)}`;
    const dir = home();
    assert.equal((await cli(dir, ['add', folder({ 'a.ts': fn('alpha') }), '--name', name])).status, 0);
    edit(dir, (config) => { config.projects = []; });
    for (const again of [name, name.toLowerCase()]) {
      const run = await cli(dir, ['add', folder({ 'b.ts': fn('beta') }), '--name', again]);
      assert.equal(run.status, 1, run.out);
      assert.ok(run.out.includes(`cortex remove "${name}"`), run.out);
    }
    assert.deepEqual(read(dir).projects, []);
    assert.equal((await cli(dir, ['remove', name, '--yes'])).status, 0);
  });

  it('that a folder without git has no .gitignore rules', async () => {
    const dir = home();
    const files = { 'a.ts': fn('alpha'), '.gitignore': 'private.ts\n', 'private.ts': fn('secretive') };
    const run = await cli(dir, ['add', folder(files), '--name', `plain-${randomUUID().slice(0, 8)}`]);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /not a git repository.*\.gitignore/);
    // What the note warns about: the ignored file is counted.
    assert.match(run.out, /2 files/);

    const repo = folder(files);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const inGit = await cli(dir, ['add', repo, '--name', `git-${randomUUID().slice(0, 8)}`]);
    assert.equal(inGit.status, 0, inGit.out);
    assert.doesNotMatch(inGit.out, /not a git repository/);
    assert.match(inGit.out, /1 file,/);
  });

  it('waits for a moment when the config is being changed', async () => {
    const lock = await t.tryAdvisoryLock('cortex:config');
    assert.ok(lock);
    const released = new Promise<void>((done) => setTimeout(() => done(lock.release()), 4000));
    const run = await cli(home(), ['add', folder({ 'a.ts': fn('alpha') }), '--name', `wait-${randomUUID().slice(0, 8)}`]);
    await released;
    assert.equal(run.status, 0, run.out);
  });
});

/** Runs a sync and resolves once it has sent the given number of requests to Voyage. */
async function holdSync(dir: string, requests: number) {
  fs.rmSync(sent, { force: true });
  const release = path.join(temp, `release-${randomUUID().slice(0, 8)}`);
  let finished = false;
  const run = cli(dir, ['sync'], { RELEASE_FILE: release }).finally(() => { finished = true; });
  const count = () => (fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8').split('\n').length - 1 : 0);
  while (count() < requests) {
    assert.equal(finished, false, 'the sync ended before it sent enough');
    await new Promise((r) => setTimeout(r, 100));
  }
  return { count, finish: () => { fs.writeFileSync(release, ''); return run; } };
}

describe('changes made during a sync', () => {
  // Later tests assert that nothing was sent at all.
  afterEach(() => fs.rmSync(sent, { force: true }));

  it('skips a removed project and honours embeddings turned off', async () => {
    const dir = home();
    const id = randomUUID().slice(0, 8);
    const [first, gone, off] = [`first-${id}`, `gone-${id}`, `off-${id}`];
    for (const [name, word] of [[first, 'aardvark'], [gone, 'gorilla'], [off, 'okapi']]) {
      assert.equal((await cli(dir, ['add', folder({ 'a.ts': fn(word) }), '--name', name])).status, 0);
    }
    edit(dir, (config) => { for (const project of config.projects) project.embed = true; });

    const held = await holdSync(dir, 1);
    const removal = await cli(dir, ['remove', gone, '--yes']);
    edit(dir, (config) => { delete config.projects.find((p: { name: string }) => p.name === off).embed; });
    const run = await held.finish();

    assert.equal(removal.status, 0, removal.out);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, new RegExp(`${gone}: no longer in the config, so it was skipped`));
    const all = fs.readFileSync(sent, 'utf8');
    assert.match(all, /aardvark/);
    assert.doesNotMatch(all, /gorilla|okapi/);
    assert.equal(await sourceRow(gone), undefined);
    assert.equal((await sourceRow(off)).embed_enabled, false);
  });

  it('stops before the next batch when embeddings are turned off', async () => {
    const dir = home();
    const name = `batches-${randomUUID().slice(0, 8)}`;
    const files = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`f${i}.ts`, fn(`batch${i}`)]));
    assert.equal((await cli(dir, ['add', folder(files), '--name', name])).status, 0);
    edit(dir, (config) => { config.projects[0].embed = true; });

    // Three batches of 128 go out at once; the fourth has to ask again.
    const held = await holdSync(dir, 3);
    edit(dir, (config) => { config.projects[0].embed = false; });
    const run = await held.finish();

    assert.equal(held.count(), 3, run.out);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, /embedding failed: Embeddings were turned off/);
  });
});

describe('sync, status and remove', () => {
  const name = `main-${randomUUID().slice(0, 8)}`;
  let dir: string;
  let root: string;

  before(async () => {
    dir = home();
    root = folder({
      'src/a.ts': fn('alpha'),
      'src/b.ts': fn('beta'),
      'key.ts': `export const key = '${FAKE_KEY}';\n`,
      '.env': 'A=1\n',
      'image.png': 'not really\n',
    });
    const run = await cli(dir, ['add', root, '--name', name]);
    assert.equal(run.status, 0, run.out);
  });

  it('prints what changed and how long it took', async () => {
    const first = await cli(dir, ['sync']);
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, new RegExp(`${name}: 2 added, 0 updated, 0 removed, 0 unchanged \\(\\d+\\.\\d s\\)`));

    put(root, { 'src/c.ts': fn('gamma'), 'src/a.ts': fn('alphaChanged') });
    fs.rmSync(path.join(root, 'src/b.ts'));
    const second = await cli(dir, ['sync', name]);
    assert.equal(second.status, 0, second.out);
    assert.match(second.out, /1 added, 1 updated, 1 removed, 0 unchanged/);

    assert.match((await cli(dir, ['sync'])).out, /0 added, 0 updated, 0 removed, 2 unchanged/);
    assert.match((await cli(dir, ['sync', '--full'])).out, /0 added, 2 updated, 0 removed, 0 unchanged/);
  });

  it('sends nothing while embeddings are off, and embeds once the config says so', async () => {
    assert.equal(fs.existsSync(sent), false, 'something was sent with embeddings off');
    edit(dir, (config) => { config.projects[0].embed = true; });
    const run = await cli(dir, ['sync']);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /sent to Voyage/);
    assert.match(fs.readFileSync(sent, 'utf8'), /voyageai\.com.*alphaChanged/);
    assert.equal((await sourceRow(name)).embed_enabled, true);

    edit(dir, (config) => { delete config.projects[0].embed; });
    fs.rmSync(sent);
    put(root, { 'src/d.ts': fn('delta') });
    assert.equal((await cli(dir, ['sync'])).status, 0);
    assert.equal(fs.existsSync(sent), false);
    assert.equal((await sourceRow(name)).embed_enabled, false);
  });

  it('shows counts, age, and skipped files by reason', async () => {
    const run = await cli(dir, ['status']);
    assert.equal(run.status, 0, run.out);
    assert.match(run.out, /3 files, 3 chunks, 1 without a vector/);
    assert.match(run.out, /synced \d+ (s|min) ago/);
    assert.match(run.out, /embeddings off/);
    // .env is a secret name, image.png an unsupported type, key.ts has a key inside.
    assert.match(run.out, /skipped: 3/);
    assert.match(run.out, /unsupported file type \(1\): image\.png/);
    assert.match(run.out, /\(1\): key\.ts/);
    assert.match(run.out, /\(1\): \.env/);
    assert.doesNotMatch(run.out, new RegExp(FAKE_KEY));
  });

  it('--full replaces vectors whose header or project name changed, a normal sync does not look', async () => {
    edit(dir, (config) => { config.projects[0].embed = true; });
    assert.equal((await cli(dir, ['sync'])).status, 0);
    const { id } = await sourceRow(name);
    const hashes = async () =>
      (await sql`select embed_hash from chunks where repository_id = ${id} order by embed_hash`).map((r) => r.embed_hash);
    const current = await hashes();
    // What a vector made under another header or project name looks like.
    await sql`update chunks set embed_hash = 'stale' where repository_id = ${id}`;
    fs.rmSync(sent, { force: true });

    assert.equal((await cli(dir, ['sync'])).status, 0);
    assert.equal(fs.existsSync(sent), false);
    const full = await cli(dir, ['sync', '--full']);

    assert.equal(full.status, 0, full.out);
    assert.match(fs.readFileSync(sent, 'utf8'), new RegExp(`${name} > src/a\\.ts`));
    assert.deepEqual(await hashes(), current);
    fs.rmSync(sent);
    edit(dir, (config) => { delete config.projects[0].embed; });
    assert.equal((await cli(dir, ['sync'])).status, 0);
  });

  it('counts a vector of another model as missing', async () => {
    const { id } = await sourceRow(name);
    const [chunk] = await sql`select id, embed_model from chunks
      where repository_id = ${id} and embedding is not null order by id limit 1`;
    await sql`update chunks set embed_model = 'voyage-code-3' where id = ${chunk.id}`;
    try {
      assert.match((await cli(dir, ['status'])).out, /3 files, 3 chunks, 1 without a vector/);
    } finally {
      await sql`update chunks set embed_model = ${chunk.embed_model} where id = ${chunk.id}`;
    }
  });

  it('keeps going past a failing project and exits with an error', async () => {
    const good = `good-${randomUUID().slice(0, 8)}`;
    const other = folder({ 'g.ts': fn('good') });
    edit(dir, (config) => {
      config.projects.push({ name: 'gone', root: path.join(temp, 'deleted') }, { name: good, root: other });
    });
    const run = await cli(dir, ['sync']);
    assert.equal(run.status, 1, run.out);
    assert.match(run.out, /gone: failed: .*ENOENT/);
    assert.match(run.out, new RegExp(`${good}: 1 added`));
    const status = await cli(dir, ['status']);
    assert.equal(status.status, 0, status.out);
    assert.match(status.out, /last error: .*ENOENT/);
    assert.match(status.out, /never synced/);
    assert.equal((await cli(dir, ['remove', 'gone', '--yes'])).status, 0);
    assert.equal((await cli(dir, ['remove', good, '--yes'])).status, 0);
  });

  it('reports a sync that is already running', async () => {
    const { id } = await sourceRow(name);
    const holder = await t.tryAdvisoryLock(`cortex:sync:${id}`);
    assert.ok(holder);
    try {
      const run = await cli(dir, ['sync', name]);
      assert.match(run.out, /busy: another sync/);
      const removal = await cli(dir, ['remove', name, '--yes']);
      assert.equal(removal.status, 1, removal.out);
      assert.ok(await sourceRow(name));
    } finally {
      await holder.release();
    }
  });

  it('remove leaves no rows, and the folder as it was', async () => {
    const { id, workspace_id: workspaceId } = await sourceRow(name);
    const [{ id: userId }] = await sql`select owner_id as id from workspaces where id = ${workspaceId}`;
    // One row in everything that hangs off a source.
    await sql`insert into ingestion_jobs (repository_id) values (${id})`;
    const [c] = await sql`insert into conversations (repository_id, user_id) values (${id}, ${userId}) returning id`;
    await sql`insert into messages (conversation_id, role, content) values (${c.id}, 'user', 'q')`;
    const [d] = await sql`insert into eval_datasets (repository_id, name) values (${id}, 'd') returning id`;
    const [e] = await sql`insert into eval_examples (dataset_id, question) values (${d.id}, 'q') returning id`;
    const [r] = await sql`insert into eval_runs (dataset_id, name, config) values (${d.id}, 'r', '{}') returning id`;
    await sql`insert into eval_results (run_id, example_id) values (${r.id}, ${e.id})`;
    const pack = (sources: string[]) => t.db.insert(t.contextPacks).values({
      workspaceId, strategy: 'reuse', task: 't', scope: { sourceIds: sources }, config: {},
      items: [], excluded: [], tokens: 0, latencyMs: 0,
    });
    await pack([id]);
    await pack([randomUUID()]);
    const files = snapshot(root);
    const config = read(dir);

    // The test process has no terminal.
    const refused = await cli(dir, ['remove', name]);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /3 indexed files, 1 conversation, 1 evaluation dataset, 1 evaluation run, 1 context pack/);
    assert.match(refused.out, /Run again with --yes/);
    assert.deepEqual(read(dir), config);
    assert.equal((await sourceRow(name)).id, id);

    // A save that fails must leave the rows: the entry is still there to be indexed.
    const unsaved = await cli(dir, ['remove', name, '--yes'], { FAIL_SAVE: '1' });
    assert.equal(unsaved.status, 1, unsaved.out);
    assert.match(unsaved.out, /the disk is full/);
    assert.deepEqual(read(dir), config);
    assert.equal((await sourceRow(name)).id, id);

    // Deleting needs the sync lock of the source. The first delete that has it is refused
    // (a sequence does not roll back), which must leave only a row to delete.
    await sql.unsafe(`
      create sequence delete_attempts;
      create function check_delete() returns trigger language plpgsql as $$
      declare key bigint := hashtextextended('cortex:sync:' || old.id, 0);
      begin
        if not exists (select 1 from pg_locks l join pg_database d on d.oid = l.database
          where d.datname = current_database() and l.locktype = 'advisory' and l.granted and l.objsubid = 1
            and ((l.classid::bigint << 32) | l.objid::bigint) = key) then
          raise exception 'deleted without the sync lock';
        end if;
        if nextval('delete_attempts') = 1 then raise exception 'the delete was refused'; end if;
        return old;
      end $$;
      create trigger check_delete before delete on repositories for each row execute function check_delete();
    `);
    const half = await cli(dir, ['remove', name, '--yes']);
    assert.equal(half.status, 1, half.out);
    assert.match(half.out, /the delete was refused/);
    assert.doesNotMatch(half.out, /Failed query/);
    assert.deepEqual(read(dir).projects, []);
    assert.ok((await cli(dir, ['status'])).out.includes(`cortex remove "${name}"`));

    const run = await cli(dir, ['remove', name, '--yes']);
    assert.equal(run.status, 0, run.out);

    for (const table of ['repositories', 'documents', 'chunks', 'ingestion_jobs', 'conversations', 'eval_datasets']) {
      const column = table === 'repositories' ? 'id' : 'repository_id';
      const [{ n }] = await sql`select count(*)::int as n from ${sql(table)} where ${sql(column)} = ${id}`;
      assert.equal(n, 0, table);
    }
    for (const [table, column, value] of [
      ['messages', 'conversation_id', c.id], ['eval_examples', 'dataset_id', d.id],
      ['eval_runs', 'dataset_id', d.id], ['eval_results', 'run_id', r.id],
    ]) {
      const [{ n }] = await sql`select count(*)::int as n from ${sql(table)} where ${sql(column)} = ${value}`;
      assert.equal(n, 0, table);
    }
    const [{ n }] = await sql`select count(*)::int as n from context_packs where scope::text like ${`%${id}%`}`;
    assert.equal(n, 0);
    const [{ kept }] = await sql`select count(*)::int as kept from context_packs where workspace_id = ${workspaceId}`;
    assert.ok(kept >= 1, 'a pack of another source was deleted');
    assert.deepEqual(read(dir).projects, []);
    assert.deepEqual(snapshot(root), files);
    assert.equal((await cli(dir, ['remove', name, '--yes'])).status, 1);
  });
});

describe('pack, why and verdict', () => {
  const name = `pack-${randomUUID().slice(0, 8)}`;
  let dir: string;
  const content = `// throttle lantern requests with zebrafinch\nexport function alpha() {\n  return 'marmalade';\n}\n`;

  before(async () => {
    dir = home();
    assert.equal((await cli(dir, ['add', folder({ 'src/a.ts': content }), '--name', name])).status, 0);
    assert.equal((await cli(dir, ['sync'])).status, 0);
    fs.rmSync(sent, { force: true });
  });

  // Without a key retrieval warns, and that warning must not reach stdout.
  const pack = (args: string[]) => cli(dir, ['pack', ...args], { VOYAGE_API_KEY: '' });

  it('prints the pack and nothing else on stdout', async () => {
    const run = await pack(['throttle lantern requests']);
    assert.equal(run.status, 0, run.out);
    assert.match(run.stdout, /^Context for: throttle lantern requests\n/);
    assert.match(run.stdout, /zebrafinch[\s\S]*\npack: [0-9a-f-]{36}\n$/);
    assert.doesNotMatch(run.stdout, /VOYAGE_API_KEY|WARN/);
    assert.equal(fs.existsSync(sent), false, 'something was sent with embeddings off');

    const id = /pack: (\S+)/.exec(run.stdout)![1];
    const why = await cli(dir, ['why', id.slice(0, 8)]);
    assert.equal(why.status, 0, why.out);
    assert.match(why.out, new RegExp(`Included \\(1\\)[\\s\\S]*${name}: src/a\\.ts:1-4[\\s\\S]*Excluded \\(0\\)`));
    assert.doesNotMatch(why.out, /marmalade|zebrafinch/);

    const good = await cli(dir, ['verdict', id.slice(0, 8), 'good']);
    assert.equal(good.status, 0, good.out);
    assert.equal((await sql`select verdict from context_packs where id = ${id}`)[0].verdict, 'good');
    assert.equal((await cli(dir, ['verdict', id, 'maybe'])).status, 1);
    for (const command of [['why', 'ffffffff'], ['verdict', 'ffffffff', 'bad']]) {
      const unknown = await cli(dir, command);
      assert.equal(unknown.status, 1, unknown.out);
      assert.match(unknown.out, /No pack/);
    }

    const removal = await cli(dir, ['remove', name]);
    assert.match(removal.out, /context pack/);
  });

  it('leaves out what the config no longer allows, before the next sync', async () => {
    const other = `narrowed-${randomUUID().slice(0, 8)}`;
    const otherDir = home();
    const root = folder({ 'open.ts': '// ocelot spotted\n', 'private/plan.ts': '// ocelot classifiedword\n' });
    assert.equal((await cli(otherDir, ['add', root, '--name', other])).status, 0);
    assert.equal((await cli(otherDir, ['sync'])).status, 0);
    const run = () => cli(otherDir, ['pack', 'ocelot'], { VOYAGE_API_KEY: '' });

    edit(otherDir, (config) => { config.projects[0].exclude = ['private']; });
    const narrowed = await run();
    assert.match(narrowed.stdout, /spotted/);
    assert.doesNotMatch(narrowed.stdout, /classifiedword|plan\.ts/);

    edit(otherDir, (config) => { config.projects[0].root = path.join(temp, 'no-such-folder'); });
    const moved = await run();
    assert.equal(moved.status, 0, moved.out);
    assert.match(moved.stdout, new RegExp(`project "${other}" changed`));
    assert.doesNotMatch(moved.stdout, /spotted|classifiedword|open\.ts/);
    assert.equal((await cli(otherDir, ['remove', other, '--yes'])).status, 0);
  });

  it('gives JSON, exits 0 with nothing relevant, and names the projects it knows', async () => {
    const json = await pack(['xylophone', '--json', '--budget', '2000', '--strategy', 'reuse', '--project', name]);
    assert.equal(json.status, 0, json.out);
    const parsed = JSON.parse(json.stdout);
    assert.match(parsed.text, /Nothing relevant found/);
    assert.deepEqual([parsed.budgetTokens, parsed.costUsd, parsed.items], [2000, 0, []]);

    const unknown = await pack(['lantern', '--project', 'nope']);
    assert.equal(unknown.status, 1, unknown.out);
    assert.equal(unknown.stdout, '');
    assert.ok(unknown.stderr.includes('No project named "nope"') && unknown.stderr.includes(name), unknown.stderr);
  });

  it('warns on stderr when the pack cannot be logged', async () => {
    await sql`alter table context_packs rename to context_packs_away`;
    try {
      const run = await pack(['throttle lantern requests']);
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /zebrafinch/);
      assert.doesNotMatch(run.stdout, /pack:|not logged/);
      assert.match(run.stderr, /not logged/);
      assert.doesNotMatch(run.stderr, /zebrafinch|insert into/);
    } finally {
      await sql`alter table context_packs_away rename to context_packs`;
    }
  });

  it('shows control characters of a file on a terminal, and passes them on when piped', async () => {
    const odd = `odd-${randomUUID().slice(0, 8)}`;
    const oddDir = home();
    const text = '// periscope \u001b[2J\u0007\u009b\r overwritten\r\n\tif (a < b) return; // \u202e\r\n';
    assert.equal((await cli(oddDir, ['add', folder({ 'o.ts': text }), '--name', odd])).status, 0);
    assert.equal((await cli(oddDir, ['sync'])).status, 0);
    const args = ['pack', 'periscope overwritten'];

    const terminal = await cli(oddDir, args, { VOYAGE_API_KEY: '', FAKE_TTY: '1' });
    assert.equal(terminal.status, 0, terminal.out);
    assert.doesNotMatch(terminal.stdout, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/);
    assert.match(terminal.stdout, /periscope \\u001b\[2J\\u0007\\u009b\\u000d overwritten/);
    assert.match(terminal.stdout, /\tif \(a < b\) return;/);
    assert.match(terminal.stdout, /\n<source>\r?\n/);

    const piped = await cli(oddDir, args, { VOYAGE_API_KEY: '' });
    assert.ok(piped.stdout.includes('periscope \u001b[2J\u0007\u009b\r overwritten'), piped.stdout);
    const json = await cli(oddDir, [...args, '--json'], { VOYAGE_API_KEY: '', FAKE_TTY: '1' });
    // Escaped for the terminal, and still the same JSON.
    assert.doesNotMatch(json.stdout.trimEnd(), /[\u0000-\u001f\u007f-\u009f\u202e]/);
    assert.ok(JSON.parse(json.stdout).text.includes('\u001b[2J\u0007\u009b\r overwritten'), json.stdout);
    assert.ok(JSON.parse(json.stdout).text.includes('\u202e'), json.stdout);
    const pipedJson = await cli(oddDir, [...args, '--json'], { VOYAGE_API_KEY: '' });
    assert.ok(pipedJson.stdout.includes('\u009b') && pipedJson.stdout.includes('\u202e'), pipedJson.stdout);
    assert.equal((await cli(oddDir, ['remove', odd, '--yes'])).status, 0);
  });

  it('says in its help how to keep stdout to the pack', async () => {
    assert.match((await cli(dir, ['pack', '--help'])).stdout, /pnpm -s cortex pack/);
  });

  it('remove also deletes a pack that is logged while it runs', async () => {
    const late = `late-${randomUUID().slice(0, 8)}`;
    const lateDir = home();
    assert.equal((await cli(lateDir, ['add', folder({ 'a.ts': fn('alpha') }), '--name', late])).status, 0);
    const { id, workspace_id: workspaceId } = await sourceRow(late);

    // What a log write holds while it inserts.
    const writer = await sql.reserve();
    try {
      await writer`begin`;
      await writer`select 1 from repositories where id = ${id} for share`;
      let finished = false;
      const removal = cli(lateDir, ['remove', late, '--yes']).finally(() => { finished = true; });
      for (;;) {
        const [{ n }] = await sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`;
        if (n > 0) break;
        assert.equal(finished, false, 'remove did not wait for the log write');
        await new Promise((r) => setTimeout(r, 50));
      }
      await writer`insert into context_packs (workspace_id, strategy, task, scope, config, items, excluded, tokens, latency_ms)
        values (${workspaceId}, 'reuse', 'late', ${JSON.stringify({ sourceIds: [id] })}::jsonb, '{}', '[]', '[]', 0, 0)`;
      await writer`commit`;
      const run = await removal;
      assert.equal(run.status, 0, run.out);
    } finally {
      await writer`rollback`;
      writer.release();
    }
    const [{ n }] = await sql`select count(*)::int as n from context_packs where scope::text like ${`%${id}%`}`;
    assert.equal(n, 0);
  });

  it('remove deletes the packs that were made', async () => {
    assert.equal((await cli(dir, ['remove', name, '--yes'])).status, 0);
    const [{ n }] = await sql`select count(*)::int as n from context_packs where task in ('xylophone', 'throttle lantern requests')`;
    assert.equal(n, 0);
  });
});
