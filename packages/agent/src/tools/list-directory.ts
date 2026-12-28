import { listIndexedFiles } from './file-lines';
import type { Tool, ToolHandler } from './types';

type Input = { directory?: string };

const handler: ToolHandler<Input> = async ({ directory = '' }, ctx) => {
  const prefix = directory.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');

  const allPaths = (await listIndexedFiles(ctx.scope, ctx.repositoryId)).map((f) => f.path);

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
