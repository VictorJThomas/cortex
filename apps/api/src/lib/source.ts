import { db, repositories, resolveScope, eq, type Scope } from '@cortex/db';
import { isUuid } from './ids';

/** The repository and the scope that reads it, or null when the caller may not see it. */
export async function findSource(
  userId: string, repositoryId: string,
): Promise<{ repo: typeof repositories.$inferSelect; scope: Scope } | null> {
  if (!isUuid(repositoryId)) return null;
  const [repo] = await db.select().from(repositories).where(eq(repositories.id, repositoryId)).limit(1);
  if (!repo) return null;
  const scope = await resolveScope({ mode: 'hosted', userId, workspaceId: repo.workspaceId, sourceIds: [repo.id] });
  return scope ? { repo, scope } : null;
}
