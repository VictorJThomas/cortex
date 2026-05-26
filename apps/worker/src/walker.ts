import * as path from 'path';
import * as fs from 'fs/promises';
import type { Stats } from 'fs';

const CODE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py',
]);

const MARKDOWN_EXTENSIONS = new Set(['.md', '.mdx']);

const CONFIG_EXTENSIONS = new Set([
  '.json', '.yaml', '.yml', '.toml',
]);

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.turbo',
  'coverage', '.cache', '__pycache__', '.venv', 'venv', 'env',
  '.pytest_cache', '.mypy_cache', 'target', 'vendor',
  '.idea', '.vscode',
]);

const IGNORED_FILES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'poetry.lock', 'Pipfile.lock',
  '.DS_Store',
]);

const MAX_FILE_SIZE = 1024 * 1024; // 1 MB

export type WalkedFile = {
  absolutePath: string;
  relativePath: string;
  extension: string;
  fileType: 'code' | 'markdown' | 'config';
  size: number;
};

export async function walkFiles(rootDir: string): Promise<WalkedFile[]> {
  const results: WalkedFile[] = [];
  await walk(rootDir, rootDir, results);
  return results;
}

async function walk(rootDir: string, currentDir: string, results: WalkedFile[]) {
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      await walk(rootDir, fullPath, results);
      continue;
    }

    if (!entry.isFile()) continue;
    if (IGNORED_FILES.has(entry.name)) continue;
    if (entry.name.endsWith('.min.js') || entry.name.endsWith('.min.css')) continue;

    const ext = path.extname(entry.name).toLowerCase();

    let fileType: 'code' | 'markdown' | 'config' | null = null;
    if (CODE_EXTENSIONS.has(ext)) fileType = 'code';
    else if (MARKDOWN_EXTENSIONS.has(ext)) fileType = 'markdown';
    else if (CONFIG_EXTENSIONS.has(ext)) fileType = 'config';
    else continue;

    let stat: Stats;
    try {
      stat = await fs.stat(fullPath);
    } catch { continue; }

    if (stat.size > MAX_FILE_SIZE) continue;
    if (stat.size === 0) continue;

    if (await looksBinary(fullPath)) continue;

    results.push({
      absolutePath: fullPath,
      relativePath: path.relative(rootDir, fullPath),
      extension: ext,
      fileType,
      size: stat.size,
    });
  }
}

async function looksBinary(filePath: string): Promise<boolean> {
  try {
    const fd = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fd.read(buf, 0, 512, 0);
    await fd.close();
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  }
}
