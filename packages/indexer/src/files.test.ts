import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { listFiles, walkFiles } from './index';
import { globMatcher } from './glob';

// Built at run time so that no key-shaped literal is committed.
const FAKE_KEY = ['sk', 'ant', 'api03', 'a1B2'.repeat(8)].join('-');

// git's words for a .git that leads nowhere: the first before, the second in newer versions.
const BROKEN_GIT = /fatal: (not a git repository|gitfile does not point to a valid repository)/;

async function tree(t: TestContext, files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-files-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

function git(cwd: string, ...args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

// Junctions need no privileges on Windows; elsewhere the type argument is ignored.
const linkDir = (target: string, at: string) => fs.symlink(target, at, 'junction');

const paths = (list: { relativePath: string }[]) => list.map((f) => f.relativePath).sort();
const skips = (list: { path: string; reason: string }[]) =>
  Object.fromEntries(list.map((s) => [s.path, s.reason]));

test('lists what git would, without secrets, lock files, binaries or large files', async (t) => {
  const dir = await tree(t, {
    '.gitignore': 'notes/\nignored.md\n',
    'src/a.ts': 'export const a = 1;\n',
    'untracked.txt': 'plain text\n',
    '.claude/rules/x.md': '# tracked dot-folder\n',
    'config.ts': `const key = '${FAKE_KEY}';\n`,
    '.env.local': 'A=1\n',
    'deploy.pem': 'x\n',
    'ignored.md': '# ignored\n',
    'notes/plan.md': '# ignored note\n',
    'notes/deep/.hidden.md': '# ignored hidden note\n',
    'notes/key.md': `key: ${FAKE_KEY}\n`,
    'pnpm-lock.yaml': 'a: 1\n',
    'big.md': 'a'.repeat(1024 * 1024 + 1),
    'bin.ts': 'a\0b',
    'gone.ts': 'export const gone = 1;\n',
  });
  git(dir, 'init', '-q');
  git(dir, 'add', 'src', '.claude', '.gitignore', 'gone.ts');
  await fs.rm(path.join(dir, 'gone.ts'));

  const plain = await listFiles(dir);
  assert.deepEqual(paths(plain.files), ['.claude/rules/x.md', 'src/a.ts', 'untracked.txt']);
  assert.deepEqual(skips(plain.skipped), {
    '.env.local': 'secret file name',
    '.gitignore': 'unsupported file type',
    'big.md': 'larger than 1 MB',
    'bin.ts': 'binary',
    'config.ts': 'contains an Anthropic API key',
    'deploy.pem': 'secret file name',
    'pnpm-lock.yaml': 'lock file',
  });
  assert.ok(!JSON.stringify(plain.skipped).includes(FAKE_KEY));

  const withNotes = await listFiles(dir, { include: ['notes/**'], exclude: ['src/**'] });
  assert.deepEqual(paths(withNotes.files), [
    '.claude/rules/x.md',
    'notes/deep/.hidden.md',
    'notes/plan.md',
    'untracked.txt',
  ]);
  assert.equal(skips(withNotes.skipped)['notes/key.md'], 'contains an Anthropic API key');
  assert.equal(skips(withNotes.skipped)['src/a.ts'], 'excluded');

  const both = await listFiles(dir, { include: ['notes/**'], exclude: ['notes'] });
  assert.ok(!paths(both.files).some((p) => p.startsWith('notes/')));
});

test('a subfolder of a repository lists only itself, relative to itself', async (t) => {
  const dir = await tree(t, {
    '.gitignore': '*.log.md\n',
    'top.md': '# top\n',
    'sub/inner.md': '# inner\n',
    'sub/run.log.md': '# ignored from above\n',
  });
  git(dir, 'init', '-q');

  const { files } = await listFiles(path.join(dir, 'sub'));
  assert.deepEqual(paths(files), ['inner.md']);
});

for (const useGit of [true, false]) {
  test(`does not follow a link that leaves the root (${useGit ? 'git' : 'walker'})`, async (t) => {
    const outside = await tree(t, { 'secret-plans.md': '# outside\n' });
    const dir = await tree(t, { 'a.md': '# a\n' });
    await linkDir(outside, path.join(dir, 'escape'));
    if (useGit) git(dir, 'init', '-q');

    for (const options of [{}, { include: ['escape/**'] }]) {
      const { files } = await listFiles(dir, options);
      assert.deepEqual(paths(files), ['a.md']);
    }
  });
}

test('without git the walker applies the same filters', async (t) => {
  const dir = await tree(t, {
    'src/a.ts': 'export const a = 1;\n',
    'config.ts': `const key = '${FAKE_KEY}';\n`,
    '.env': 'A=1\n',
    'dist/out.md': '# built\n',
    '.claude/x.md': '# dot folder\n',
  });

  const plain = await listFiles(dir);
  assert.deepEqual(paths(plain.files), ['src/a.ts']);
  assert.equal(skips(plain.skipped)['.env'], 'secret file name');
  assert.equal(skips(plain.skipped)['config.ts'], 'contains an Anthropic API key');
  assert.deepEqual(paths(await walkFiles(dir)), ['src/a.ts']);

  const included = await listFiles(dir, { include: ['dist/**', '.claude/*.md', '.env'] });
  assert.deepEqual(paths(included.files), ['.claude/x.md', 'dist/out.md', 'src/a.ts']);
  assert.equal(skips(included.skipped)['.env'], 'secret file name');
});

test('an empty include glob adds nothing', async (t) => {
  const dir = await tree(t, { '.gitignore': 'private.md\n', 'a.md': '# a\n', 'private.md': '# private\n' });
  git(dir, 'init', '-q');

  const { files } = await listFiles(dir, { include: ['', '  ', './'] });
  assert.deepEqual(paths(files), ['a.md']);
});

test('a broken .git is an error, not a folder without git', async (t) => {
  const dir = await tree(t, {
    '.git': 'gitdir: ./missing\n',
    '.gitignore': 'private.md\n',
    'private.md': '# private\n',
    'sub/a.md': '# a\n',
  });

  await assert.rejects(listFiles(dir), BROKEN_GIT);
  await assert.rejects(listFiles(path.join(dir, 'sub')), BROKEN_GIT);
});

test('exclude ignores case on Windows, as its file system does', async (t) => {
  const dir = await tree(t, { 'Private/a.md': '# a\n', 'b.md': '# b\n' });

  const { files } = await listFiles(dir, { exclude: ['private/**'] });
  assert.deepEqual(paths(files), process.platform === 'win32' ? ['b.md'] : ['Private/a.md', 'b.md']);
});

test('globs: *, ?, ** and whole folders', () => {
  const match = (glob: string, file: string) => globMatcher(glob)(file);
  assert.ok(match('notes/**', 'notes/a/.b.md'));
  assert.ok(match('**/*.md', 'a.md'));
  assert.ok(match('**/*.md', 'x/y/a.md'));
  assert.ok(match('fixtures', 'fixtures/a.ts'));
  assert.ok(match('a?.ts', 'ab.ts'));
  assert.ok(match('app/[id]/*.ts', 'app/[id]/page.ts'));
  assert.ok(!match('*.md', 'x/a.md'));
  assert.ok(!match('notes/**', 'notes.md'));
  assert.ok(!match('a.ts', 'abts'));
});

// What the matcher replaced: the same meaning, but a regular expression can backtrack for ever.
const reference = (glob: string, flags: string) => new RegExp(`^${glob.replace(/\*\*\/|\*\*|\*|\?|[.+^${}()|[\]]/g, (token) =>
  token === '**/' ? '(?:.*/)?' : token === '**' ? '.*' : token === '*' ? '[^/]*' : token === '?' ? '[^/]' : `\\${token}`)}(?:/|$)`, flags);

test('globs match what the regular expression they replaced matched', () => {
  let seed = 1;
  const pick = <T,>(from: readonly T[]) => from[(seed = (seed * 48_271) % 2_147_483_647) % from.length];
  const word = (from: readonly string[], most: number) => Array.from({ length: pick([...Array(most).keys()]) + 1 }, () => pick(from)).join('');
  for (let i = 0; i < 20_000; i++) {
    const glob = word(['a', 'b', 'A', '/', '*', '**', '**/', '?', '.', '[', 'é'], 7).replace(/^(\.\/)+|\/+$/g, '') || 'a';
    const file = word(['a', 'b', 'A', '/', '.', '[', 'É'], 9);
    for (const ignoreCase of [false, true]) {
      assert.equal(globMatcher(glob, { ignoreCase })(file), reference(glob, ignoreCase ? 'i' : '').test(file),
        `${glob} on ${file}, ignoreCase ${ignoreCase}`);
    }
  }
});

test('a glob with many wildcards answers in bounded time', { timeout: 20_000 }, () => {
  const started = Date.now();
  for (const glob of [`${'*'.repeat(40)}Q`, '*a*a*a*a*a*a*a*ab', `${'**/'.repeat(30)}Q`, '*a'.repeat(100)]) {
    const match = globMatcher(glob);
    for (let i = 0; i < 100; i++) assert.equal(match(`${'a/'.repeat(20)}${'a'.repeat(160)}${i}`), false);
  }
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});

test('a git listing that does not end is stopped', async (t) => {
  const dir = await tree(t, { 'a.md': '# a\n' });
  git(dir, 'init', '-q');
  // git runs this while it lists, so the listing hangs for as long as it sleeps.
  git(dir, 'config', 'core.fsmonitor', 'sleep 15; :');

  const started = Date.now();
  await assert.rejects(listFiles(dir, { gitTimeoutMs: 1000 }), /git did not finish listing within 1000 ms/);
  assert.ok(Date.now() - started < 10_000);
});

test('lists SQL files, without the ones that hold a secret', async (t) => {
  const dir = await tree(t, {
    'db/0001_init.sql': '-- why\nCREATE TABLE a (id int);\n',
    'db/seed.SQL': `INSERT INTO keys VALUES ('${FAKE_KEY}');\n`,
  });

  const { files, skipped } = await listFiles(dir);
  assert.deepEqual(files.map((f) => [f.relativePath, f.fileType]), [['db/0001_init.sql', 'code']]);
  assert.deepEqual(skips(skipped), { 'db/seed.SQL': 'contains an Anthropic API key' });
});
