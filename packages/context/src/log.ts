/**
 * The pack log (context_packs): what was chosen for a task and why, without any text of the
 * files. It explains a pack on its own, since a re-index gives every chunk a new id.
 */
import { db, contextPacks, and, eq, sql, assertScope, type Scope } from '@cortex/db';
import type { ExcludedItem, PackItem } from './assemble';

/** An item without its symbol, which is a name taken from the file. */
export type LoggedItem = Omit<PackItem, 'symbol'>;
export type Verdict = 'good' | 'bad';

export type PackRecord = Omit<typeof contextPacks.$inferSelect, 'scope' | 'config' | 'items' | 'excluded'> & {
  scope: { sourceIds: string[]; projects: string[]; projectsNamed: boolean };
  config: Record<string, unknown>;
  items: LoggedItem[];
  excluded: ExcludedItem[];
};

/** The pack of the workspace whose id starts with this. Throws when there is none, or several. */
export async function findPack(scope: Scope, idPrefix: string): Promise<PackRecord> {
  assertScope(scope);
  const prefix = idPrefix.toLowerCase();
  const none = () => new Error(`No pack with an id that starts with "${idPrefix}"`);
  // Only what an id is made of, so nothing in it acts as a wildcard.
  if (!/^[0-9a-f-]{1,36}$/.test(prefix)) throw none();
  const found = await db.select().from(contextPacks)
    .where(and(eq(contextPacks.workspaceId, scope.workspaceId), sql`${contextPacks.id}::text like ${`${prefix}%`}`))
    .orderBy(contextPacks.id)
    .limit(6);
  if (found.length === 0) throw none();
  if (found.length > 1) {
    const listed = found.slice(0, 5).map((p) => p.id).join(', ');
    throw new Error(`${found.length > 5 ? 'More than 5' : found.length} packs start with "${idPrefix}": ${listed}. Give more of the id`);
  }
  return found[0] as PackRecord;
}

/** Says whether a pack was useful. It can be said again. Returns the whole id. */
export async function setVerdict(scope: Scope, idPrefix: string, verdict: string): Promise<string> {
  if (verdict !== 'good' && verdict !== 'bad') throw new Error(`The verdict is good or bad, not "${verdict}"`);
  const { id } = await findPack(scope, idPrefix);
  await db.update(contextPacks).set({ verdict })
    .where(and(eq(contextPacks.workspaceId, scope.workspaceId), eq(contextPacks.id, id)));
  return id;
}
