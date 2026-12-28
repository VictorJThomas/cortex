/** `name` is set for sources that are not on GitHub, which have no full name. */
export type RepoName = { name?: string | null; githubFullName: string | null };

export const repoName = (repo: RepoName) => repo.name ?? repo.githubFullName ?? 'Unnamed repository';

// The worker's two counted messages (progressMessage in apps/worker/src/ingest.ts). Anchored,
// so that a ratio quoted inside an error message is not taken for progress.
const PROGRESS = /^(?:Indexed (\d+)\/(\d+) files|Embedding chunks: (\d+)\/(\d+))$/;

export function progressOf(message: string | null): { done: number; total: number } | null {
  const match = message?.match(PROGRESS);
  if (!match) return null;
  const total = Number(match[2] ?? match[4]);
  return total > 0 ? { done: Math.min(Number(match[1] ?? match[3]), total), total } : null;
}

/** The line under an unfinished repository. `stuck`: it has been pending for a while. */
export function statusText(status: string, message: string | null, stuck: boolean): string {
  if (message) return message;
  if (status !== 'pending') return status;
  return stuck ? 'Waiting for a worker' : 'Waiting to start';
}

/** What to announce after a refresh: the repositories whose status changed. */
export function statusChanges(
  before: (RepoName & { id: string; status: string })[],
  after: (RepoName & { id: string; status: string })[],
): string {
  const seen = new Map(before.map((r) => [r.id, r.status]));
  return after
    .filter((r) => seen.has(r.id) && seen.get(r.id) !== r.status)
    .map((r) => `${repoName(r)}: ${r.status}`)
    .join('. ');
}

/**
 * Call when a request starts, and call the result when its response arrives: it is false
 * if a request that started later has already answered.
 */
export function createSequence() {
  let started = 0;
  let applied = 0;
  return () => {
    const mine = ++started;
    return () => {
      if (mine < applied) return false;
      applied = mine;
      return true;
    };
  };
}
