// Shared test environment. Sets every variable the app reads before importing it,
// so nothing comes from .env files or from the shell that runs the tests.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';

const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

function localUrl(name: string, fallback: string): string {
  const url = process.env[name] ?? fallback;
  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.includes(host)) {
    throw new Error(`${name} points to "${host}". Tests only run against localhost or 127.0.0.1.`);
  }
  return url;
}

const DATABASE_URL = localUrl('TEST_DATABASE_URL', 'postgres://cortex:cortex_test@127.0.0.1:5434/cortex_test');
const REDIS_URL = localUrl('TEST_REDIS_URL', 'redis://127.0.0.1:6381');

Object.assign(process.env, {
  DATABASE_URL,
  REDIS_URL,
  AUTH_SECRET: 'test',
  AUTH_GITHUB_ID: 'test',
  AUTH_GITHUB_SECRET: 'test',
  ANTHROPIC_API_KEY: 'test',
  VOYAGE_API_KEY: 'test',
  OPENCODE_API_KEY: 'test',
  DAILY_CAP_USD: '5',
  LOG_LEVEL: 'silent',
});

const NOT_RUNNING = 'Test services are not reachable. Start them with `pnpm test:services`.';

export const LLM_USAGE = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 };

// The LLM SDKs do not use global fetch, so they get a local stand-in that counts calls.
async function startLlmStub() {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_test', type: 'message', role: 'assistant', model: 'test',
        content: [{ type: 'text', text: 'stub answer' }],
        stop_reason: 'end_turn', stop_sequence: null, usage: LLM_USAGE,
      }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  });
  return { url, calls, close };
}

// Spelled out because TypeScript cannot name the inferred type of `db` (TS2742).
export type TestApp = {
  app: typeof import('../src/app').app;
  db: typeof import('@cortex/db').db;
  redis: typeof import('../src/lib/redis').redis;
  queue: typeof import('@cortex/queue');
  schema: typeof import('@cortex/db');
  llmCalls: string[];
  externalCalls: string[];
  close: () => Promise<void>;
};

/** `openAiUrl` replaces the stand-in for the OpenAI-compatible provider: the agent reads it once. */
export async function startTestApp({ openAiUrl }: { openAiUrl?: string } = {}): Promise<TestApp> {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 3000, retryStrategy: () => null });
  probe.on('error', () => { /* reported by the rejected connect() below */ });
  try {
    await probe.connect();
    await probe.ping();
  } catch (cause) {
    probe.disconnect();
    throw new Error(`${NOT_RUNNING} (redis)`, { cause });
  }
  await probe.quit();

  // Whatever gets opened is registered here: a failed start has to close it too,
  // or the open handles keep the test file from ever exiting.
  const cleanups: (() => unknown)[] = [];
  async function close() {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  }

  try {
    const dbModule = await import('@cortex/db');
    const { db } = dbModule;
    cleanups.push(() => db.$client.end());
    try {
      await db.execute(dbModule.sql`select 1`);
    } catch (cause) {
      throw new Error(`${NOT_RUNNING} (postgres)`, { cause });
    }

    // Test files run in parallel and share this database, and drizzle does not lock
    // while migrating. A session lock needs its own connection to be released on it.
    const { migrate } = await import('drizzle-orm/postgres-js/migrator');
    const lock = await db.$client.reserve();
    try {
      await lock`select pg_advisory_lock(hashtext('cortex-test-migrate'))`;
      try {
        await migrate(db, { migrationsFolder: resolve(__dirname, '../../../packages/db/migrations') });
      } finally {
        await lock`select pg_advisory_unlock(hashtext('cortex-test-migrate'))`;
      }
    } finally {
      lock.release();
    }

    const llm = await startLlmStub();
    cleanups.push(llm.close);
    process.env.ANTHROPIC_BASE_URL = llm.url;
    process.env.OPENCODE_BASE_URL = openAiUrl ?? llm.url;

    const realFetch = globalThis.fetch;
    const externalCalls: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (LOCAL_HOSTS.includes(url.hostname)) return realFetch(input, init);
      externalCalls.push(url.href);
      throw new Error(`Tests must not call ${url.hostname}`);
    };
    cleanups.push(() => { globalThis.fetch = realFetch; });

    const { redis } = await import('../src/lib/redis');
    cleanups.push(() => redis.quit());
    const queue = await import('@cortex/queue');
    cleanups.push(() => queue.embedQueue.close());
    cleanups.push(() => queue.ingestionQueue.close());
    cleanups.push(() => queue.ingestionQueueEvents.close());
    const { app } = await import('../src/app');

    return { app, db, redis, queue, schema: dbModule, llmCalls: llm.calls, externalCalls, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────
// Everything gets random ids, so tests never depend on each other or on a clean database.

export async function createUser(t: TestApp, label: string) {
  const { db, schema } = t;
  const tag = randomUUID();
  const [user] = await db.insert(schema.users).values({ name: label, email: `${tag}@test.local` }).returning();
  const workspaceId = await createWorkspace(t, user.id, label);
  const token = randomUUID();
  await db.insert(schema.sessions).values({ sessionToken: token, userId: user.id, expires: new Date(Date.now() + 3_600_000) });
  return { id: user.id, workspaceId, cookie: `authjs.session-token=${token}` };
}

export async function createWorkspace(t: TestApp, ownerId: string, label: string) {
  const { db, schema } = t;
  const [ws] = await db.insert(schema.workspaces)
    .values({ ownerId, name: `${label} workspace`, slug: `test-${randomUUID()}` })
    .returning();
  await db.insert(schema.workspaceMembers).values({ workspaceId: ws.id, userId: ownerId, role: 'owner' });
  return ws.id;
}

export async function createRepo(t: TestApp, workspaceId: string, name: string, status = 'ready') {
  const [repo] = await t.db.insert(t.schema.repositories).values({
    workspaceId, githubFullName: `test/${name}`, githubUrl: `https://github.com/test/${name}`, status,
  }).returning();
  return repo.id;
}

/** What an agent tool is handed for a repository. */
export async function toolContext(repositoryId: string): Promise<import('@cortex/agent').ToolContext> {
  const { db, repositories, resolveScope, eq } = await import('@cortex/db');
  const [repo] = await db.select().from(repositories).where(eq(repositories.id, repositoryId));
  const scope = await resolveScope({ mode: 'local', workspaceId: repo.workspaceId, sourceIds: [repo.id] });
  if (!scope) throw new Error(`No scope for ${repositoryId}`);
  return { scope, repositoryId, userId: 'test' };
}

/** A user with a repository of each status and one row of everything that hangs off it. */
export async function createOwner(t: TestApp, label: string) {
  const { db, schema } = t;
  // Appears in every piece of content, so a leak is easy to spot in a response body.
  const marker = `CONTENT-${label}-${randomUUID()}`;
  const user = await createUser(t, label);
  const repoId = await createRepo(t, user.workspaceId, `${marker}-ready`);
  const failedRepoId = await createRepo(t, user.workspaceId, `${marker}-failed`, 'failed');
  const [chunk] = await db.insert(schema.chunks).values({
    repositoryId: repoId, filePath: `${marker}.ts`, fileType: 'code', symbolName: marker,
    startLine: 1, endLine: 2, content: `// ${marker}`, contentHash: marker,
  }).returning();
  const [conversation] = await db.insert(schema.conversations)
    .values({ repositoryId: repoId, userId: user.id, title: marker }).returning();
  await db.insert(schema.messages).values({ conversationId: conversation.id, role: 'user', content: marker });
  const [turn] = await db.insert(schema.messages)
    .values({ conversationId: conversation.id, role: 'assistant', content: marker }).returning();
  const [dataset] = await db.insert(schema.evalDatasets).values({ repositoryId: repoId, name: marker }).returning();
  const [example] = await db.insert(schema.evalExamples).values({ datasetId: dataset.id, question: marker }).returning();
  const [run] = await db.insert(schema.evalRuns).values({ datasetId: dataset.id, name: marker, config: {} }).returning();
  const [result] = await db.insert(schema.evalResults)
    .values({ runId: run.id, exampleId: example.id, answer: marker }).returning();

  return {
    ...user, marker, repoId, failedRepoId, chunkId: chunk.id,
    conversationId: conversation.id, turnId: turn.id, runId: run.id, resultId: result.id,
  };
}

export type Owner = Awaited<ReturnType<typeof createOwner>>;
