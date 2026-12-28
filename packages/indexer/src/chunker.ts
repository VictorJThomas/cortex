import * as fs from 'fs/promises';
import type { WalkedFile } from './walker';
import { type ChunkRecord, splitLines, partition, buildChunks } from './chunking/shared';
import { chunkCodeFile } from './chunking/code-chunker';
import { chunkMarkdownFile } from './chunking/markdown-chunker';

export type { ChunkRecord };

export async function chunkFile(file: WalkedFile, _rootDir: string): Promise<ChunkRecord[]> {
  return chunkSource(file, await fs.readFile(file.absolutePath, 'utf-8'));
}

export async function chunkSource(file: WalkedFile, source: string): Promise<ChunkRecord[]> {
  if (!source.trim()) return [];
  const lines = splitLines(source);
  const byLines = () => buildChunks(file, null, lines, partition([], lines.length), () => false);

  try {
    if (file.fileType === 'code') return await chunkCodeFile(file, lines);
    if (file.fileType === 'markdown') return chunkMarkdownFile(file, lines);
  } catch {
    // A file that does not parse is cut by lines, never dropped.
  }
  return byLines();
}
