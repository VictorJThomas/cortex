import { readIndexedFile } from './file-lines';
import type { Tool, ToolHandler } from './types';

type Input = { file_path: string; start_line?: number; end_line?: number };

const MAX_LINES = 500;

const handler: ToolHandler<Input> = async ({ file_path, start_line, end_line }, ctx) => {
  const file = await readIndexedFile(ctx.scope, ctx.repositoryId, file_path);
  if (!file) {
    return { error: `File not found in indexed repository: ${file_path}` };
  }

  const { lines, totalLines, exact } = file;

  const requestedStart = start_line ?? 1;
  const requestedEnd = end_line ?? totalLines;
  const effectiveEnd = Math.min(requestedEnd, requestedStart + MAX_LINES - 1);

  const out: string[] = [];
  for (let n = requestedStart; n <= effectiveEnd; n++) {
    if (lines.has(n)) out.push(`${n.toString().padStart(4)}  ${lines.get(n)}`);
  }

  const truncated = effectiveEnd < requestedEnd;
  const notes = [
    ...(exact ? [] : ['Rebuilt from the search index, not the file itself: some lines may be missing or differ.']),
    ...(truncated ? [`Truncated to ${MAX_LINES} lines. Request a narrower range.`] : []),
  ];
  return {
    file_path,
    start_line: requestedStart,
    end_line: effectiveEnd,
    total_lines: totalLines,
    truncated,
    content: out.join('\n'),
    ...(notes.length ? { note: notes.join(' ') } : {}),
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
