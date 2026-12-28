import * as path from 'path';
import * as fs from 'fs/promises';

export type WalkedFile = {
  absolutePath: string;
  // The link target when the path is a link; this is what gets read.
  realPath: string;
  // Relative to the listed root, always with forward slashes.
  relativePath: string;
  extension: string;
  fileType: 'code' | 'markdown' | 'config';
  size: number;
  mtimeMs: number;
};

// Dependency, build and tool folders. Only for folders without git, which has no ignore rules.
export const IGNORED_DIRS = new Set([
  'node_modules', 'dist', 'build', '.next', '.turbo',
  'coverage', '.cache', '__pycache__', '.venv', 'venv', 'env',
  '.pytest_cache', '.mypy_cache', 'target', 'vendor',
  '.idea', '.vscode',
]);

// Paths of everything that is not a directory. Links are returned as they are and never
// descended into, so the caller decides whether their target is acceptable.
export async function walkPaths(
  rootDir: string,
  skipDir: (name: string) => boolean,
  prefix = '',
  results: string[] = [],
): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(path.join(rootDir, prefix), { withFileTypes: true });
  } catch (err) {
    // A folder that vanished is gone. Any other failure would make the listing partial.
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' && prefix) return results;
    throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) results.push(prefix + entry.name);
    else if (!skipDir(entry.name)) await walkPaths(rootDir, skipDir, `${prefix}${entry.name}/`, results);
  }
  return results;
}
