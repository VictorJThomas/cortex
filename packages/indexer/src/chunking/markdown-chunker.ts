import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Root } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { buildChunks, partition, type ChunkRecord, type Unit } from './shared';
import type { WalkedFile } from '../walker';

// Two neighboring sections are merged when both are shorter than this,
const SMALL_SECTION_SIZE = 1000;
// or when either one is little more than a heading.
const MIN_CHUNK_SIZE = 200;

export function chunkMarkdownFile(file: WalkedFile, lines: string[]): ChunkRecord[] {
  // Front matter is not markdown (its closing fence reads as a heading underline),
  // so hide it from the parser while keeping the line numbers.
  const frontMatterEnd = lines[0].replace(/^\uFEFF/, '') === '---' ? lines.indexOf('---', 1) : -1;
  const source = lines
    .map((line, i) => (i <= frontMatterEnd ? '' : line.replace(/\r/g, ' ')))
    .join('\n');
  const tree = unified().use(remarkParse).parse(source) as Root;

  const sections: Unit[] = [];
  for (const node of tree.children) {
    const start = (node.position?.start.line ?? 1) - 1;
    if (node.type === 'heading') {
      const name = toString(node);
      sections.push({ start, end: start, names: name ? [{ name, row: start }] : [], kind: 'heading' });
    } else if (sections.length === 0) {
      sections.push({ start, end: start, names: [], kind: 'block' });
    }
  }

  return buildChunks(file, 'markdown', lines, partition(sections, lines.length), (a, b) => {
    const small = Math.min(a.size, b.size);
    return small < MIN_CHUNK_SIZE || Math.max(a.size, b.size) < SMALL_SECTION_SIZE;
  });
}
