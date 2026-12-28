import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ancestorKeys, buildTree, filterFiles, folderKeys, treeKey, visibleRows, type TreeRow } from './file-tree';

const files = (...paths: string[]) => paths.map((path) => ({ path, chunks: 1 }));
const sample = buildTree(files('README.md', 'src/b.ts', 'src/a10.ts', 'src/a2.ts', 'src/router/match.ts', 'docs/My Notes #1?.md'));
const names = (rows: TreeRow[]) => rows.map((r) => `${r.level}:${r.node.name}`);

describe('buildTree', () => {
  it('puts folders before files and sorts names with numbers in order', () => {
    assert.deepEqual(names(visibleRows(sample, new Set(folderKeys(sample)))), [
      '1:docs', '2:My Notes #1?.md', '1:src', '2:router', '3:match.ts', '2:a2.ts', '2:a10.ts', '2:b.ts', '1:README.md',
    ]);
  });

  it('keeps each file path as given, and tells a folder from a file of the same path', () => {
    const tree = buildTree(files('a', 'a/b'));
    assert.deepEqual(visibleRows(tree, new Set(['a/'])).map((r) => r.node.key), ['a/', 'a/b', 'a']);
  });

  it('accepts names that are object properties', () => {
    const tree = buildTree(files('constructor/__proto__', 'toString'));
    assert.deepEqual(names(visibleRows(tree, new Set(folderKeys(tree)))), ['1:constructor', '2:__proto__', '1:toString']);
  });

  it('is empty for no files', () => {
    assert.deepEqual(visibleRows(buildTree([]), new Set()), []);
  });
});

describe('visibleRows', () => {
  it('shows only what is inside open folders, with position among siblings', () => {
    const rows = visibleRows(sample, new Set(['src/']));
    assert.deepEqual(names(rows), ['1:docs', '1:src', '2:router', '2:a2.ts', '2:a10.ts', '2:b.ts', '1:README.md']);
    assert.deepEqual(rows.map((r) => [r.posinset, r.setsize])[2], [1, 4]);
    assert.deepEqual([rows[0].expanded, rows[1].expanded, rows[3].expanded], [false, true, undefined]);
    assert.equal(rows[2].parent, 'src/');
    assert.equal(rows[0].parent, null);
  });
});

it('ancestorKeys lists the folders above a file', () => {
  assert.deepEqual(ancestorKeys('src/router/match.ts'), ['src/', 'src/router/']);
  assert.deepEqual(ancestorKeys('README.md'), []);
});

describe('filterFiles', () => {
  const all = files('src/match.ts', 'match/other.ts', 'src/My Notes.md');
  it('matches the file name, ignoring case', () => {
    assert.deepEqual(filterFiles(all, 'MATCH').map((f) => f.path), ['src/match.ts']);
    assert.deepEqual(filterFiles(all, 'my notes').map((f) => f.path), ['src/My Notes.md']);
  });
  it('matches the whole path when the query has a slash', () => {
    assert.deepEqual(filterFiles(all, 'match/').map((f) => f.path), ['match/other.ts']);
  });
  it('keeps everything for a blank query', () => {
    assert.equal(filterFiles(all, '  ').length, 3);
  });
});

describe('treeKey', () => {
  // docs(closed), src(open), router(closed), a2, a10, b, README.md
  const rows = visibleRows(sample, new Set(['src/']));
  const at = (name: string) => rows.findIndex((r) => r.node.name === name);
  const press = (name: string, key: string) => treeKey(rows, at(name), key);

  it('moves up and down and stops at the ends', () => {
    assert.deepEqual(press('docs', 'ArrowDown'), { type: 'focus', key: 'src/' });
    assert.deepEqual(press('docs', 'ArrowUp'), { type: 'focus', key: 'docs/' });
    assert.deepEqual(press('README.md', 'ArrowDown'), { type: 'focus', key: 'README.md' });
  });
  it('jumps with Home and End', () => {
    assert.deepEqual(press('a10.ts', 'Home'), { type: 'focus', key: 'docs/' });
    assert.deepEqual(press('docs', 'End'), { type: 'focus', key: 'README.md' });
  });
  it('opens, enters, closes and leaves folders', () => {
    assert.deepEqual(press('docs', 'ArrowRight'), { type: 'toggle', key: 'docs/' });
    assert.deepEqual(press('src', 'ArrowRight'), { type: 'focus', key: 'src/router/' });
    assert.deepEqual(press('src', 'ArrowLeft'), { type: 'toggle', key: 'src/' });
    assert.deepEqual(press('router', 'ArrowLeft'), { type: 'focus', key: 'src/' });
    assert.deepEqual(press('a2.ts', 'ArrowLeft'), { type: 'focus', key: 'src/' });
    assert.equal(press('a2.ts', 'ArrowRight'), null);
    assert.equal(press('docs', 'ArrowLeft'), null);
  });
  it('activates a file or a folder with Enter and Space', () => {
    assert.deepEqual(press('a2.ts', 'Enter'), { type: 'open', key: 'src/a2.ts' });
    assert.deepEqual(press('src', ' '), { type: 'toggle', key: 'src/' });
  });
  it('goes to the next name that starts with a typed letter, wrapping around', () => {
    assert.deepEqual(press('a2.ts', 'a'), { type: 'focus', key: 'src/a10.ts' });
    assert.deepEqual(press('a10.ts', 'A'), { type: 'focus', key: 'src/a2.ts' });
    assert.equal(press('docs', 'z'), null);
  });
  it('leaves other keys to the browser', () => {
    assert.equal(press('docs', 'Tab'), null);
    assert.equal(press('docs', 'F5'), null);
  });
});
