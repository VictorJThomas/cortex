import { db, repositories, resolveScope, eq, type Scope } from '@cortex/db';
import { VoyageClient, EMBED_MODEL, RERANK_MODEL, type RetrieveMode, type RetrieveOptions } from '@cortex/embeddings';

/** A run can wait for a rate limit, unlike a person at a search box. */
export function patientRetrieval(): Pick<RetrieveOptions, 'voyage' | 'patient'> {
  const key = process.env.VOYAGE_API_KEY;
  return { voyage: key ? new VoyageClient(key) : null, patient: true };
}

/** The models a run in this mode calls, for its stored configuration. */
export function modelsUsed(mode: RetrieveMode) {
  return {
    ...((mode === 'vector' || mode === 'hybrid' || mode === 'full') && { embedModel: EMBED_MODEL }),
    ...(mode === 'full' && { rerankModel: RERANK_MODEL }),
  };
}

/** Evals run on the operator's machine, over the one source of a dataset. */
export async function evalScope(repositoryId: string): Promise<Scope> {
  const [repo] = await db
    .select({ workspaceId: repositories.workspaceId })
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  const scope = repo && await resolveScope({ mode: 'local', workspaceId: repo.workspaceId, sourceIds: [repositoryId] });
  if (!scope) throw new Error(`Repository not found: ${repositoryId}`);
  return scope;
}
