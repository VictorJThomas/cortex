import { pgTable, uuid, text, timestamp, integer, primaryKey, index, uniqueIndex, customType, jsonb, doublePrecision, boolean } from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

// Auth.js tables — names match Auth.js DrizzleAdapter expectations
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name'),
  email: text('email').unique().notNull(),
  emailVerified: timestamp('email_verified', { mode: 'date' }),
  image: text('image'),
  // Last workspace the user selected. Plain uuid (no FK) to avoid circular
  // table-ordering; membership is validated at read time in requireAuth.
  activeWorkspaceId: uuid('active_workspace_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const accounts = pgTable('accounts', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  provider: text('provider').notNull(),
  providerAccountId: text('provider_account_id').notNull(),
  refresh_token: text('refresh_token'),
  access_token: text('access_token'),
  expires_at: integer('expires_at'),
  token_type: text('token_type'),
  scope: text('scope'),
  id_token: text('id_token'),
  session_state: text('session_state'),
}, (account) => ({
  compoundKey: primaryKey({ columns: [account.provider, account.providerAccountId] }),
}));

export const sessions = pgTable('sessions', {
  sessionToken: text('session_token').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
});

export const verificationTokens = pgTable('verification_tokens', {
  identifier: text('identifier').notNull(),
  token: text('token').notNull(),
  expires: timestamp('expires', { mode: 'date' }).notNull(),
}, (vt) => ({
  compoundKey: primaryKey({ columns: [vt.identifier, vt.token] }),
}));

// Cortex domain tables
export const workspaces = pgTable('workspaces', {
  id: uuid('id').defaultRandom().primaryKey(),
  ownerId: uuid('owner_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  ownerIdx: index('workspaces_owner_idx').on(table.ownerId),
}));

export const workspaceMembers = pgTable('workspace_members', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role: text('role').notNull().default('member'), // 'owner' | 'admin' | 'member'
  joinedAt: timestamp('joined_at').defaultNow().notNull(),
}, (table) => ({
  compoundKey: primaryKey({ columns: [table.workspaceId, table.userId] }),
}));

// Per-workspace daily spend + request tally. PK is (workspaceId, day) so each
// UTC day upserts a single row. `day` is a 'YYYY-MM-DD' text key.
export const workspaceUsage = pgTable('workspace_usage', {
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  day: text('day').notNull(), // UTC 'YYYY-MM-DD', or 'hold:<id>' while a turn is running
  costUsd: doublePrecision('cost_usd').notNull().default(0),
  requestCount: integer('request_count').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  compoundKey: primaryKey({ columns: [table.workspaceId, table.day] }),
}));

// Relations (for type-safe joins later)
export const usersRelations = relations(users, ({ many }) => ({
  accounts: many(accounts),
  sessions: many(sessions),
  workspaces: many(workspaces),
  memberships: many(workspaceMembers),
}));

export const workspacesRelations = relations(workspaces, ({ one, many }) => ({
  owner: one(users, { fields: [workspaces.ownerId], references: [users.id] }),
  members: many(workspaceMembers),
}));

// Custom pgvector type — we'll use it next week, but define it now to avoid a migration churn
export const vector = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return 'vector(1024)';
  },
  toDriver(value: number[]) {
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string) {
    return value.slice(1, -1).split(',').map(Number);
  },
});

export const repositories = pgTable('repositories', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  // Nullable only so that rows written by code predating this column stay valid.
  name: text('name'),
  kind: text('kind').notNull().default('github'), // 'github' | 'local'
  rootPath: text('root_path'), // local sources
  // Defaults to true for GitHub sources; code that creates a local source sets false.
  embedEnabled: boolean('embed_enabled').notNull().default(true),
  lastSyncedAt: timestamp('last_synced_at'),
  lastError: text('last_error'),
  githubFullName: text('github_full_name'), // "honojs/hono"; null for local sources
  githubUrl: text('github_url'),
  defaultBranch: text('default_branch'),
  sourceType: text('source_type').notNull().default('manual_clone'), // 'manual_clone' | 'github_app'
  installationId: text('installation_id'), // Phase 2
  lastSyncedCommitSha: text('last_synced_commit_sha'),
  // Local sources: what of the config the index was last synced for. Null: never recorded.
  // Empty: a sync for another config has started since.
  syncedConfig: text('synced_config'),
  status: text('status').notNull().default('pending'), // 'pending' | 'cloning' | 'chunking' | 'embedding' | 'ready' | 'failed'
  statusMessage: text('status_message'),
  fileCount: integer('file_count'),
  chunkCount: integer('chunk_count'),
  indexedAt: timestamp('indexed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  workspaceIdx: index('repositories_workspace_idx').on(table.workspaceId),
  uniqueName: uniqueIndex('repositories_workspace_name_unique').on(table.workspaceId, table.githubFullName),
  uniqueSourceName: uniqueIndex('repositories_workspace_source_name_unique').on(table.workspaceId, table.name),
}));

// Whole source files; chunks are derived from them.
export const documents = pgTable('documents', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  fileType: text('file_type').notNull(), // 'code' | 'markdown' | 'config'
  language: text('language'),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  size: integer('size').notNull(),
  mtimeMs: doublePrecision('mtime_ms'), // fs.Stats.mtimeMs has a fraction
  sourceRef: text('source_ref'), // commit SHA, or null for a working copy
  indexedAt: timestamp('indexed_at').defaultNow().notNull(),
}, (table) => ({
  uniquePath: uniqueIndex('documents_repo_path_unique').on(table.repositoryId, table.path),
}));

export const chunks = pgTable('chunks', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  documentId: uuid('document_id').references(() => documents.id, { onDelete: 'cascade' }),
  filePath: text('file_path').notNull(),
  fileType: text('file_type').notNull(), // 'code' | 'markdown' | 'config'
  language: text('language'),
  symbolName: text('symbol_name'),
  symbolKind: text('symbol_kind'), // 'function' | 'class' | 'method' | 'heading' | 'block'
  startLine: integer('start_line').notNull(),
  // Position among the chunks of one very long line, which all share a start line.
  part: integer('part').notNull().default(0),
  endLine: integer('end_line').notNull(),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  tokenCount: integer('token_count'),
  embedding: vector('embedding'),
  embeddedAt: timestamp('embedded_at'),
  embedModel: text('embed_model'),
  embedHash: text('embed_hash'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  repoIdx: index('chunks_repo_idx').on(table.repositoryId),
  repoPathIdx: index('chunks_repo_path_idx').on(table.repositoryId, table.filePath),
  documentIdx: index('chunks_document_idx').on(table.documentId), // for the cascade
  // For idempotent re-ingestion in Phase 2
  uniqueChunk: uniqueIndex('chunks_unique_position').on(table.repositoryId, table.filePath, table.startLine, table.part),
}));

export const ingestionJobs = pgTable('ingestion_jobs', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  status: text('status').notNull().default('queued'), // 'queued' | 'running' | 'completed' | 'failed'
  bullJobId: text('bull_job_id'), // BullMQ job ID for lookups
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  error: text('error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  repoIdx: index('ingestion_jobs_repo_idx').on(table.repositoryId),
}));

export const conversations = pgTable('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  title: text('title'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  userRepoIdx: index('conversations_user_repo_idx').on(table.userId, table.repositoryId),
}));

export const messages = pgTable('messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id').notNull().references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role').notNull(), // 'user' | 'assistant'
  content: text('content').notNull(),
  // 'complete' | 'streaming' | 'error'. Assistant rows are inserted as
  // 'streaming' before generation and finalized after; 'streaming' rows are a
  // resumable in-flight turn (see chat-stream resume). User rows are always 'complete'.
  status: text('status').notNull().default('complete'),
  model: text('model'), // pricing/model id for assistant turns (e.g. 'deepseek-chat')
  trace: jsonb('trace'),
  retrievedChunkIds: uuid('retrieved_chunk_ids').array(),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  cacheReadTokens: integer('cache_read_tokens'),
  cacheWriteTokens: integer('cache_write_tokens'),
  iterations: integer('iterations'),
  latencyMs: integer('latency_ms'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
  convIdx: index('messages_conv_idx').on(table.conversationId, table.createdAt),
}));

// Eval harness tables (Week 6)
export const evalDatasets = pgTable('eval_datasets', {
  id: uuid('id').defaultRandom().primaryKey(),
  repositoryId: uuid('repository_id').notNull().references(() => repositories.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  description: text('description'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({ repoIdx: index('eval_datasets_repo_idx').on(t.repositoryId) }));

export const evalExamples = pgTable('eval_examples', {
  id: uuid('id').defaultRandom().primaryKey(),
  datasetId: uuid('dataset_id').notNull().references(() => evalDatasets.id, { onDelete: 'cascade' }),
  question: text('question').notNull(),
  referenceAnswer: text('reference_answer'),
  goldenChunkIds: uuid('golden_chunk_ids').array(),
  goldenFiles: text('golden_files').array(),
  goldenAnchors: jsonb('golden_anchors'), // [{ path, quote }]
  tags: text('tags').array(),
  difficulty: text('difficulty'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({ datasetIdx: index('eval_examples_dataset_idx').on(t.datasetId) }));

export const evalRuns = pgTable('eval_runs', {
  id: uuid('id').defaultRandom().primaryKey(),
  datasetId: uuid('dataset_id').notNull().references(() => evalDatasets.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  config: jsonb('config').notNull(),
  gitSha: text('git_sha'),
  startedAt: timestamp('started_at').defaultNow().notNull(),
  finishedAt: timestamp('finished_at'),
  exampleCount: integer('example_count'),
  summary: jsonb('summary'),
}, (t) => ({ datasetIdx: index('eval_runs_dataset_idx').on(t.datasetId) }));

export const evalResults = pgTable('eval_results', {
  id: uuid('id').defaultRandom().primaryKey(),
  runId: uuid('run_id').notNull().references(() => evalRuns.id, { onDelete: 'cascade' }),
  exampleId: uuid('example_id').notNull().references(() => evalExamples.id, { onDelete: 'cascade' }),
  retrievedChunkIds: uuid('retrieved_chunk_ids').array(),
  retrievalMetrics: jsonb('retrieval_metrics'),
  answer: text('answer'),
  trace: jsonb('trace'),
  judgeScores: jsonb('judge_scores'),
  latencyMs: integer('latency_ms'),
  retrievalLatencyMs: integer('retrieval_latency_ms'),
  tokensIn: integer('tokens_in'),
  tokensOut: integer('tokens_out'),
  cacheReadTokens: integer('cache_read_tokens'),
  costUsd: doublePrecision('cost_usd'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  runIdx: index('eval_results_run_idx').on(t.runId),
  exampleIdx: index('eval_results_example_idx').on(t.exampleId),
}));

// One row per assembled context pack. Items keep paths and lines, because chunk ids change.
export const contextPacks = pgTable('context_packs', {
  id: uuid('id').defaultRandom().primaryKey(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  strategy: text('strategy').notNull(),
  task: text('task').notNull(),
  scope: jsonb('scope').notNull(),
  config: jsonb('config').notNull(),
  items: jsonb('items').notNull(),
  excluded: jsonb('excluded').notNull(),
  tokens: integer('tokens').notNull(),
  latencyMs: integer('latency_ms').notNull(),
  costUsd: doublePrecision('cost_usd'), // null when something was spent and the amount is not known
  degraded: text('degraded').array().notNull().default([]),
  verdict: text('verdict'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({ workspaceIdx: index('context_packs_workspace_idx').on(t.workspaceId) }));
