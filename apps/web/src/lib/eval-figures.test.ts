import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVAL_GROUPS, RECORDED_MODELS } from './eval-figures';

const read = (path: string) => readFileSync(join(__dirname, '../../../..', path), 'utf-8');
// A figure must stand alone: "5.5" is not found inside "105.5s".
const stands = (text: string, figure: string) =>
  new RegExp(`(?<![\\w.,$])${figure.replace(/[.$]/g, '\\$&')}(?![\\w%]|[.,]\\d)`).test(text);
const figuresIn = (text: string) => text.match(/(?<![\w.,])\$?\d+(?:[.,-]\d+)*(?:%|k|s)?(?!\w)/g) ?? [];

test('every table row is a row of the named document, value for value and in order', () => {
  for (const { rows } of EVAL_GROUPS) {
    for (const { source, documentRow, values } of rows) {
      const line = read(source).split(/\r?\n/).find((l) => l.startsWith('|') && l.includes(documentRow));
      assert.ok(line, `${source} has no row "${documentRow}"`);
      const cells = line.split('|').map((c) => c.trim());
      let from = 0;
      for (const value of values) {
        const at = cells.indexOf(value, from);
        assert.ok(at >= 0, `${value} is not the next figure of "${documentRow}" in ${source}`);
        from = at + 1;
      }
    }
  }
});

test('every number in the text around the tables occurs in its document', () => {
  const texts = [
    ...EVAL_GROUPS.flatMap((g) => [{ source: g.source, text: [g.title, g.about, ...g.caveats, ...g.rows.map((r) => r.label)].join(' ') }]),
    RECORDED_MODELS,
  ];
  for (const { source, text } of texts) {
    const document = read(source).replaceAll('**', '');
    for (const model of text.match(/\b(voyage|rerank)-[\w-]*\d/g) ?? []) assert.ok(document.includes(model), `${model} is not in ${source}`);
    for (const figure of figuresIn(text)) assert.ok(stands(document, figure), `${figure} is not in ${source}`);
  }
});

test('every row has one value per column, and only the document says "recall" for a hit rate', () => {
  for (const { title, columns, rows } of EVAL_GROUPS) {
    for (const row of rows) assert.equal(row.values.length, columns.length, `${title}: ${row.label}`);
    assert.ok(!columns.some((c) => c.includes('@')), title);
  }
});

// The FastAPI provider reports no cache writes, so none were left out of its cost.
test('only the Claude runs say their cost leaves out cache writes', () => {
  const says = (id: string) => EVAL_GROUPS.find((g) => g.id === id)!.caveats.some((c) => c.includes('cache writes'));
  assert.equal(says('hono-answers'), true);
  assert.equal(says('fastapi-answers'), false);
});
