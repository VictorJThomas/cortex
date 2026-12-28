/**
 * The one way to make a pack, for the CLI and the MCP server: search, assemble, log
 * (02-target-architecture.md section 5.4). assemble() stays pure.
 */
import { randomUUID } from 'node:crypto';
import { db, contextPacks, repositories, and, eq, inArray, assertScope, resolveScope, type Scope } from '@cortex/db';
import { retrieve, type CurrentRule, type Voyage } from '@cortex/embeddings';
import { createLogger } from '@cortex/shared/logger';
import { voyageCost } from '@cortex/shared/pricing';
import { assemble, type ContextPack } from './assemble';
import { loadPackInfo } from './load';
import { DEFAULT_BUDGET_TOKENS, MIN_BUDGET_TOKENS, STRATEGIES, type StrategyName } from './strategies';

export type BuildRequest = {
  task: string;
  /** A name of STRATEGIES. Default 'reuse'. */
  strategy?: string;
  /** Names of projects in the scope. Empty or absent: all of them. */
  projects?: readonly string[];
  budgetTokens?: number;
  /** What the caller knows about the index; shown with the pack and logged. No file text. */
  notes?: readonly string[];
  /** As in retrieve(): which files may be quoted or sent. */
  path?: (file: string, sourceId: string) => boolean;
  /** As in retrieve(). */
  current?: CurrentRule;
  /** As in retrieve(): by default from VOYAGE_API_KEY, null for none. */
  voyage?: Voyage | null;
  /** Search by keyword only: nothing is sent, whatever the projects allow. */
  keywordOnly?: boolean;
};

export type BuiltPack = ContextPack & {
  /** Absent when the pack could not be logged. */
  id?: string;
  latencyMs: number;
  /**
   * USD spent on Voyage, at list price. 0 when it was not called, null when the tokens of any
   * request are not known: a number would then be lower than what may be billed.
   */
  costUsd: number | null;
};

/** How long ago the sources were last checked, and which of them are not up to date. */
export async function freshness(scope: Scope, names: ReadonlyMap<string, string>) {
  const rows = scope.sourceIds.length === 0 ? [] : await db
    .select({
      id: repositories.id, lastSyncedAt: repositories.lastSyncedAt, lastError: repositories.lastError,
    })
    .from(repositories)
    .where(and(eq(repositories.workspaceId, scope.workspaceId), inArray(repositories.id, [...scope.sourceIds])));
  const notes: string[] = [];
  const ages: number[] = [];
  for (const { id, lastSyncedAt, lastError } of rows) {
    const project = `project "${names.get(id) ?? id}"`;
    if (lastSyncedAt) ages.push(Math.max(0, (Date.now() - lastSyncedAt.getTime()) / 1000));
    else notes.push(`${project} has never been synced`);
    // The message itself may quote a path or a file, and the notes are logged.
    if (lastError) notes.push(`${project}: the last sync reported an error, see cortex status`);
  }
  // The oldest: nothing in the pack was checked longer ago than this.
  return { notes: notes.sort(), checkedSecondsAgo: ages.length ? Math.round(Math.max(...ages)) : undefined };
}

export async function buildPack(scope: Scope, request: BuildRequest): Promise<BuiltPack> {
  assertScope(scope);
  const started = performance.now();
  // Postgres rejects a NUL byte.
  const task = request.task.replaceAll('\0', '');
  const budgetTokens = request.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  if (!task.trim()) throw new Error('The task is empty');
  if (!Number.isInteger(budgetTokens) || budgetTokens < MIN_BUDGET_TOKENS) {
    throw new RangeError(`budgetTokens must be an integer of at least ${MIN_BUDGET_TOKENS}`);
  }
  const strategyName = request.strategy ?? 'reuse';
  if (!Object.hasOwn(STRATEGIES, strategyName)) {
    throw new Error(`Unknown strategy "${strategyName}". Valid: ${Object.keys(STRATEGIES).join(', ')}`);
  }
  const strategy = STRATEGIES[strategyName as StrategyName];

  const { sources } = await loadPackInfo(scope, []);
  const names = new Map(sources.map((s) => [s.sourceId, s.name]));
  const requested = request.projects ?? [];
  let searched = scope;
  if (requested.length > 0) {
    const ids = requested.map((name) => {
      const source = sources.find((s) => s.name === name);
      if (!source) {
        const known = sources.map((s) => s.name).sort().join(', ') || 'none';
        throw new Error(`No project named "${name}". Known: ${known}`);
      }
      return source.sourceId;
    });
    // A part of a scope that was already allowed.
    const narrowed = await resolveScope({ mode: 'local', workspaceId: scope.workspaceId, sourceIds: ids });
    if (!narrowed) throw new Error('A project was removed while the pack was being made');
    searched = narrowed;
  }

  const how = request.keywordOnly ? { ...strategy.retrieve, mode: 'bm25' as const, rerank: false } : strategy.retrieve;

  let spent = 0;
  let unreported = 0; // calls that have said nothing yet
  let unknown = false;
  const { evidence, degraded } = await retrieve(searched, task, {
    ...how,
    voyage: request.keywordOnly ? null : request.voyage,
    path: request.path,
    current: request.current,
    onVoyageCall: () => {
      unreported++;
      let first = true;
      return ({ model, tokens }) => {
        if (first) unreported--;
        first = false;
        if (tokens === null) unknown = true;
        else spent += voyageCost(model, tokens);
      };
    },
  });
  const info = await loadPackInfo(searched, evidence);
  const fresh = await freshness(searched, names);
  const input = {
    task, evidence, ...info, strategy, budgetTokens,
    // Only the first few are shown: what the search could not do comes first, then what the
    // caller knows of the index, then its age.
    degraded: [...degraded, ...request.notes ?? [], ...fresh.notes],
    projectsNamed: requested.length > 0,
    checkedSecondsAgo: fresh.checkedSecondsAgo,
  };
  const id = randomUUID();
  const pack = assemble({ ...input, packId: id });
  const latencyMs = Math.round(performance.now() - started);
  const costUsd = unknown || unreported > 0 ? null : spent;

  const notLogged = (details: object): BuiltPack => {
    createLogger('context').warn(details, 'The pack was not logged, so it has no id');
    return { ...assemble(input), latencyMs, costUsd };
  };
  try {
    const logged = await db.transaction(async (tx) => {
      // `cortex remove` promises that the paths of a project are gone: its rows are held, so
      // that it waits for this write, or this write finds them gone.
      const held = searched.sourceIds.length === 0 ? [] : await tx
        .select({ id: repositories.id })
        .from(repositories)
        .where(and(eq(repositories.workspaceId, searched.workspaceId), inArray(repositories.id, [...searched.sourceIds])))
        .for('share');
      if (held.length < searched.sourceIds.length) return false;
      await tx.insert(contextPacks).values({
        id,
        workspaceId: searched.workspaceId,
        strategy: pack.strategy,
        task,
        scope: {
          sourceIds: searched.sourceIds,
          projects: searched.sourceIds.map((sourceId) => names.get(sourceId) ?? sourceId),
          projectsNamed: requested.length > 0,
        },
        config: {
          ...pack.config,
          budgetTokens: pack.budgetTokens,
          retrieve: how,
          maxPointers: strategy.maxPointers,
        },
        // The symbol is a name from the file: it stays out.
        items: pack.items.map(({ symbol: _, ...item }) => item),
        excluded: pack.excluded,
        tokens: pack.tokens,
        latencyMs,
        costUsd,
        degraded: pack.degraded,
      });
      return true;
    });
    if (!logged) return notLogged({ reason: 'a project was removed' });
  } catch (err) {
    // Not the message: it holds the SQL and its values.
    const { code } = ((err as Error).cause ?? err) as NodeJS.ErrnoException;
    return notLogged({ code });
  }
  return { ...pack, id, latencyMs, costUsd };
}
