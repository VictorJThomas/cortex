import * as crypto from 'crypto';

export type ChunkRecord = {
  filePath: string;
  fileType: 'code' | 'markdown' | 'config';
  language: string | null;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
  contentHash: string;
  tokenCount: number;
};

export function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
