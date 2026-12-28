// What a request does before it reads anything: the config again, the database, the rows that
// match the config, a sync check, and a scope.
import {
  assertSameDatabase, matchConfig, open, syncProject, viewOf, ConfigBusy, DatabaseError, isDatabaseDown, type Local,
} from '@cortex/local';
import { field } from '@cortex/context/render';
import { configPath, loadConfig, type LocalProject } from '@cortex/shared/local-config';
import { createLogger } from '@cortex/shared/logger';
import { createSyncer } from './sync';
import type { Scope } from '@cortex/db';

export const log = createLogger('mcp');

/** Search by keyword only and without a Voyage client, also where a project has embed: true. */
export const KEYWORD_ONLY = process.argv.includes('--keyword-only');
if (KEYWORD_ONLY) delete process.env.VOYAGE_API_KEY;
/** Answer from the index as it is: this process starts no sync. */
const FROZEN = process.argv.includes('--frozen');

/** A message meant for the caller. Anything else that is thrown is not shown. */
export class Refusal extends Error {}

const code = (err: unknown) => (((err as Error).cause ?? err) as NodeJS.ErrnoException).code;

let opening: Promise<Local> | undefined;
// A failure is forgotten, so the next request tries again.
const local = async () => {
  assertSameDatabase();
  return (opening ??= open().catch((err) => {
    opening = undefined;
    throw err;
  }));
};

const sync = createSyncer({
  async run(name) {
    const synced = await syncProject(await local(), name, { background: true });
    return synced?.result.status === 'busy' ? 'busy' : 'done';
  },
  // The message of a failure can quote a folder or a file: the source row keeps it for
  // `cortex status`, and it is not repeated here.
  onError: (name, err) => log.warn({ project: name, code: code(err) }, 'Sync failed'),
});

const targets = (projects: LocalProject[]) => projects.map(({ name, root, include, exclude, embed }) =>
  ({ name, key: JSON.stringify([root, include, exclude, embed]) }));

function configured(): LocalProject[] {
  try {
    return loadConfig().projects;
  } catch (err) {
    const message = (err as Error).message.replaceAll(configPath(), 'config.json');
    throw new Refusal(`The Cortex config is not valid: ${message}. Fix config.json in the .cortex folder, then call again.`);
  }
}

/** The names to search: those asked for, or all. An unknown one is an error that lists the valid ones. */
function choose(projects: LocalProject[], requested: readonly string[] | undefined): string[] {
  const names = projects.map((p) => p.name);
  if (names.length === 0) {
    throw new Refusal('Cortex has no projects yet. Add one in the Cortex folder with: pnpm cortex add <folder>');
  }
  if (!requested?.length) return names;
  const unknown = requested.find((name) => !names.includes(name));
  if (unknown !== undefined) {
    const known = names.map((name) => field(name, 100)).join(', ');
    throw new Refusal(`No project named "${field(unknown, 100)}". Known: ${known}`);
  }
  return [...new Set(requested)];
}

/**
 * The scope of one request, the files of it that may be read, and what has to be said about
 * how current it is. `names` are the projects in it.
 */
export async function prepare(requested?: readonly string[]): Promise<{
  local: Local; scope: Scope; names: string[]; notes: string[]; path?: (file: string, sourceId: string) => boolean;
  current: Awaited<ReturnType<typeof viewOf>>['current'];
}> {
  choose(configured(), requested);
  const connected = await local();
  const projects = await matchConfig(connected);
  const asked = choose(projects, requested);
  const { running, busy } = FROZEN ? { running: [], busy: [] } : await sync(targets(projects), asked);
  // After the wait, so that it is the config as it is when the index is read.
  const { scope, names, notes, path, current } = await viewOf(connected, asked);
  const state = (name: string, what: string, then: string) =>
    `project "${name}" ${what}${names.includes(name) ? `: this answer uses ${then}` : ''}`;
  return {
    local: connected,
    scope,
    names,
    path,
    current,
    notes: [
      ...notes,
      ...running.map((name) => state(name, 'is being indexed now', 'the index as it is')),
      ...busy.map((name) => state(name, 'is being synced by another process', 'the current index')),
    ],
  };
}

/** The sync at start. A database that is off is reported by the first request. */
export async function warmUp() {
  try {
    const projects = configured();
    if (projects.length === 0) return;
    await matchConfig(await local());
    if (FROZEN) return;
    await sync(targets(projects), []);
  } catch (err) {
    log.warn({ code: code(err) }, 'Cortex is not ready yet');
  }
}

const DATABASE_DOWN = 'The Cortex database is not reachable. Start it in the Cortex folder with: '
  + 'docker compose up -d postgres, then call again.';

/** What to tell the caller: a next step, never a stack, SQL, a connection string or a folder. */
export function explain(err: unknown): string {
  if (err instanceof Refusal) return err.message;
  if (err instanceof ConfigBusy) return 'Another Cortex command is changing the config. Call again.';
  // Whatever broke, the next request starts from a fresh look at the database.
  opening = undefined;
  if ((err instanceof DatabaseError && err.kind === 'down') || isDatabaseDown(err)) return DATABASE_DOWN;
  if (err instanceof DatabaseError && err.kind === 'changed') {
    return 'databaseUrl in config.json changed since this server opened the database. Restart the Cortex server.';
  }
  if (err instanceof DatabaseError && err.kind === 'login') {
    return 'The Cortex database refused the login or does not exist. Check databaseUrl in config.json in the .cortex folder.';
  }
  log.error({ code: code(err), errType: (err as Error)?.name }, 'Request failed');
  return 'Cortex could not answer because of an internal error. In the Cortex folder, check it with: pnpm cortex status';
}
