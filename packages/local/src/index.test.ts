// What `exclude` allows of an index, against real folders.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { allowedFiles } from './index';

test('exclude: a link does not give an excluded file another name', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-local-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'private/deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'open'));
  for (const file of ['private/a.md', 'private/deep/b.md', 'open/c.md']) fs.writeFileSync(path.join(root, file), 'x');
  // A junction on Windows, which needs no right that a link to a file does.
  fs.symlinkSync(path.join(root, 'private'), path.join(root, 'alias'), 'junction');
  fs.symlinkSync(path.join(root, 'private/deep'), path.join(root, 'open/inner'), 'junction');
  fs.symlinkSync(path.join(root, 'open'), path.join(root, 'fine'), 'junction');
  const names = ['alias/a.md', 'alias/deep/b.md', 'open/inner/b.md', 'open/c.md', 'fine/c.md', 'gone/d.md'];
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'private/a.md'), path.join(root, 'open/a.md'), 'file');
    assert.equal(allowedFiles({ name: 'p', root, exclude: ['private/**'] })!('open/a.md'), false);
  }

  const allowed = allowedFiles({ name: 'p', root, exclude: ['private/**'] })!;

  assert.deepEqual(names.filter(allowed), ['open/c.md', 'fine/c.md', 'gone/d.md']);
});

test('exclude: what was found out about a file is kept only for one sync and one exclude', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-local-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['private/a.md', 'docs/a.md']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'x');
  }
  const project = { name: 'p', root, exclude: ['private/**'] };
  const first = new Date(1);
  assert.equal(allowedFiles(project, first)!('docs/a.md'), true);

  assert.equal(allowedFiles({ ...project, exclude: ['docs/**'] }, first)!('docs/a.md'), false);
  assert.equal(allowedFiles(project, first)!('docs/a.md'), true);
  // The folder is now a link to the excluded one, and a sync has run since.
  fs.rmSync(path.join(root, 'docs'), { recursive: true });
  fs.symlinkSync(path.join(root, 'private'), path.join(root, 'docs'), 'junction');
  assert.equal(allowedFiles(project, new Date(2))!('docs/a.md'), false);
});
