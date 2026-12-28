import { and, eq } from 'drizzle-orm';
import { db } from './client';
import { repositories, workspaceMembers } from './schema';

// Not exported as a value, so only this module can build one. The private member stops an
// object literal, or a spread of a real scope, from type-checking as a Scope.
class ResolvedScope {
  declare private readonly resolved: true;
  constructor(readonly workspaceId: string, readonly sourceIds: readonly string[]) {}
}

/** The sources a query may read. Only resolveScope() makes one. */
export type Scope = ResolvedScope;

// The type stops a mistake at compile time; this stops a copy or parsed JSON at run time.
const issued = new WeakSet<Scope>();

export function assertScope(scope: Scope): void {
  if (!issued.has(scope)) throw new Error('Not a scope made by resolveScope()');
}

export type ScopeRequest =
  // A signed-in caller. Omit sourceIds for every source of the workspace.
  | { mode: 'hosted'; userId: string; workspaceId: string; sourceIds?: readonly string[] }
  // The local machine: no users, the configured projects are the allowlist.
  | { mode: 'local'; workspaceId: string; sourceNames: readonly string[] }
  // Local tools that already hold the id of a source, such as evals and the CLI.
  | { mode: 'local'; workspaceId: string; sourceIds: readonly string[] };

/**
 * Null means "not found": the caller is not a member, or something requested is outside
 * the workspace. Nothing is dropped silently, and an empty list stays empty.
 */
export async function resolveScope(request: ScopeRequest): Promise<Scope | null> {
  const { workspaceId } = request;

  if (request.mode === 'hosted') {
    const [member] = await db
      .select({ userId: workspaceMembers.userId })
      .from(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, request.userId)))
      .limit(1);
    if (!member) return null;
  }

  const sources = await db
    .select({ id: repositories.id, name: repositories.name })
    .from(repositories)
    .where(eq(repositories.workspaceId, workspaceId));
  const byName = 'sourceNames' in request;
  const allowed = new Map(sources.map((s) => [byName ? s.name : s.id, s.id]));
  const requested = byName ? request.sourceNames : request.sourceIds ?? sources.map((s) => s.id);

  const sourceIds: string[] = [];
  for (const key of new Set(requested)) {
    const id = allowed.get(key);
    if (!id) return null;
    sourceIds.push(id);
  }
  const scope = new ResolvedScope(workspaceId, sourceIds);
  issued.add(scope);
  return scope;
}
