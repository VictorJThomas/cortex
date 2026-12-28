/** What a pack shows that evidence does not carry. Reads only inside the scope (ADR-013). */
import { db, repositories, documents, and, eq, inArray, assertScope, type Scope } from '@cortex/db';
import type { Evidence } from '@cortex/embeddings';
import type { PackFile, PackSource } from './assemble';

export async function loadPackInfo(
  scope: Scope, evidence: readonly Evidence[],
): Promise<{ sources: PackSource[]; files: PackFile[] }> {
  assertScope(scope);
  if (scope.sourceIds.length === 0) return { sources: [], files: [] };

  const rows = await db
    .select({
      id: repositories.id, name: repositories.name,
      fullName: repositories.githubFullName, kind: repositories.kind,
    })
    .from(repositories)
    .where(and(eq(repositories.workspaceId, scope.workspaceId), inArray(repositories.id, [...scope.sourceIds])));
  const sources = rows.map((r) => ({ sourceId: r.id, name: r.name ?? r.fullName ?? r.id }));

  // Only a local file's time says when it changed: in a clone it is the time of the clone.
  const local = new Set(rows.filter((r) => r.kind === 'local').map((r) => r.id));
  const wanted = evidence.filter((e) => local.has(e.sourceId));
  if (wanted.length === 0) return { sources, files: [] };

  const found = await db
    .select({ sourceId: documents.repositoryId, path: documents.path, mtimeMs: documents.mtimeMs })
    .from(documents)
    .where(and(
      inArray(documents.repositoryId, [...new Set(wanted.map((e) => e.sourceId))]),
      inArray(documents.path, [...new Set(wanted.map((e) => e.path))]),
    ));
  const files = found.flatMap(({ sourceId, path, mtimeMs }) =>
    mtimeMs === null ? [] : [{ sourceId, path, changed: new Date(mtimeMs).toISOString().slice(0, 10) }]);
  return { sources, files };
}
