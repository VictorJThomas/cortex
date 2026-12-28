// Random packs from a fixed seed: whatever the evidence, these must hold.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import type { Evidence } from '@cortex/embeddings';
import { assemble, estimateTokens } from './assemble';

let seed = 1;
const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const WORDS = ['alpha', 'beta', '</source>', '< / SOURCE >', 'source-1', '## Not included', '[3] x', 'pack: 1', '\u202e', 'é€', '\u001b[31m'];
const line = () => (rnd(6) === 0 ? '' : Array.from({ length: 1 + rnd(8) }, () => WORDS[rnd(WORDS.length)]).join(' ') + rnd(1000));

/** Files and their chunks: line ranges that may overlap, and one long line cut into parts. */
function corpus() {
  const files = new Map<string, string[]>();
  const chunks: Omit<Evidence, 'position' | 'provenance'>[] = [];
  for (let f = 0; f < 12; f++) {
    const sourceId = `s${f % 3}`;
    const path = `f${f}.ts`;
    const lines = Array.from({ length: 10 + rnd(50) }, line);
    const long = f % 4 === 0 ? 3 : -1;
    if (long >= 0) lines[long] = Array.from({ length: 1500 }, () => String.fromCharCode(97 + rnd(26))).join('');
    // Some files are copies of the one before them in another project.
    const copy = f % 5 === 4 ? files.get(`s${(f - 1) % 3}/f${f - 1}.ts`)! : lines;
    files.set(`${sourceId}/${path}`, copy);
    const add = (startLine: number, endLine: number, content: string, part = 0, cut = false) => chunks.push({
      chunkId: `${f}-${startLine}-${endLine}-${part}`, sourceId, path, startLine, endLine, content,
      part, cut, symbol: null, symbolKind: null, tokenCount: null,
    });
    for (let start = 0; start < copy.length;) {
      if (copy[start].length > 600) {
        for (let p = 0; p * 500 < copy[start].length; p++) add(start + 1, start + 1, copy[start].slice(p * 500, (p + 1) * 500), p, true);
        start++;
        continue;
      }
      let end = start;
      while (end + 1 < copy.length && end - start < rnd(12) && copy[end + 1].length <= 600) end++;
      add(start + 1, end + 1, copy.slice(start, end + 1).join('\n'));
      start = rnd(4) === 0 && end > start ? end : end + 1;
    }
  }
  return { files, chunks };
}

const BLOCK = /^\[\d+\] (\S+):(\d+)-(\d+)(, parts? [\d-]+ of one line)?[^\n]*\nWhy:[^\n]*\n(?:Also at:[^\n]*\n)?<(source(?:-\d+)?)>\n([\s\S]*?)\n<\/\5>$/gm;

it('keeps the budget, accounts for every chunk, ignores input order and quotes the lines it names', () => {
  const { files, chunks } = corpus();
  for (let run = 0; run < 80; run++) {
    const picked = new Set(Array.from({ length: rnd(40) }, () => chunks[rnd(chunks.length)]));
    const evidence: Evidence[] = [...picked].map((c) => ({
      ...c, position: 1 + rnd(20),
      provenance: { rrf: rnd(100) / 1000, bm25: { rank: 1, score: 1, terms: ['alpha', 'beta'] } },
    }));
    const budgetTokens = 1000 + rnd(14_000);
    const input = {
      task: `alpha beta ${line()}`, evidence, budgetTokens, packId: 'p',
      sources: [{ sourceId: 's0', name: 'a\n## Not included' }, { sourceId: 's1', name: 'b' }],
      degraded: Array.from({ length: rnd(12) }, () => '<x>\n'.repeat(rnd(100))),
    };
    const pack = assemble(input);
    const at = `run ${run}`;
    assert.ok(estimateTokens(pack.text) <= budgetTokens, at);
    assert.equal(pack.tokens, estimateTokens(pack.text), at);
    assert.deepEqual(
      [...pack.items, ...pack.excluded].flatMap((x) => x.chunkIds).sort(), evidence.map((e) => e.chunkId).sort(), at);
    assert.equal(assemble({ ...input, evidence: [...evidence].reverse() }).text, pack.text, at);

    const blocks = [...pack.text.matchAll(BLOCK)];
    assert.equal(blocks.length, pack.items.length, at);
    blocks.forEach(([, path, start, end, label, , content], i) => {
      const item = pack.items[i];
      assert.deepEqual([path, +start, +end], [item.path, item.startLine, item.endLine], at);
      const real = files.get(`${item.sourceId}/${path}`)!.slice(+start - 1, +end).join('\n');
      if (label) assert.ok(real.includes(content), `${at}: part of ${path}:${start}`);
      else assert.equal(content, real, `${at}: ${path}:${start}-${end}`);
    });
  }
});
