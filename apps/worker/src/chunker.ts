import * as fs from 'fs/promises';
import type { WalkedFile } from './walker';
import { type ChunkRecord, hashContent, estimateTokens } from './chunking/shared';
import { chunkCodeFile } from './chunking/code-chunker';
import { chunkMarkdownFile } from './chunking/markdown-chunker';

export type { ChunkRecord };

export async function chunkFile(file: WalkedFile, rootDir: string): Promise<ChunkRecord[]> {
  if (file.fileType === 'code') return chunkCodeFile(file, rootDir);
  if (file.fileType === 'markdown') return chunkMarkdownFile(file);
  return chunkFlatFile(file);
}

async function chunkFlatFile(file: WalkedFile): Promise<ChunkRecord[]> {
  const content = await fs.readFile(file.absolutePath, 'utf-8');
  if (!content.trim()) return [];
  const lines = content.split('\n');
  return [{
    filePath: file.relativePath,
    fileType: file.fileType,
    language: null,
    symbolName: null,
    symbolKind: 'block',
    startLine: 1,
    endLine: lines.length,
    content,
    contentHash: hashContent(content),
    tokenCount: estimateTokens(content),
  }];
}
