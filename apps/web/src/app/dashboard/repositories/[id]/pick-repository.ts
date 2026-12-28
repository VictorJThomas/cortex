// Shared by the page (server) and the view (client).
export type Repository = {
  id: string;
  name: string | null;
  githubFullName: string | null;
  defaultBranch: string | null;
  status: string;
  statusMessage: string | null;
  lastError: string | null;
  canReembed: boolean;
  embedEnabled: boolean;
  fileCount: number | null;
  chunkCount: number | null;
  indexedAt: string | null;
  lastSyncedAt: string | null;
};

export const pickRepository = (body: unknown) => (body as { repository?: Repository } | null)?.repository;
