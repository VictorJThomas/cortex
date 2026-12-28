import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Evidence } from './evidence';
import { drawnName, holdShift, layoutEvidence, ordinal, reasonFor, scrollRoom, splitMiddle, type EvidenceLayout } from './evidence-layout';

function ev(path: string, startLine: number, rank: number | null, read = false): Evidence {
  return {
    id: `${path}:${startLine}-${startLine + 9}`, path, startLine, endLine: startLine + 9, symbol: null, symbolKind: null, read,
    hits: rank === null ? [] : [{ query: 'q', rank, score: 0.5 }],
  };
}

const NO_PINS = { pinned: new Set<string>(), expanded: false };
const shape = (l: EvidenceLayout) => l.folders.map((f) => [f.path, f.files.map((x) => [x.name, x.items.map((i) => i.startLine)])]);
const many = (n: number) => Array.from({ length: n }, (_, i) => ev(`src/f${String(i).padStart(2, '0')}.ts`, 1, i + 1));
const fileNames = (l: EvidenceLayout) => l.folders.flatMap((f) => f.files.map((x) => x.name));

test('folders by best rank, files by best rank, symbols by line', () => {
  const layout = layoutEvidence(
    [ev('a/late.ts', 50, 3), ev('b/top.ts', 90, 4), ev('b/top.ts', 10, 1), ev('a/early.ts', 1, 2)],
    NO_PINS,
  );
  assert.deepEqual(shape(layout), [
    ['b/', [['top.ts', [10, 90]]]],
    ['a/', [['early.ts', [1]], ['late.ts', [50]]]],
  ]);
});

test('the same input in any order gives the same picture', () => {
  const items = [ev('b/x.ts', 1, 1), ev('a/y.ts', 1, 1), ev('a/y.ts', 40, null, true), ev('c.ts', 5, 2)];
  assert.deepEqual(layoutEvidence([...items].reverse(), NO_PINS), layoutEvidence(items, NO_PINS));
});

test('results that rank no shown file higher leave the shown order alone', () => {
  const before = [ev('src/a.ts', 1, 1), ev('src/b.ts', 1, 2), ev('lib/c.ts', 1, 3)];
  const after = [...before, ev('src/d.ts', 1, 2), ev('new/e.ts', 1, 1)];
  const names = fileNames(layoutEvidence(after, NO_PINS)).filter((n) => ['a.ts', 'b.ts', 'c.ts'].includes(n));
  assert.deepEqual(names, fileNames(layoutEvidence(before, NO_PINS)));
});

test('a better rank from a later search does move a shown file up', () => {
  const later = { ...ev('src/b.ts', 1, 2), hits: [{ query: 'q', rank: 2, score: 0.5 }, { query: 'r', rank: 1, score: 0.9 }] };
  assert.deepEqual(fileNames(layoutEvidence([ev('src/c.ts', 1, 2), later], NO_PINS)), ['b.ts', 'c.ts']);
});

test('read-only files follow found ones, and cited files nothing returned come last', () => {
  const layout = layoutEvidence([ev('a.ts', 1, null), ev('b.ts', 1, null, true), ev('c.ts', 1, 9)], NO_PINS);
  assert.deepEqual(fileNames(layout), ['c.ts', 'b.ts', 'a.ts']);
});

test('a file at the root has a root folder', () => {
  const layout = layoutEvidence([ev('README.md', 1, 1), ev('src/a.ts', 1, 2)], NO_PINS);
  assert.deepEqual(layout.folders.map((f) => f.path), ['', 'src/']);
  assert.equal(layout.folders[0].files[0].path, 'README.md');
});

test('shows 12 files and counts the rest, and all of them when expanded', () => {
  const layout = layoutEvidence(many(60), NO_PINS);
  assert.equal(fileNames(layout).length, 12);
  assert.equal(layout.hidden, 48);
  assert.equal(layout.total, 60);
  const all = layoutEvidence(many(60), { pinned: new Set(), expanded: true });
  assert.equal(fileNames(all).length, 60);
  assert.equal(all.hidden, 0);
});

test('a pinned item stays on the map within the 12, in its own place', () => {
  const items = many(20);
  const layout = layoutEvidence(items, { pinned: new Set([items[17].id]), expanded: false });
  const names = fileNames(layout);
  assert.equal(names.length, 12);
  assert.equal(names.at(-1), 'f17.ts');
  assert.equal(names.at(-2), 'f10.ts');
  assert.equal(layout.hidden, 8);
});

test('more than 12 pinned files are all shown', () => {
  const items = many(20);
  const layout = layoutEvidence(items, { pinned: new Set(items.slice(0, 15).map((e) => e.id)), expanded: false });
  assert.equal(fileNames(layout).length, 15);
  assert.equal(layout.hidden, 5);
});

test('tree rows have fixed heights, one row per node, and do not overlap', () => {
  const { tree } = layoutEvidence([ev('src/a.ts', 1, 1), ev('src/a.ts', 20, 2), ev('b.ts', 1, 3)], NO_PINS);
  assert.deepEqual(tree.rows.map((r) => [r.depth, r.y, r.height]), [
    [0, 0, 32], [1, 32, 32], [2, 64, 48], [2, 112, 48],
    // 8 between folders.
    [0, 168, 32], [1, 200, 32], [2, 232, 48],
  ]);
  assert.equal(tree.height, 280);
});

test('in columns a parent shares the row of its first child', () => {
  const { columns } = layoutEvidence([ev('src/a.ts', 1, 1), ev('src/a.ts', 20, 2), ev('b.ts', 1, 3)], NO_PINS);
  assert.deepEqual(columns.rows.map((r) => [r.depth, r.y]), [[0, 0], [1, 0], [2, 0], [2, 48], [0, 104], [1, 104], [2, 104]]);
  assert.equal(columns.height, 152);
});

test('lines join each parent to its children at the row centres', () => {
  const { columns, tree } = layoutEvidence([ev('src/a.ts', 1, 1), ev('src/a.ts', 20, 2)], NO_PINS);
  // folder -> file (one child), file -> two symbols
  assert.deepEqual(columns.lines, ['M8 24H132V24H140', 'M148 24H280V24H288', 'M280 24V72H288']);
  assert.deepEqual(tree.lines, ['M8 26V48H14', 'M24 58V88H30', 'M24 58V136H30']);
});

test('no evidence gives an empty picture', () => {
  const layout = layoutEvidence([], NO_PINS);
  assert.deepEqual([layout.folders, layout.hidden, layout.tree.height, layout.columns.lines], [[], 0, 0, []]);
});

test('long names split so that the middle gives way and the file name end stays', () => {
  const join = (parts: [string, string]) => parts.join('');
  assert.deepEqual(splitMiddle('src/very/deeply/nested/router/'), ['src/very/deeply/nested', '/router/']);
  assert.deepEqual(splitMiddle('a.ts'), ['', 'a.ts']);
  assert.deepEqual(splitMiddle('src/router/reg-exp-router/'), ['src/router', '/reg-exp-router/']);
  const long = 'an-extremely-long-authentication-controller-name.spec.ts';
  assert.equal(join(splitMiddle(long)), long);
  assert.ok(splitMiddle(long)[1].endsWith('.spec.ts'));
  assert.ok(splitMiddle(long)[1].length <= 14);
  const segment = 'src/a-folder-name-that-goes-on-and-on-forever/';
  assert.equal(join(splitMiddle(segment)), segment);
  assert.ok(splitMiddle(segment)[1].length <= 12);
});

test('a long name breaks after a separator, so two lines read as words', () => {
  assert.deepEqual(splitMiddle('reg-exp-router.ts'), ['reg-exp-', 'router.ts']);
  assert.deepEqual(splitMiddle('…github-strategy.service.ts'), ['…github-strategy.', 'service.ts']);
  // A word that is one letter longer than the usual second line still starts it.
  assert.deepEqual(splitMiddle('…v1.controller.ts'), ['…v1.', 'controller.ts']);
  assert.deepEqual(splitMiddle('AuthenticationController.ts'), ['Authentication', 'Controller.ts']);
  // No word starts near enough the end: cut by length.
  assert.deepEqual(splitMiddle('abcdefghijklmnopqrstuvwxyz'), ['abcdefghijklmn', 'opqrstuvwxyz']);
});

test('blank room under the map only when the scroll limit would move the reader', () => {
  // At the bottom, what is below the row got 12px shorter.
  assert.equal(scrollRoom(427, 815, 400), 12);
  assert.equal(scrollRoom(427, 900, 400), 0);
  // At the top there is no place to lose, even when nothing overflows.
  assert.equal(scrollRoom(0, 300, 400), 0);
  // Everything fits: nothing is out of reach, so the pane must not start scrolling.
  assert.equal(scrollRoom(200, 300, 400), 0);
});

test('ordinals', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd']);
});

const labels = (paths: string[]) => layoutEvidence(paths.map((p, i) => ev(p, 1, i + 1)), NO_PINS).folders.flatMap((f) => f.files.map((x) => x.label));

test('long names that would be cut to the same thing start where they differ', () => {
  assert.deepEqual(
    labels(['src/authentication-google-strategy.service.ts', 'src/authentication-github-strategy.service.ts']),
    ['…google-strategy.service.ts', '…github-strategy.service.ts'],
  );
  const camel = labels(['src/AuthenticationGoogleStrategy.service.ts', 'src/AuthenticationGithubStrategy.service.ts']);
  assert.ok(camel[0].startsWith('…') && camel[0].includes('Goog') && camel[1].includes('Gith'), camel.join(' '));
});

test('names stay whole when nothing in their folder looks like them', () => {
  const names = ['a/authentication-google-strategy.service.ts', 'b/authentication-github-strategy.service.ts'];
  assert.deepEqual(labels(names), ['authentication-google-strategy.service.ts', 'authentication-github-strategy.service.ts']);
  assert.deepEqual(labels(['src/reg-exp-router.ts', 'src/trie-router.ts']), ['reg-exp-router.ts', 'trie-router.ts']);
});

test('the reason keeps the score and the other searches apart from the query', () => {
  const e = { ...ev('a.ts', 1, 3), hits: [{ query: 'first', rank: 3, score: 0.4 }, { query: 'second', rank: 1, score: 0.912 }] };
  assert.deepEqual(reasonFor(e), { summary: 'Rank 1, rerank score 0.91, and 1 more search', query: 'second' });
  assert.deepEqual(reasonFor(ev('a.ts', 1, 2)), { summary: 'Rank 2, rerank score 0.50', query: 'q' });
  assert.deepEqual(reasonFor(ev('a.ts', 1, null, true)), { summary: 'Read by the agent.', query: null });
  assert.deepEqual(reasonFor(ev('a.ts', 1, null)), { summary: 'The answer cites these lines, but no search or read returned them.', query: null });
});

test('the view follows the visible row that moved least', () => {
  assert.equal(holdShift([200, 200]), 200);
  // Rows added inside the view: the ones above them did not move.
  assert.equal(holdShift([0, 200]), 0);
  // One row left for a better place; its neighbours say where the view was.
  assert.equal(holdShift([-300, 48, 48]), 48);
  assert.equal(holdShift([]), 0);
});

test('siblings that would be drawn alike are told apart, whatever their last characters', () => {
  assert.deepEqual(
    labels(['src/payment-gateway-stripe.service.ts', 'src/payment-gateway-paypal.service.ts']),
    ['…stripe.service.ts', '…paypal.service.ts'],
  );
});

test('a distant neighbour does not stop the closest look-alikes being told apart', () => {
  assert.deepEqual(
    labels([
      'src/authentication-google-strategy.service.ts',
      'src/authentication-github-strategy.service.ts',
      'src/billing-strategy.service.ts',
    ]),
    ['…google-strategy.service.ts', '…github-strategy.service.ts', 'billing-strategy.service.ts'],
  );
});

test('no two files of a folder are ever drawn with the same lines', () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ['authentication', 'google', 'github', 'strategy', 'service', 'billing', 'payment', 'gateway', 'paypal', 'controller', 'v1', 'v2', 'a', 'user'];
  const word = () => words[random(words.length)];
  const join = (parts: string[], style: number) =>
    style === 3 ? parts.map((p) => p[0].toUpperCase() + p.slice(1)).join('') : parts.join(['-', '_', '.'][style]);
  let numbered = 0;
  let files = 0;
  for (let group = 0; group < 600; group++) {
    const style = random(4);
    const base = Array.from({ length: 2 + random(5) }, word);
    const ending = ['.ts', '.service.ts', '.spec.ts'][random(3)];
    const names = new Set<string>();
    // Siblings differ from a common base in one or two words, anywhere in the name.
    for (let n = 2 + random(9); n > 0; n--) {
      const parts = [...base];
      for (let change = 1 + random(2); change > 0; change--) parts[random(parts.length)] = word();
      names.add(join(parts, style) + ending);
    }
    const drawn = labels([...names].map((name) => `src/${name}`));
    const lines = drawn.map((label) => drawnName(label).join('\n'));
    assert.equal(new Set(lines).size, names.size, `${[...names].join(' ')} drawn as ${lines.join(' | ')}`);
    files += names.size;
    numbered += drawn.filter((label) => /^\d+\) /.test(label)).length;
  }
  // The number is the last resort and has to stay rare.
  assert.ok(numbered / files < 0.02, `${numbered} of ${files} files needed a number`);
});
