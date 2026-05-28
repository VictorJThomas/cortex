import { db, chunks, eq, and, sql } from '@cortex/db';
import type { Tool, ToolHandler } from './types';

type Input = { file_path: string; start_line?: number; end_line?: number };

const MAX_LINES = 500;

const handler: ToolHandler<Input> = async ({ file_path, start_line, end_line }, ctx) => {
  // Normalize to forward slashes; use SQL replace so it works regardless of stored separator
  const normalizedPath = file_path.replace(/\\/g, '/');
  const fileChunks = await db
    .select()
    .from(chunks)
    .where(and(
      eq(chunks.repositoryId, ctx.repositoryId),
      sql`replace(${chunks.filePath}, chr(92), '/') = ${normalizedPath}`,
    ))
    .orderBy(chunks.startLine);

  if (fileChunks.length === 0) {
    return { error: `File not found in indexed repository: ${file_path}` };
  }

  // Reassemble. Chunks may overlap at boundaries — dedup by line number.
  const lineMap = new Map<number, string>();
  for (const c of fileChunks) {
    const lines = c.content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const lineNum = c.startLine + i;
      if (!lineMap.has(lineNum)) lineMap.set(lineNum, lines[i]);
    }
  }

  const sortedLineNums = Array.from(lineMap.keys()).sort((a, b) => a - b);
  const totalLines = sortedLineNums[sortedLineNums.length - 1];

  const requestedStart = start_line ?? 1;
  const requestedEnd = end_line ?? totalLines;
  const effectiveEnd = Math.min(requestedEnd, requestedStart + MAX_LINES - 1);

  const out: string[] = [];
  for (let n = requestedStart; n <= effectiveEnd; n++) {
    if (lineMap.has(n)) out.push(`${n.toString().padStart(4)}  ${lineMap.get(n)}`);
  }

  const truncated = effectiveEnd < requestedEnd;
  return {
    file_path,
    start_line: requestedStart,
    end_line: effectiveEnd,
    total_lines: totalLines,
    truncated,
    content: out.join('\n'),
    ...(truncated ? { note: `Truncated to ${MAX_LINES} lines. Request a narrower range.` } : {}),
  };
};

export const readFile: Tool = {
  def: {
    name: 'read_file',
    description:
      'Read a specific file from the indexed repository, optionally restricted to a line range. Use this when a search snippet is not enough — for example, when you need to see imports, surrounding code, or the full body of a function. Max 500 lines per call.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Path relative to repo root, e.g. "src/router.ts".',
        },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['file_path'],
    },
  },
  handler: handler as ToolHandler,
};
