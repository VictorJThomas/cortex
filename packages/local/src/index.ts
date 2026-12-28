// What the CLI and the local server share: the local database, the rows that match the config,
// and one sync of a project. Nothing here imports the database when this module loads: open()
// has to set its URL first.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  configPath, loadConfig, localDatabaseUrl, DEFAULT_DATABASE_URL, type LocalProject,
} from '@cortex/shared/local-config';
import { excludeMatcher } from '@cortex/indexer';
import type { Embedder, SyncResult } from '@cortex/indexer/sync';

const OWNER_EMAIL = 'local@cortex.invalid';
const WORKSPACE_SLUG = 'cortex-local';
const CONFIG_LOCK_WAIT_MS = 10_000;
// Postgres refused the login or has no such database: the config is wrong.
const WRONG_LOGIN = new Set(['28P01', '28000', '3D000']);
// Nothing answered, it is still starting or stopping, or the connection broke.
const NO_SERVER = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ECONNABORTED',
  'CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', '57P01', '57P03',
]);

type Database = typeof import('@cortex/db');
export type Local = { t: Database; workspaceId: string };

// A failed query's own message is its SQL: the server's answer is in the cause.
const reason = (err: unknown) =>
  ((err as Error).cause ?? err) as NodeJS.ErrnoException;

/** Whether an error says that the database cannot be reached. */
export const isDatabaseDown = (err: unknown) => NO_SERVER.has(reason(err).code ?? '');

/** The database could not be opened. `kind` says who has to do something about it. */
export class DatabaseError extends Error {
  constructor(message: string, readonly kind: 'down' | 'login' | 'changed' | 'other') {
    super(message);
  }
}

// The client is made when the database module is first imported, and keeps that address.
let openedUrl: string | undefined;

const configuredUrl = () => localDatabaseUrl(loadConfig().databaseUrl ?? DEFAULT_DATABASE_URL);

/** Throws once the config names another database than the one this process has a client for. */
export function assertSameDatabase(): void {
  if (openedUrl !== undefined && configuredUrl() !== openedUrl) {
    throw new DatabaseError('databaseUrl changed since the database was opened. Restart to use it', 'changed');
  }
}

/** Connects to the configured local database and creates what every local project belongs to. */
export async function open(): Promise<Local> {
  assertSameDatabase();
  const url = configuredUrl();
  const { hostname, port, pathname } = new URL(url);
  // Whatever .env.local holds is replaced before the client reads it.
  process.env.DATABASE_URL = url;
  try {
    const { migrateDatabase } = await import('@cortex/db/migrate-database');
    await migrateDatabase(url);
  } catch (err) {
    const { code = '', message } = reason(err);
    const [kind, hint] = NO_SERVER.has(code)
      ? ['down', `${code}. Start it with: docker compose up -d postgres`] as const
      : WRONG_LOGIN.has(code) ? ['login', `${message}: check databaseUrl in ${configPath()}`] as const
      : ['other', message] as const;
    throw new DatabaseError(`Cannot open the database at ${hostname}:${port}${pathname}: ${hint}`, kind);
  }

  const t = await import('@cortex/db');
  openedUrl ??= url;
  const { host, port: ports, database } = t.db.$client.options;
  if (host[0] !== hostname || ports[0] !== Number(port) || database !== pathname.slice(1)) {
    throw new Error('The database client was opened before the local config was read');
  }

  // Each insert gives way to a row that exists, so two first runs at once end with one of each.
  await t.db.insert(t.users).values({ email: OWNER_EMAIL, name: 'Local' }).onConflictDoNothing();
  const [user] = await t.db.select({ id: t.users.id }).from(t.users).where(t.eq(t.users.email, OWNER_EMAIL));
  await t.db.insert(t.workspaces).values({ ownerId: user.id, name: 'Local', slug: WORKSPACE_SLUG }).onConflictDoNothing();
  const [workspace] = await t.db.select({ id: t.workspaces.id }).from(t.workspaces)
    .where(t.eq(t.workspaces.slug, WORKSPACE_SLUG));
  await t.db.insert(t.workspaceMembers).values({ workspaceId: workspace.id, userId: user.id, role: 'owner' })
    .onConflictDoNothing();
  return { t, workspaceId: workspace.id };
}

/** Another command held the config for too long. Trying again is all there is to do. */
export class ConfigBusy extends Error {}

/**
 * Held while the config is changed, or read and applied to the database. Never while a
 * folder is indexed or a question waits, so a short wait is enough.
 */
export async function withConfigLock<T>({ t }: Local, run: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
  let lock = await t.tryAdvisoryLock('cortex:config');
  while (!lock && Date.now() < deadline) {
    await sleep(100);
    lock = await t.tryAdvisoryLock('cortex:config');
  }
  if (!lock) throw new ConfigBusy('Another cortex command is changing the config. Try again');
  try {
    return await run();
  } finally {
    await lock.release();
  }
}

export const rowsOf = ({ t, workspaceId }: Local) => t.db.select().from(t.repositories)
  .where(t.and(t.eq(t.repositories.workspaceId, workspaceId), t.eq(t.repositories.kind, 'local')));

/**
 * What of a project's config decides which files its index holds, apart from `exclude`, which
 * is applied when the index is read.
 */
const fingerprint = ({ root, include = [] }: LocalProject) =>
  `config:${createHash('sha256').update(JSON.stringify([root, [...include].sort()])).digest('hex')}`;

// The answers of one sync's index, so that the requests between two syncs find each file out once.
const kept = new Map<string, { sync: number; verdicts: Map<string, boolean> }>();

function keptVerdicts(root: string, exclude: string[], syncedAt: Date) {
  const key = JSON.stringify([root, exclude]);
  let entry = kept.get(key);
  if (entry?.sync !== syncedAt.getTime()) kept.set(key, (entry = { sync: syncedAt.getTime(), verdicts: new Map() }));
  return entry.verdicts;
}

/**
 * Which indexed files the project's `exclude` still allows; undefined when it has none.
 * As in a sync, a link must not give an excluded file another name. With `syncedAt`, the time
 * of the sync that made the index, answers are kept until the next one.
 */
export function allowedFiles(
  { root, exclude = [] }: LocalProject, syncedAt?: Date,
): ((file: string) => boolean) | undefined {
  if (exclude.length === 0) return undefined;
  const excluded = excludeMatcher(exclude);
  let realRoot: string | undefined;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    // No folder, so no links to follow: the path alone decides.
    realRoot = undefined;
  }
  // Resolving every file costs a second per 10,000 of them, so each folder is listed once and
  // only a path through a link is resolved. Null: not listable, so the path is resolved.
  const folders = new Map<string, Map<string, boolean> | null>();
  const linksOf = (folder: string) => {
    let entries = folders.get(folder);
    if (entries === undefined) {
      try {
        entries = new Map(readdirSync(path.join(root, folder), { withFileTypes: true })
          .map((entry) => [entry.name, entry.isSymbolicLink()]));
      } catch {
        entries = null;
      }
      folders.set(folder, entries);
    }
    return entries;
  };
  const mayBeLinked = (file: string) => {
    let folder = '';
    for (const name of file.split('/')) {
      const entries = linksOf(folder);
      let link = entries?.get(name);
      // Not listed under this name: deleted, or written in another case.
      if (link === undefined) return true;
      const here = folder ? `${folder}/${name}` : name;
      if (link) {
        // Windows lists cloud placeholders as links too: ask once which this is.
        try {
          link = lstatSync(path.join(root, here)).isSymbolicLink();
        } catch {
          return true;
        }
        if (link) return true;
        entries!.set(name, false);
      }
      folder = here;
    }
    return false;
  };
  const realName = (file: string) => {
    if (realRoot === undefined || !mayBeLinked(file)) return file;
    try {
      return path.relative(realRoot, realpathSync.native(path.join(root, file))).split(path.sep).join('/');
    } catch {
      return file; // Deleted, or not readable.
    }
  };
  const verdicts = syncedAt ? keptVerdicts(root, exclude, syncedAt) : new Map<string, boolean>();
  return (file) => {
    let verdict = verdicts.get(file);
    if (verdict === undefined) {
      verdict = !excluded(file);
      const real = verdict ? realName(file) : file;
      if (real !== file) verdict = !excluded(real);
      verdicts.set(file, verdict);
    }
    return verdict;
  };
}

/** The row of a configured project, created or brought up to date. */
export async function ensureSource({ t, workspaceId }: Local, project: LocalProject) {
  const values = { kind: 'local', rootPath: project.root, embedEnabled: project.embed === true };
  const synced = t.repositories.syncedConfig;
  const [row] = await t.db.insert(t.repositories)
    .values({ workspaceId, name: project.name, ...values })
    .onConflictDoUpdate({
      target: [t.repositories.workspaceId, t.repositories.name],
      // A config that is not the one last synced: what was recorded does not hold any more.
      set: {
        ...values,
        syncedConfig: t.sql`case when ${synced} is null or ${synced} = ${fingerprint(project)} then ${synced} else '' end`,
      },
    })
    .returning({ id: t.repositories.id });
  return row.id;
}

/**
 * Makes the rows match the config, so that embeddings switched off there hold from now on.
 * Returns the configured projects.
 */
export function matchConfig(local: Local): Promise<LocalProject[]> {
  return withConfigLock(local, async () => {
    const { projects } = loadConfig();
    for (const project of projects) await ensureSource(local, project);
    return projects;
  });
}

type View = {
  /** Every project of the config. */
  configured: string[];
  /** Those asked for that may be read, and the scope of exactly them. */
  names: string[];
  scope: import('@cortex/db').Scope;
  notes: string[];
  path?: (file: string, sourceId: string) => boolean;
  /** The same rule, and consent to send, read from the config again: it may have been edited since. */
  current: import('@cortex/embeddings').CurrentRule;
};

/**
 * What may be read of the projects asked for (all by default), by the config as it is now,
 * whatever the syncs are doing: a changed root or include leaves a project out until it is
 * indexed again, and `path` applies each `exclude`.
 */
export async function viewOf(local: Local, requested?: readonly string[]): Promise<View> {
  const { t } = local;
  const configured = await matchConfig(local);
  const rows = await rowsOf(local);
  const { EMBED_MODEL } = await import('@cortex/shared/voyage-models');
  const names: string[] = [];
  const notes: string[] = [];
  const filters = new Map<string, (file: string) => boolean>();
  const readable = new Map<string, string>(); // row id to project name
  for (const project of configured) {
    if (requested?.length && !requested.includes(project.name)) continue;
    const row = rows.find((r) => r.name === project.name);
    const about = `project "${project.name}"`;
    const failed = row?.lastError ? '; the last sync reported an error, see cortex status' : '';
    if (!row?.lastSyncedAt) {
      notes.push(`${about} has never been synced${failed}`);
    } else if (row.syncedConfig === null) {
      notes.push(`${about} has to be indexed again once and is left out until then${failed}`);
    } else if (row.syncedConfig !== fingerprint(project)) {
      notes.push(`${about} changed in the config and is left out until it is indexed again${failed}`);
    } else {
      names.push(project.name);
      readable.set(row.id, project.name);
      const allowed = allowedFiles(project, row.lastSyncedAt);
      if (allowed) filters.set(row.id, allowed);
      if (project.embed !== true) continue;
      const [older] = await t.db.select({ id: t.chunks.id }).from(t.chunks).where(t.and(
        t.eq(t.chunks.repositoryId, row.id),
        t.sql`${t.chunks.embedding} is not null and ${t.chunks.embedModel} is distinct from ${EMBED_MODEL}`,
      )).limit(1);
      if (older) notes.push(`${about}: semantic search misses text of an older model until you run pnpm cortex sync`);
    }
  }
  const scope = await t.resolveScope({ mode: 'local', workspaceId: local.workspaceId, sourceNames: names });
  if (!scope) throw new Error('A project was removed while the answer was being made. Try again');
  const path = filters.size === 0 ? undefined
    : (file: string, sourceId: string) => filters.get(sourceId)?.(file) ?? true;
  const current = () => {
    const now = new Map<string, { send: boolean; allowed: (file: string) => boolean }>();
    const projects = loadConfig().projects;
    for (const [sourceId, name] of readable) {
      const project = projects.find((p) => p.name === name);
      const row = rows.find((r) => r.id === sourceId)!;
      if (!project || row.syncedConfig !== fingerprint(project)) continue;
      now.set(sourceId, { send: project.embed === true, allowed: allowedFiles(project, row.lastSyncedAt!) ?? (() => true) });
    }
    return {
      read: (file: string, sourceId: string) => now.get(sourceId)?.allowed(file) ?? false,
      send: (sourceId: string) => now.get(sourceId)?.send ?? false,
    };
  };
  return { configured: configured.map((p) => p.name), names, scope, notes, path, current };
}

async function embedderFor(project: LocalProject): Promise<Embedder> {
  const { VoyageClient, EMBED_MODEL } = await import('@cortex/embeddings');
  return {
    model: EMBED_MODEL,
    // The config is read again before every request, so that switching embeddings off
    // or removing the project during a sync stops what has not been sent yet.
    async embed(texts, confirm) {
      const beforeRequest = async () => {
        const now = loadConfig().projects.find((p) => p.name === project.name);
        if (now?.embed !== true || fingerprint(now) !== fingerprint(project)) {
          throw new Error('Embeddings were turned off for this project');
        }
        await confirm?.();
      };
      await beforeRequest();
      const key = process.env.VOYAGE_API_KEY;
      if (!key) throw new Error('VOYAGE_API_KEY is not set');
      return new VoyageClient(key).embed(texts, 'document', { beforeRequest });
    },
  };
}

/** One sync of a configured project. Null when it is no longer in the config. */
export async function syncProject(
  local: Local,
  name: string,
  // background: nobody asked for this sync, so it does not pay to embed everything again.
  options: { full?: boolean; background?: boolean; onStart?: (project: LocalProject) => void } = {},
): Promise<{ project: LocalProject; result: SyncResult } | null> {
  const { t } = local;
  // The entry is read again, and its row written, while no other command can change it.
  const current = await withConfigLock(local, async () => {
    const project = loadConfig().projects.find((p) => p.name === name);
    return project && { project, id: await ensureSource(local, project) };
  });
  if (!current) return null;
  const { project, id } = current;
  options.onStart?.(project);
  const { syncSource } = await import('@cortex/indexer/sync');
  const result = await syncSource({ id, root: project.root }, {
    files: { include: project.include, exclude: project.exclude },
    embedder: await embedderFor(project),
    reread: options.full,
    onlyUnembedded: options.background,
    syncedAs: fingerprint(project),
    allowed: () => {
      const now = loadConfig().projects.find((p) => p.name === name);
      return allowedFiles(now ?? project) ?? (() => true);
    },
  });
  if (result.status === 'synced') {
    await t.db.update(t.repositories)
      .set({ status: 'ready', fileCount: result.fileCount, chunkCount: result.chunkCount, indexedAt: new Date() })
      .where(t.eq(t.repositories.id, id));
  }
  return { project, result };
}
