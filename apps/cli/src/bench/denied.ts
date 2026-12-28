// The files of a project folder that the index refuses, for the agent's deny rules: it must
// not read in any condition what Cortex would not show. Secret names, .git and `exclude` are
// rules of their own (claude.ts); these are the ones found by looking.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hasDotGit, listFiles, listPaths } from '@cortex/indexer';

export type Denied = { path: string; folder: boolean };

const exec = promisify(execFile);

async function git(root: string, args: string[]): Promise<string[]> {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
  const { stdout, stderr } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args],
    { env: { ...env, LC_ALL: 'C' }, maxBuffer: 1 << 28, timeout: 60_000 });
  // git only warns about a folder it cannot open: what is in it would stay readable.
  if (stderr.includes('could not open directory')) throw new Error(`Listing failed: ${stderr.trim()}`);
  return stdout.split('\0').filter(Boolean);
}

const IGNORED = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];

/** Ignored by git, apart from what `include` names; a folder that holds none of that is one entry. */
async function ignored(root: string, include: readonly string[]): Promise<Denied[]> {
  const specs = include.filter((glob) => !/^\s*(\.\/)?\s*$/.test(glob)).map((glob) => `:(glob)${glob}`);
  const wanted = specs.length === 0 ? [] : await git(root, [...IGNORED, '--', ...specs]);
  const kept = new Set(wanted);
  const holdsWanted = (folder: string) => wanted.some((file) => file.startsWith(folder));
  const out = new Map<string, Denied>();
  const deny = (entry: string) => {
    const folder = entry.endsWith('/');
    const path = folder ? entry.slice(0, -1) : entry;
    out.set(path, { path, folder });
  };
  for (const entry of await git(root, [...IGNORED, '--directory'])) {
    // './' when the whole folder is ignored by a repository above it.
    const prefix = entry === './' ? '' : entry;
    if (!entry.endsWith('/')) {
      if (!kept.has(entry)) deny(entry);
    } else if (!holdsWanted(prefix)) {
      deny(prefix || './');
    } else {
      const inside = await git(root, prefix ? [...IGNORED, '--', `:(literal)${prefix}`] : IGNORED);
      for (const file of inside.filter((f) => !kept.has(f))) {
        // The highest folder below this one that holds nothing wanted, or the file itself.
        let at = file.indexOf('/', prefix.length);
        while (at !== -1 && holdsWanted(file.slice(0, at + 1))) at = file.indexOf('/', at + 1);
        deny(at === -1 ? file : file.slice(0, at + 1));
      }
    }
  }
  return [...out.values()];
}

export async function deniedPaths(
  { root, include = [], exclude = [] }: { root: string; include?: string[]; exclude?: string[] },
): Promise<Denied[]> {
  // Refused for what is in them: what reading them refuses beyond what their names already do.
  const named = (await listPaths(root, { include, exclude })).skipped;
  const byName = new Set(named.map((s) => s.path));
  // Excluded paths outside ASCII are also denied as they are spelled: that a rule folds such a
  // letter the way the index does is less sure than for a to z.
  const spelled = named.filter((s) => s.reason === 'excluded' && /[^\x00-\x7f]/.test(s.path));
  const out: Denied[] = [...spelled, ...(await listFiles(root, { include, exclude })).skipped
    .filter((s) => !byName.has(s.path))].map((s) => ({ path: s.path, folder: false }));
  if (!hasDotGit(root)) return out;
  // Repositories inside this one, whose files the index does not take.
  const submodules = (await git(root, ['ls-files', '-z', '-s'])).filter((line) => line.startsWith('160000'))
    .map((line) => ({ path: line.slice(line.indexOf('\t') + 1), folder: true }));
  const nested = (await git(root, ['ls-files', '-z', '--others', '--exclude-standard']))
    .filter((entry) => entry.endsWith('/')).map((entry) => ({ path: entry.slice(0, -1), folder: true }));
  return [...out, ...await ignored(root, include), ...submodules, ...nested];
}
