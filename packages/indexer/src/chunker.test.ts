import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { walkFiles, chunkFile } from './index';

test('walks and chunks TypeScript and markdown', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const body = Array.from({ length: 4 }, (_, i) => `  const v${i} = name.repeat(${i});`).join('\n');
  await fs.writeFile(path.join(dir, 'greet.ts'), `function greet(name: string) {\n${body}\n  return v3;\n}\n`);
  await fs.writeFile(path.join(dir, 'guide.md'), '# Guide\n\nHow to greet.\n');

  const chunks = [];
  for (const file of await walkFiles(dir)) chunks.push(...(await chunkFile(file, dir)));

  assert.deepEqual(
    chunks
      .map((c) => [c.filePath, c.language, c.symbolName, c.symbolKind, c.startLine, c.endLine])
      .sort(),
    [
      ['greet.ts', 'typescript', 'greet', 'function', 1, 7],
      ['guide.md', 'markdown', 'Guide', 'heading', 1, 3],
    ],
  );
});

async function chunk(t: TestContext, name: string, source: string) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'indexer-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, name), source);
  const [file] = await walkFiles(dir);
  const chunks = await chunkFile(file, dir);

  const lines = source.split(/\r?\n/);
  const covered = new Set<number>();
  for (const c of chunks) {
    for (let n = c.startLine; n <= c.endLine; n++) covered.add(n);
    assert.ok(c.content.length <= 4000, `${c.content.length} characters`);
    if (lines[c.startLine - 1].length <= 4000) {
      assert.equal(c.content, lines.slice(c.startLine - 1, c.endLine).join('\n'));
    }
  }
  lines.forEach((line, i) => assert.ok(!line.trim() || covered.has(i + 1), `line ${i + 1} not covered`));
  const positions = chunks.map((c) => `${c.startLine}:${c.part}`);
  assert.equal(new Set(positions).size, positions.length);
  return chunks;
}

const names = (chunks: { symbolName: string | null }[]) =>
  chunks.flatMap((c) => c.symbolName?.split(', ') ?? []);

const fn = (head: string) =>
  `${head} {\n${Array.from({ length: 8 }, (_, i) => `  const value${i} = 'some filler text ${i}';`).join('\n')}\n}`;

test('names exports, including default ones', async (t) => {
  const chunks = await chunk(t, 'a.ts', [
    "import x from 'x';",
    'export const one = 1;',
    'export const two = 2, three = 3;',
    fn('export function four()'),
    fn('export default function five()'),
    'export { six, seven as eight };',
  ].join('\n\n'));
  for (const name of ['one', 'two', 'three', 'four', 'five', 'six', 'eight']) {
    assert.ok(names(chunks).includes(name), name);
  }
});

test('names an anonymous default export', async (t) => {
  const chunks = await chunk(t, 'a.ts', fn('export default function ()') + '\n');
  assert.deepEqual(chunks.map((c) => [c.symbolName, c.symbolKind]), [['default', 'function']]);
});

test('keeps a comment with the declaration below it', async (t) => {
  const chunks = await chunk(t, 'a.ts', [
    fn('export function first()'),
    '',
    '/** About second. */',
    '// more about second',
    fn('export function second()'),
  ].join('\r\n').replace(/(?<!\r)\n/g, '\r\n'));
  const second = chunks.find((c) => c.symbolName === 'second');
  assert.ok(second);
  assert.ok(second.content.startsWith('/** About second. */\n'));
  assert.ok(!second.content.includes('\r'));
});

test('covers a TypeScript file with a syntax error', async (t) => {
  await chunk(t, 'a.ts', `const = ;\n${fn('export function ok()')}\n}}} ???\nlet y = 2;\n`);
});

test('names decorated Python definitions', async (t) => {
  const body = Array.from({ length: 8 }, (_, i) => `    value_${i} = "some filler text ${i}"`).join('\n');
  const chunks = await chunk(t, 'a.py', `import os\n\n# about handler\n@route("/x")\ndef handler():\n${body}\n\n\n@dataclass\nclass Thing:\n${body}\n`);
  assert.ok(names(chunks).includes('handler'));
  assert.ok(names(chunks).includes('Thing'));
});

test('splits long markdown, keeping front matter and line numbers', async (t) => {
  const paragraphs = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} ${'word '.repeat(30)}`);
  const chunks = await chunk(t, 'a.md', `---\ntitle: Hello\n---\n\n# Long\n\n${paragraphs.join('\n\n\n')}\n`);
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => !c.symbolName?.includes('title:')));
  assert.ok(chunks.slice(1).every((c) => c.symbolName === 'Long'));
});

test('splits a large JSON file', async (t) => {
  const json = JSON.stringify(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`key${i}`, 'v'.repeat(20)])), null, 2);
  const chunks = await chunk(t, 'a.json', json);
  assert.ok(chunks.length > 1);
});

test('splits a single long line into numbered parts', async (t) => {
  const source = `var a="${'x'.repeat(3993)}\u{1F600}${'y'.repeat(6000)}";`;
  const chunks = await chunk(t, 'a.js', source);
  assert.deepEqual(chunks.map((c) => [c.startLine, c.endLine, c.part]), [[1, 1, 0], [1, 1, 1], [1, 1, 2]]);
  assert.equal(chunks.map((c) => c.content).join(''), source);
  // No surrogate pair was cut: each part survives a UTF-8 round trip.
  assert.ok(chunks.every((c) => Buffer.from(c.content).toString() === c.content));
});

test('caps symbolName at 500 characters on a name boundary', async (t) => {
  const source = Array.from({ length: 600 }, (_, i) => `function handler${i}(){}`).join('');
  const chunks = await chunk(t, 'a.js', source);
  assert.ok(chunks.length > 1);
  for (const c of chunks) {
    assert.ok(c.symbolName && c.symbolName.length <= 500, `${c.symbolName?.length} characters`);
    assert.ok(c.symbolName.split(', ').every((name) => /^handler\d+$/.test(name)));
  }
});

test('gives each piece of a split unit the names declared on its lines', async (t) => {
  const entries = Array.from({ length: 150 }, (_, i) => `  key${i}: 'some filler text',`).join('\n');
  const chunks = await chunk(t, 'a.js', `const first = {\n${entries}\n}; const second = {\n${entries}\n};\n`);
  assert.equal(chunks[0].symbolName, 'first');
  assert.equal(chunks[chunks.length - 1].symbolName, 'second');
  assert.ok(chunks.every((c) => c.symbolName));
});

test('emits no blank chunk for over-long whitespace', async (t) => {
  assert.deepEqual(await chunk(t, 'a.json', `{\n${' '.repeat(9000)}\n}\n`).then((c) => c.filter((x) => !x.content.trim())), []);
  const chunks = await chunk(t, 'b.json', `{"a":1,${' '.repeat(9000)}`);
  assert.deepEqual(chunks.map((c) => [c.part, c.content.trim()]), [[0, '{"a":1,']]);
});

test('detects front matter after a byte order mark', async (t) => {
  const body = 'word '.repeat(60);
  const chunks = await chunk(t, 'a.md', `\uFEFF---\ntitle: Hello\n---\n\n${body}\n\n# Heading\n\n${body}\n`);
  assert.ok(chunks.every((c) => !c.symbolName?.includes('title:')));
});

// Long enough that neighbouring statements are not merged.
const filler = (tag: string) => Array.from({ length: 8 }, (_, i) => `  ${tag}_column_${i} text not null,`).join('\n');
const table = (name: string) => `CREATE TABLE ${name} (\n${filler(name)}\n  id uuid\n);`;
const ranges = (chunks: { startLine: number; endLine: number }[]) => chunks.map((c) => [c.startLine, c.endLine]);

test('keeps a SQL comment with the statement it precedes, with exact CRLF line numbers', async (t) => {
  const source = [
    table('one'), // lines 1-11
    '',
    '-- Why two exists.', // 13
    '/* a ; /* nested ; */ still a comment ; */',
    '',
    table('two'), // 16-26
    '',
  ].join('\n').replace(/\n/g, '\r\n');
  const chunks = await chunk(t, 'a.sql', source);
  assert.deepEqual(ranges(chunks), [[1, 11], [13, 26]]);
  assert.deepEqual(chunks.map((c) => [c.fileType, c.language]), [['code', 'sql'], ['code', 'sql']]);
  assert.ok(chunks[1].content.startsWith('-- Why two exists.\n'));
  assert.ok(chunks.every((c) => !c.content.includes('\r')));
});

test('leaves a comment after a semicolon with the statement it follows', async (t) => {
  const chunks = await chunk(t, 'a.sql', `${table('one')} --> statement-breakpoint\n${table('two')}\n`);
  assert.deepEqual(ranges(chunks), [[1, 11], [12, 22]]);
});

// Over 4000 characters in all, so it is cut; blank lines inside each body invite a wrong cut.
for (const [label, open, close] of [
  ['dollar-quoted', '$$', '$$'],
  ['tagged dollar-quoted', '$body$\n  SELECT $$;$$;', '$body$'],
]) {
  test(`keeps a ${label} function with inner semicolons in one chunk`, async (t) => {
    const body = Array.from({ length: 40 }, (_, i) => `  PERFORM step_${i}('a; b', $1);`).join('\n\n');
    const func = `CREATE FUNCTION f() RETURNS void AS ${open}\nBEGIN\n${body}\nEND;\n${close} LANGUAGE plpgsql;`;
    const tables = Array.from({ length: 10 }, (_, i) => table(`t${i}`)).join('\n\n');
    const source = `${tables}\n\n${func}\n\n${table('after')}\n`;
    const chunks = await chunk(t, 'a.sql', source);
    const holding = chunks.filter((c) => c.content.includes('PERFORM'));
    assert.equal(holding.length, 1);
    assert.ok(holding[0].content.startsWith('CREATE FUNCTION f()'));
    assert.ok(holding[0].content.endsWith('LANGUAGE plpgsql;'));
  });
}

test('does not end a SQL statement inside quotes or comments', async (t) => {
  const value = `'${'x;\n\n -- not a comment ; '.repeat(3)}it''s;\n'`;
  const statement = `INSERT INTO "odd;--\nname" VALUES (${value}, E'a\\';\n', \`b;\nc\`, a$b$, $1)\n-- ;\n;`;
  const chunks = await chunk(t, 'a.sql', `${statement}\n${Array.from({ length: 12 }, (_, i) => table(`t${i}`)).join('\n')}\n`);
  assert.ok(chunks[0].content.startsWith(statement));
});

test('covers a SQL file with unterminated quotes and comments', async (t) => {
  for (const open of ["'", '"', '`', '/*', '$$', '$tag$', "E'\\"]) {
    await chunk(t, 'a.sql', `${table('one')}\nSELECT ${open} never closed;\n${table('two')}\n`);
  }
});

test('splits an oversized SQL statement', async (t) => {
  const rows = Array.from({ length: 300 }, (_, i) => `  (${i}, 'some filler text'),`).join('\n');
  const chunks = await chunk(t, 'a.sql', `INSERT INTO t VALUES\n${rows}\n  (0, 'end');\n`);
  assert.ok(chunks.length > 2);
});

test('merges small SQL statements, and lexes a large file quickly', { timeout: 20_000 }, async (t) => {
  assert.deepEqual(ranges(await chunk(t, 'a.sql', 'SELECT 1;\nSELECT 2;\nSELECT 3;\n')), [[1, 3]]);
  const started = Date.now();
  for (const hostile of ['/*', '$a', "'", 'a$', ';']) await chunk(t, 'b.sql', hostile.repeat(200_000));
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});
