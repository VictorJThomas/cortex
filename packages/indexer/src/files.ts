import * as path from 'path';
import * as fs from 'fs/promises';
import { lstatSync, realpathSync, type Stats } from 'fs';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { IGNORED_DIRS, walkPaths, type WalkedFile } from './walker';
import { globMatcher } from './glob';
import { secretContentReason, secretNameReason } from './secrets';

export type ListOptions = {
  // Adds files that git ignores (or that the walker skips). Never overrides the filters below.
  include?: string[];
  // Wins over include.
  exclude?: string[];
  // How long one git listing may take before the sync gives up.
  gitTimeoutMs?: number;
};

export type SkippedFile = { path: string; reason: string };

const FILE_TYPES: Record<string, WalkedFile['fileType']> = {
  '.ts': 'code', '.tsx': 'code', '.js': 'code', '.jsx': 'code', '.mjs': 'code', '.cjs': 'code',
  '.py': 'code',
  '.sql': 'code',
  // Plain text is prose, so it is chunked like markdown.
  '.md': 'markdown', '.mdx': 'markdown', '.txt': 'markdown',
  '.json': 'config', '.yaml': 'config', '.yml': 'config', '.toml': 'config',
};

const LOCK_FILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock',
  'poetry.lock', 'Pipfile.lock', 'uv.lock', 'Cargo.lock', 'Gemfile.lock', 'composer.lock',
  'packages.lock.json',
]);

const MAX_FILE_SIZE = 1024 * 1024; // 1 MB

// Far above what a listing takes: one that hangs would hold back every other sync.
const GIT_TIMEOUT_MS = 60_000;

const exec = promisify(execFile);

/** Whether a path is one that `exclude` leaves out. The one reading of those globs. */
export function excludeMatcher(exclude: string[]): (file: string) => boolean {
  // Windows file names ignore case, so a differently cased exclude must still hold.
  const matchers = exclude.map((glob) => globMatcher(glob, { ignoreCase: process.platform === 'win32' }));
  return (file) => matchers.some((matches) => matches(file));
}

async function gitList(cwd: string, args: string[], timeout: number): Promise<string[]> {
  // A surrounding git process (a hook, for example) must not redirect the listing.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
  const { stdout, stderr } = await exec('git', ['ls-files', '-z', ...args], {
    cwd,
    env: { ...env, LC_ALL: 'C' },
    maxBuffer: 256 * 1024 * 1024,
    timeout,
  }).catch((err: Error & { killed?: boolean }) => {
    throw err.killed ? new Error(`git did not finish listing within ${timeout} ms`) : err;
  });
  // git only warns about a folder it cannot open, and lists the rest.
  if (stderr.includes('could not open directory')) throw new Error(`Listing failed: ${stderr.trim()}`);
  return stdout.split('\0').filter(Boolean);
}

/** Whether git rules apply to a folder: a .git at it or in any folder above it. */
export function hasDotGit(root: string): boolean {
  for (let dir = realpathSync.native(root); ; dir = path.dirname(dir)) {
    if (lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

async function candidatePaths(root: string, include: string[], timeout: number): Promise<string[]> {
  try {
    const listed = await gitList(root, ['--cached', '--others', '--exclude-standard'], timeout);
    if (include.length === 0) return listed;
    const specs = include.map((glob) => `:(glob)${glob}`);
    const ignored = await gitList(root, ['--others', '--ignored', '--exclude-standard', '--', ...specs], timeout);
    return [...listed, ...ignored];
  } catch (err) {
    // Any other git failure must surface: walking instead would index ignored files.
    // A broken .git gets the same message as no repository at all, so look for one.
    const { stderr } = err as { stderr?: string };
    if (!stderr?.includes('not a git repository') || hasDotGit(root)) throw err;
  }

  const listed = await walkPaths(root, (name) => IGNORED_DIRS.has(name) || name.startsWith('.'));
  if (include.length === 0) return listed;
  const patterns = include.map((glob) => globMatcher(glob));
  const all = await walkPaths(root, (name) => name === '.git');
  return [...listed, ...all.filter((file) => patterns.some((matches) => matches(file)))];
}

/** The path checks only: no file is opened. readSource() checks what is inside. */
export async function listPaths(
  rootDir: string,
  { include = [], exclude = [], gitTimeoutMs = GIT_TIMEOUT_MS }: ListOptions = {},
): Promise<{ files: WalkedFile[]; skipped: SkippedFile[] }> {
  const realRoot = realpathSync.native(rootDir);
  // An empty glob is the whole tree to git, so it would pull in every ignored file.
  const included = include.filter((glob) => !/^\s*(\.\/)?\s*$/.test(glob));
  const excluded = excludeMatcher(exclude);
  const files: WalkedFile[] = [];
  const skipped: SkippedFile[] = [];

  for (const relativePath of new Set(await candidatePaths(rootDir, included, gitTimeoutMs))) {
    const absolutePath = path.join(rootDir, relativePath);
    const skip = (reason: string) => skipped.push({ path: relativePath, reason });

    let real: string;
    let stat: Stats;
    try {
      real = realpathSync.native(absolutePath);
      stat = await fs.stat(real);
    } catch (err) {
      // Deleted but still in the index, or a broken link: nothing to report.
      const { code } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') skip('unreadable');
      continue;
    }

    const fromRoot = path.relative(realRoot, real);
    if (fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) {
      skip('links outside the root');
      continue;
    }
    // Submodules, nested repositories and links to folders.
    if (!stat.isFile()) continue;

    // A link inside the root must not give its target another name.
    const names = [relativePath, fromRoot.split(path.sep).join('/')];
    if (names.some((name) => name.split('/').includes('.git'))) continue;
    if (names.some(excluded)) {
      skip('excluded');
      continue;
    }

    const base = path.posix.basename(relativePath);
    const extension = path.posix.extname(base).toLowerCase();
    const fileType = FILE_TYPES[extension];
    const reason = names.map(secretNameReason).find(Boolean)
      ?? (LOCK_FILES.has(base) ? 'lock file' : null)
      ?? (/\.min\.(js|css)$/.test(base) ? 'minified' : null)
      ?? (fileType ? null : 'unsupported file type')
      ?? (stat.size > MAX_FILE_SIZE ? 'larger than 1 MB' : null);
    if (reason) {
      skip(reason);
      continue;
    }
    if (stat.size === 0) continue;

    files.push({ absolutePath, realPath: real, relativePath, extension, fileType, size: stat.size, mtimeMs: stat.mtimeMs });
  }

  return { files, skipped };
}

export type SourceRead = { bytes: Buffer; text: string } | { reason: string };

// One read for the secret check and for whatever is stored: a file that changes in
// between cannot get an unscanned version into the index.
export async function readSource(file: WalkedFile): Promise<SourceRead> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file.realPath);
  } catch {
    return { reason: 'unreadable' };
  }
  // It may have grown or been emptied since it was listed.
  if (bytes.length > MAX_FILE_SIZE) return { reason: 'larger than 1 MB' };
  if (bytes.length === 0) return { reason: 'empty' };
  if (bytes.includes(0)) return { reason: 'binary' };
  const text = bytes.toString('utf-8');
  const reason = secretContentReason(text, file.extension);
  return reason ? { reason } : { bytes, text };
}

export async function listFiles(
  rootDir: string,
  options: ListOptions = {},
): Promise<{ files: WalkedFile[]; skipped: SkippedFile[] }> {
  const listed = await listPaths(rootDir, options);
  const files: WalkedFile[] = [];
  for (const file of listed.files) {
    const read = await readSource(file);
    if ('reason' in read) listed.skipped.push({ path: file.relativePath, reason: read.reason });
    else files.push(file);
  }
  return { files, skipped: listed.skipped };
}

export async function walkFiles(rootDir: string): Promise<WalkedFile[]> {
  return (await listFiles(rootDir)).files;
}
