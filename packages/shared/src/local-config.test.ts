// The config file of local mode. Every test uses its own temporary folder.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { configPath, loadConfig, localDatabaseUrl, saveConfig, DEFAULT_DATABASE_URL } from './local-config';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-config-'));
  process.env.CORTEX_CONFIG_DIR = dir;
});
afterEach(() => {
  delete process.env.CORTEX_CONFIG_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

const root = path.join(os.tmpdir(), 'some-project');
const project = { name: 'one', root };
const write = (value: unknown) => fs.writeFileSync(configPath(), typeof value === 'string' ? value : JSON.stringify(value));

describe('loadConfig', () => {
  it('lives in the folder of CORTEX_CONFIG_DIR', () => {
    assert.equal(configPath(), path.join(dir, 'config.json'));
  });

  it('is empty when there is no file, and writes none', () => {
    assert.deepEqual(loadConfig(), { projects: [] });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('reads a valid file, with or without a byte order mark', () => {
    const config = { databaseUrl: DEFAULT_DATABASE_URL, projects: [{ ...project, embed: true, include: ['notes/**'], exclude: ['x/**'] }] };
    write(config);
    assert.deepEqual(loadConfig(), config);
    write(`\uFEFF${JSON.stringify(config)}`);
    assert.deepEqual(loadConfig(), config);
  });

  const invalid: [string, unknown, RegExp][] = [
    ['broken JSON', '{ "projects": [', /config\.json is not valid JSON/],
    ['a list at the top', [], /must be an object/],
    ['an unknown field', { projects: [], projcts: [] }, /projcts/],
    ['no projects list', { projects: {} }, /projects/],
    ['a project without a name', { projects: [{ root }] }, /projects\[0\]\.name/],
    ['a relative root', { projects: [{ name: 'one', root: 'code/one' }] }, /projects\[0\]\.root/],
    ['embed as text', { projects: [{ ...project, embed: 'false' }] }, /projects\[0\]\.embed/],
    ['a mistyped option', { projects: [{ ...project, exlude: ['a'] }] }, /projects\[0\]\.exlude/],
    ['include as text', { projects: [{ ...project, include: 'a' }] }, /projects\[0\]\.include/],
    ['an empty exclude', { projects: [{ ...project, exclude: [''] }] }, /projects\[0\]\.exclude/],
    ['two projects with one name', { projects: [project, { name: 'One', root: `${root}-2` }] }, /projects\[1\]\.name/],
    ['a remote database', { databaseUrl: 'postgres://u:p@db.example.com/x', projects: [] }, /databaseUrl/],
  ];
  for (const [label, value, message] of invalid) {
    it(`names the field for ${label}`, () => {
      write(value);
      assert.throws(() => loadConfig(), message);
    });
  }
});

describe('saveConfig', () => {
  it('creates the folder and leaves only the file', () => {
    process.env.CORTEX_CONFIG_DIR = path.join(dir, 'nested');
    saveConfig({ projects: [project] });
    assert.deepEqual(loadConfig(), { projects: [project] });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'nested')), ['config.json']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(configPath()).mode & 0o777, 0o600);
  });

  it('replaces the file instead of writing into it', () => {
    saveConfig({ projects: [project] });
    // A second name for the old file: writing in place would change it too.
    const old = path.join(dir, 'old.json');
    fs.linkSync(configPath(), old);
    saveConfig({ projects: [] });
    assert.deepEqual(JSON.parse(fs.readFileSync(old, 'utf8')), { projects: [project] });
    assert.deepEqual(loadConfig(), { projects: [] });
  });

  it('writes through a symbolic link instead of replacing it', (t) => {
    // The file a link points to may not exist yet.
    for (const [name, before] of [['target.json', '{"projects":[]}'], ['missing.json', undefined]] as const) {
      const target = path.join(dir, name);
      if (before) fs.writeFileSync(target, before);
      fs.rmSync(configPath(), { force: true });
      try {
        fs.symlinkSync(target, configPath(), 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') return t.skip('this system does not allow creating links');
        throw err;
      }
      saveConfig({ projects: [project] });
      assert.ok(fs.lstatSync(configPath()).isSymbolicLink(), name);
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { projects: [project] });
    }
  });

  it('writes nothing for an invalid config', () => {
    saveConfig({ projects: [project] });
    assert.throws(() => saveConfig({ projects: [project, project] }), /projects\[1\]\.name/);
    assert.deepEqual(loadConfig(), { projects: [project] });
    assert.deepEqual(fs.readdirSync(dir), ['config.json']);
  });

  it('leaves no temporary file when the file cannot be replaced', () => {
    fs.mkdirSync(configPath());
    assert.throws(() => saveConfig({ projects: [] }));
    assert.deepEqual(fs.readdirSync(dir), ['config.json']);
  });
});

describe('localDatabaseUrl', () => {
  it('keeps a loopback address', () => {
    assert.equal(localDatabaseUrl(DEFAULT_DATABASE_URL), DEFAULT_DATABASE_URL);
    assert.equal(new URL(DEFAULT_DATABASE_URL).host, '127.0.0.1:5433');
    assert.equal(
      localDatabaseUrl('postgres://cortex:p%40ss@localhost/my_db'),
      'postgresql://cortex:p%40ss@localhost:5432/my_db',
    );
  });

  const refused = [
    'postgres://u:p@db.example.com:5432/x',
    'postgres://u:p@localhost.example.com/x',
    'postgres://u:p@127.0.0.1.example.com/x',
    // The part before @ is a user name, not a host.
    'postgres://localhost@db.example.com/x',
    'postgres://127.0.0.1:5433@db.example.com/x',
    'postgres://u:p@db.example.com@127.0.0.1/x',
    'postgres://u:p@127.0.0.1,db.example.com/x',
    'postgres://u:p@db.example.com,127.0.0.1/x',
    'postgres://u:p@127.0.0.1/x?host=db.example.com',
    'postgres://u:p@127.0.0.1/x?sslmode=require',
    'postgres://u:p@127.0.0.1/x#@db.example.com',
    'postgres://u:p@[2001:db8::1]:5432/x',
    'postgres://u:p@[::1]:5432/x',
    'postgres://u:p@[::ffff:127.0.0.1]/x',
    'postgres://u:p@0.0.0.0/x',
    'postgres:///x',
    'postgres://u:p@127.0.0.1',
    'postgres://u:p@127.0.0.1/a/b',
    'mysql://u:p@127.0.0.1/x',
    'host=127.0.0.1 dbname=x',
    '',
  ];
  for (const url of refused) {
    it(`refuses ${url || 'an empty string'}`, () => {
      assert.throws(() => localDatabaseUrl(url), (err: Error) => {
        assert.match(err.message, /databaseUrl/);
        // A password must not reach the terminal.
        assert.doesNotMatch(err.message, /u:p@/);
        return true;
      });
    });
  }
});
