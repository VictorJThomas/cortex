import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { walkFiles, chunkFile } from './index';

const ROOT = path.join(__dirname, '..', '..', '..');
const NAMED_EXPORT =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+([A-Za-z_$][\w$]*)/;

test('chunks cover every file under packages/ and apps/', async () => {
  const problems: string[] = [];
  let exported = 0;
  let found = 0;

  for (const top of ['packages', 'apps']) {
    for (const file of await walkFiles(path.join(ROOT, top))) {
      const lines = (await fs.readFile(file.absolutePath, 'utf-8')).split(/\r?\n/);
      const chunks = await chunkFile(file, ROOT);
      const at = `${top}/${file.relativePath}`;
      const covered = new Set<number>();
      const positions = new Set<string>();
      const parts = new Map<number, string>();

      for (const c of chunks) {
        for (let n = c.startLine; n <= c.endLine; n++) covered.add(n);
        const position = `${c.startLine}:${c.part}`;
        if (positions.has(position)) problems.push(`${at}:${position} position used twice`);
        positions.add(position);
        if (c.content.length > 4000) problems.push(`${at}:${position} has ${c.content.length} characters`);
        if (!c.content.trim()) problems.push(`${at}:${position} is blank`);
        const line = lines[c.startLine - 1];
        if (line.length > 4000) {
          parts.set(c.startLine, (parts.get(c.startLine) ?? '') + c.content);
        } else if (c.content !== lines.slice(c.startLine - 1, c.endLine).join('\n')) {
          problems.push(`${at}:${c.startLine} content differs from its lines`);
        }
      }

      // The parts of an over-long line give it back, apart from blank pieces that were dropped.
      for (const [start, joined] of parts) {
        if (joined.replace(/\s/g, '') !== lines[start - 1].replace(/\s/g, '')) {
          problems.push(`${at}:${start} parts differ from the line`);
        }
      }

      lines.forEach((line, i) => {
        if (line.trim() && !covered.has(i + 1)) problems.push(`${at}:${i + 1} not covered`);
        const name = file.fileType === 'code' && NAMED_EXPORT.exec(line)?.[1];
        if (!name) return;
        exported++;
        const named = chunks.some(
          (c) => c.startLine <= i + 1 && i + 1 <= c.endLine && c.symbolName?.split(', ').includes(name),
        );
        if (named) found++;
      });
    }
  }

  assert.deepEqual(problems.slice(0, 20), []);
  assert.ok(exported > 0);
  assert.ok(found / exported >= 0.95, `${found} of ${exported} named exports have a name`);
});
