import * as fs from 'fs/promises';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Root, Heading } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { hashContent, estimateTokens, type ChunkRecord } from './shared';
import type { WalkedFile } from '../walker';

const TARGET_CHUNK_SIZE = 2000;
const MAX_CHUNK_SIZE = 4000;

type Section = {
  heading: string | null;
  headingLevel: number;
  startLine: number;
  endLine: number;
  content: string;
};

export async function chunkMarkdownFile(file: WalkedFile): Promise<ChunkRecord[]> {
  const source = await fs.readFile(file.absolutePath, 'utf-8');
  if (!source.trim()) return [];

  const tree = unified().use(remarkParse).parse(source) as Root;
  const lines = source.split('\n');

  const sections: Section[] = [];
  let current: Section | null = null;

  for (const node of tree.children) {
    if (node.type === 'heading') {
      if (current) sections.push(current);

      const heading = node as Heading;
      const startLine = heading.position?.start.line ?? 1;
      current = {
        heading: toString(heading),
        headingLevel: heading.depth,
        startLine,
        endLine: heading.position?.end.line ?? startLine,
        content: lines.slice(startLine - 1, heading.position?.end.line).join('\n'),
      };
    } else {
      const nodeStart = node.position?.start.line ?? 1;
      const nodeEnd = node.position?.end.line ?? nodeStart;
      const nodeText = lines.slice(nodeStart - 1, nodeEnd).join('\n');

      if (!current) {
        current = {
          heading: null,
          headingLevel: 0,
          startLine: nodeStart,
          endLine: nodeEnd,
          content: nodeText,
        };
      } else {
        current.endLine = nodeEnd;
        current.content += '\n' + nodeText;
      }
    }
  }
  if (current) sections.push(current);

  const chunks: ChunkRecord[] = [];
  let buffer: Section | null = null;

  const flush = () => {
    if (!buffer || !buffer.content.trim()) { buffer = null; return; }
    if (buffer.content.length <= MAX_CHUNK_SIZE) {
      chunks.push(sectionToChunk(buffer, file));
    } else {
      const paragraphs = buffer.content.split(/\n\s*\n/);
      let acc = '';
      let accStart = buffer.startLine;
      for (const p of paragraphs) {
        if ((acc + p).length > TARGET_CHUNK_SIZE && acc) {
          chunks.push(sectionToChunk({
            ...buffer,
            startLine: accStart,
            endLine: accStart + acc.split('\n').length - 1,
            content: acc,
          }, file));
          accStart = accStart + acc.split('\n').length;
          acc = p;
        } else {
          acc = acc ? acc + '\n\n' + p : p;
        }
      }
      if (acc.trim()) {
        chunks.push(sectionToChunk({
          ...buffer,
          startLine: accStart,
          endLine: buffer.endLine,
          content: acc,
        }, file));
      }
    }
    buffer = null;
  };

  for (const section of sections) {
    if (!buffer) { buffer = section; continue; }
    if (
      buffer.content.length < TARGET_CHUNK_SIZE / 2 &&
      section.content.length < TARGET_CHUNK_SIZE / 2
    ) {
      buffer.endLine = section.endLine;
      buffer.content += '\n\n' + section.content;
    } else {
      flush();
      buffer = section;
    }
  }
  flush();

  return chunks;
}

function sectionToChunk(
  section: { heading: string | null; headingLevel: number; startLine: number; endLine: number; content: string },
  file: WalkedFile
): ChunkRecord {
  return {
    filePath: file.relativePath,
    fileType: 'markdown',
    language: 'markdown',
    symbolName: section.heading,
    symbolKind: section.heading ? 'heading' : 'block',
    startLine: section.startLine,
    endLine: section.endLine,
    content: section.content,
    contentHash: hashContent(section.content),
    tokenCount: estimateTokens(section.content),
  };
}
