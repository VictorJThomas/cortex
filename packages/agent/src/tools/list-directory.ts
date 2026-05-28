import { db, chunks, eq } from '@cortex/db';
import type { Tool, ToolHandler } from './types';

type Input = { directory?: string };

const handler: ToolHandler<Input> = async ({ directory = '' }, ctx) => {
  const prefix = directory.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');

  // Fetch distinct file paths for this repo, normalizing separators in SQL
  const rows = await db
    .selectDistinct({ filePath: chunks.filePath })
    .from(chunks)
    .where(eq(chunks.repositoryId, ctx.repositoryId));

  // Normalize to forward slashes in JS (handles Windows-indexed repos)
  const allPaths = rows.map((r) => r.filePath.replace(/\\/g, '/'));

  // Filter to paths under the requested directory
  const filtered = prefix
    ? allPaths.filter((p) => p.startsWith(prefix + '/'))
    : allPaths;

  // Extract immediate children
  const entryMap = new Map<string, { isDir: boolean; count: number }>();
  for (const p of filtered) {
    const relative = prefix ? p.slice(prefix.length + 1) : p;
    const slashIdx = relative.indexOf('/');
    if (slashIdx === -1) {
      // file directly in this directory
      const existing = entryMap.get(relative);
      entryMap.set(relative, { isDir: false, count: (existing?.count ?? 0) + 1 });
    } else {
      // subdirectory
      const dirName = relative.slice(0, slashIdx);
      const existing = entryMap.get(dirName);
      entryMap.set(dirName, { isDir: true, count: (existing?.count ?? 0) + 1 });
    }
  }

  const entries = Array.from(entryMap.entries())
    .sort(([a, av], [b, bv]) => {
      if (av.isDir !== bv.isDir) return av.isDir ? -1 : 1;
      return a.localeCompare(b);
    })
    .map(([name, { isDir, count }]) => ({
      name,
      type: isDir ? 'directory' as const : 'file' as const,
      ...(isDir ? { file_count: count } : {}),
    }));

  return { directory: prefix || '/', entries };
};

export const listDirectory: Tool = {
  def: {
    name: 'list_directory',
    description:
      'List the contents of a directory in the indexed repository. Returns immediate children only (files and subdirectories). Useful for understanding project structure when search results are confusing or scattered. Pass an empty string or omit to list the root.',
    input_schema: {
      type: 'object',
      properties: {
        directory: {
          type: 'string',
          description: 'Path relative to repo root, e.g. "src" or "src/middleware". Empty for root.',
        },
      },
    },
  },
  handler: handler as ToolHandler,
};
