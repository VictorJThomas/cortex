import test from 'node:test';
import assert from 'node:assert/strict';
import { remarkCitations, type MdNode } from './citation-markdown';

const t = (value: string): MdNode => ({ type: 'text', value });
const code = (value: string): MdNode => ({ type: 'inlineCode', value });
function render(...children: MdNode[]): string {
  const tree: MdNode = { type: 'root', children: [{ type: 'paragraph', children }] };
  remarkCitations()(tree);
  return tree.children![0].children!.map(show).join('');
}

// {…} is what the browser may not break.
function show(n: MdNode): string {
  if (n.type === 'link') return `<${n.children![0].value}>`;
  return n.data?.hName === 'span' ? `{${n.children!.map(show).join('')}}` : n.value!;
}

test('brackets that wrap exactly one citation are dropped', () => {
  assert.equal(render(t('in the router [src/a.ts:1-9].')), 'in the router <src/a.ts:1-9>.');
  assert.equal(render(t('see ['), code('src/a.ts:3'), t('] here')), 'see <src/a.ts:3> here');
});

test('parentheses and brackets around more than one citation stay', () => {
  assert.equal(render(t('(src/a.ts:1) and [src/a.ts:1, src/b.ts:2]')), '{(<src/a.ts:1>}) and {[<src/a.ts:1>}, <src/b.ts:2>]');
  assert.equal(render(t('[see src/a.ts:1]')), '[see <src/a.ts:1>]');
  assert.equal(render(t('items[0] in src/a.ts:1')), 'items[0] in <src/a.ts:1>');
});

test('an opening parenthesis stays on the line of its citation', () => {
  assert.equal(render(t('handled (src/a.ts:1-9) there')), 'handled {(<src/a.ts:1-9>}) there');
  assert.equal(render(t('see ('), code('src/a.ts:3'), t(')')), 'see {(<src/a.ts:3>})');
  assert.equal(render(t('see src/a.ts:3 (')), 'see <src/a.ts:3> (');
});
