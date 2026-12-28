// Access rules for every API route. Adding a route means adding it to ROUTES.
import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { computeCost } from '@cortex/shared/pricing';
import {
  startTestApp, createUser, createOwner, createRepo, createWorkspace, LLM_USAGE,
  type TestApp, type Owner,
} from './setup';

type Call = { method?: string; path: string; body?: unknown };

type Rule =
  | { access: 'public'; call: () => Call }
  // Needs a session; acts only on the caller's own data.
  | { access: 'session'; call: (a: Owner) => Call; read?: boolean }
  // Takes a resource id. `call` uses the owner's ids; `attacks` are what another user tries.
  | { access: 'resource'; call: (a: Owner) => Call; attacks?: (a: Owner, b: Owner) => Call[]; read?: number };

const ask = (path: string, repositoryId: string, conversationId?: string): Call =>
  ({ method: 'POST', path, body: { repositoryId, conversationId, question: 'what is here?' } });

const ROUTES: Record<string, Rule> = {
  'GET /health': { access: 'public', call: () => ({ path: '/health' }) },
  'GET /me': { access: 'session', call: () => ({ path: '/me' }), read: true },
  'DELETE /me/auth/disconnect': { access: 'session', call: () => ({ method: 'DELETE', path: '/me/auth/disconnect' }) },
  'GET /repositories': { access: 'session', call: () => ({ path: '/repositories' }), read: true },
  'POST /repositories': {
    access: 'session',
    call: () => ({ method: 'POST', path: '/repositories', body: { githubUrl: 'https://github.com/test/new' } }),
  },
  'GET /repositories/:id': { access: 'resource', call: (a) => ({ path: `/repositories/${a.repoId}` }), read: 200 },
  'GET /repositories/:id/status': { access: 'resource', call: (a) => ({ path: `/repositories/${a.repoId}/status` }), read: 200 },
  'GET /repositories/:id/tree': { access: 'resource', call: (a) => ({ path: `/repositories/${a.repoId}/tree` }), read: 200 },
  'GET /repositories/:id/file': { access: 'resource', call: (a) => ({ path: `/repositories/${a.repoId}/file?path=${a.marker}.ts` }), read: 200 },
  'POST /repositories/:id/retry-embedding': {
    access: 'resource',
    call: (a) => ({ method: 'POST', path: `/repositories/${a.failedRepoId}/retry-embedding` }),
  },
  'GET /chunks/:repositoryId': { access: 'resource', call: (a) => ({ path: `/chunks/${a.repoId}` }), read: 200 },
  'POST /retrieve': {
    access: 'resource',
    call: (a) => ({ method: 'POST', path: '/retrieve', body: { repositoryId: a.repoId, query: 'content' } }),
  },
  'POST /agent/ask': {
    access: 'resource',
    call: (a) => ask('/agent/ask', a.repoId),
    attacks: (a, b) => [
      ask('/agent/ask', a.repoId),
      ask('/agent/ask', b.repoId, a.conversationId),
      ask('/agent/ask', a.repoId, a.conversationId),
    ],
  },
  'GET /conversations': { access: 'resource', call: (a) => ({ path: `/conversations?repositoryId=${a.repoId}` }), read: 200 },
  'GET /conversations/:id': { access: 'resource', call: (a) => ({ path: `/conversations/${a.conversationId}` }), read: 200 },
  'POST /chat/stream': {
    access: 'resource',
    call: (a) => ask('/chat/stream', a.repoId),
    attacks: (a, b) => [
      ask('/chat/stream', a.repoId),
      ask('/chat/stream', b.repoId, a.conversationId),
      ask('/chat/stream', a.repoId, a.conversationId),
    ],
  },
  // 204: the fixture turn is already complete.
  'GET /chat/stream/resume': { access: 'resource', call: (a) => ({ path: `/chat/stream/resume?turnId=${a.turnId}` }), read: 204 },
  'POST /chat/stream/cancel': {
    access: 'resource',
    call: (a) => ({ method: 'POST', path: '/chat/stream/cancel', body: { turnId: a.turnId } }),
  },
  // Without repositoryId the list is scoped to the caller, so it needs no attack of its own.
  'GET /evals/runs': { access: 'resource', call: (a) => ({ path: `/evals/runs?repositoryId=${a.repoId}` }), read: 200 },
  'GET /evals/runs/:id': { access: 'resource', call: (a) => ({ path: `/evals/runs/${a.runId}` }), read: 200 },
  'GET /evals/runs/:id/results/:resultId': {
    access: 'resource',
    call: (a) => ({ path: `/evals/runs/${a.runId}/results/${a.resultId}` }),
    // Also the owner's question asked for through the attacker's own run.
    attacks: (a, b) => [
      { path: `/evals/runs/${a.runId}/results/${a.resultId}` },
      { path: `/evals/runs/${b.runId}/results/${a.resultId}` },
    ],
    read: 200,
  },
  'GET /workspaces': { access: 'session', call: () => ({ path: '/workspaces' }), read: true },
  'PUT /workspaces/active': {
    access: 'resource',
    call: (a) => ({ method: 'PUT', path: '/workspaces/active', body: { workspaceId: a.workspaceId } }),
  },
  'GET /workspaces/:id/usage': { access: 'resource', call: (a) => ({ path: `/workspaces/${a.workspaceId}/usage` }), read: 200 },
};

let t: TestApp;

before(async () => { t = await startTestApp(); });
// So one test that reaches an LLM does not fail every later one.
beforeEach(() => { t.llmCalls.length = 0; t.externalCalls.length = 0; });
after(async () => { await t?.close(); });

async function send(call: Call, cookie?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (call.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await t.app.request(call.path, {
    method: call.method ?? 'GET',
    headers,
    body: call.body === undefined ? undefined : JSON.stringify(call.body),
  });
  return { status: res.status, text: await res.text() };
}

/** Everything another user could have changed. */
async function snapshot(owners: Owner[]) {
  const { db, schema, redis, queue } = t;
  const { inArray, asc } = schema;
  const repoIds = owners.flatMap((o) => [o.repoId, o.failedRepoId]);
  const userIds = owners.map((o) => o.id);
  const jobs = [
    ...(await queue.ingestionQueue.getJobs(['waiting', 'delayed', 'active'])),
    ...(await queue.embedQueue.getJobs(['waiting', 'delayed', 'active'])),
  ];
  const conversations = await db.select().from(schema.conversations)
    .where(inArray(schema.conversations.userId, userIds)).orderBy(asc(schema.conversations.id));
  return {
    users: await db.select().from(schema.users).where(inArray(schema.users.id, userIds)).orderBy(asc(schema.users.id)),
    repositories: await db.select().from(schema.repositories)
      .where(inArray(schema.repositories.id, repoIds)).orderBy(asc(schema.repositories.id)),
    conversations,
    messages: await db.select().from(schema.messages)
      .where(inArray(schema.messages.conversationId, conversations.map((c) => c.id))).orderBy(asc(schema.messages.id)),
    usage: await db.select().from(schema.workspaceUsage)
      .where(inArray(schema.workspaceUsage.workspaceId, owners.map((o) => o.workspaceId))),
    cancelled: await Promise.all(owners.map((o) => redis.exists(`turn:${o.turnId}:cancel`))),
    jobs: jobs.filter((j) => repoIds.includes(j.data.repositoryId)).map((j) => j.id),
  };
}

function assertNoLlm() {
  assert.deepEqual(t.llmCalls, [], 'an LLM was called');
  assert.deepEqual(t.externalCalls, [], 'an external host was called');
}

async function setSpent(workspaceId: string, costUsd: number) {
  await t.db.insert(t.schema.workspaceUsage)
    .values({ workspaceId, day: new Date().toISOString().slice(0, 10), costUsd });
}

describe('route table', () => {
  it('lists every registered route and nothing else', () => {
    const registered = t.app.routes
      // `use()` registers method ALL with a (c, next) function; those are middleware.
      .filter((r) => !(r.method === 'ALL' && r.handler.length >= 2))
      .map((r) => `${r.method} ${r.path}`);
    assert.deepEqual([...new Set(registered)].sort(), Object.keys(ROUTES).sort());
  });
});

describe('without a session', () => {
  let a: Owner;
  before(async () => { a = await createOwner(t, 'anon-target'); });

  for (const [name, rule] of Object.entries(ROUTES)) {
    if (rule.access === 'public') continue;
    it(`${name} returns 401`, async () => {
      const res = await send(rule.call(a));
      assert.equal(res.status, 401);
      assert.ok(!res.text.includes(a.marker));
    });
  }
});

describe('another user', () => {
  let a: Owner;
  let b: Owner;
  before(async () => {
    a = await createOwner(t, 'victim');
    b = await createOwner(t, 'attacker');
  });

  for (const [name, rule] of Object.entries(ROUTES)) {
    if (rule.access !== 'resource') continue;
    it(`${name} returns 404 and writes nothing`, async () => {
      for (const call of rule.attacks?.(a, b) ?? [rule.call(a)]) {
        const before_ = await snapshot([a, b]);
        const res = await send(call, b.cookie);
        const detail = `${call.method ?? 'GET'} ${call.path} ${JSON.stringify(call.body ?? {})}`;
        assert.equal(res.status, 404, detail);
        assert.ok(!res.text.includes(a.marker), `response has the owner's content: ${detail}`);
        assert.deepEqual(await snapshot([a, b]), before_, `something was written: ${detail}`);
      }
      assertNoLlm();
    });
  }

  it('sees none of it in the unfiltered lists', async () => {
    for (const path of ['/repositories', '/evals/runs', '/workspaces', '/me']) {
      const res = await send({ path }, b.cookie);
      assert.equal(res.status, 200, path);
      assert.ok(!res.text.includes(a.marker), path);
    }
  });
});

describe('owner', () => {
  let a: Owner;
  before(async () => { a = await createOwner(t, 'owner'); });

  for (const [name, rule] of Object.entries(ROUTES)) {
    if (rule.access === 'public' || !rule.read) continue;
    it(`${name} succeeds`, async () => {
      const res = await send(rule.call(a), a.cookie);
      assert.equal(res.status, rule.access === 'resource' ? rule.read : 200, res.text);
    });
  }

  it('health is public and reports the test services as up', async () => {
    assert.equal((await send({ path: '/health' })).status, 200);
  });
});

describe('malformed input', () => {
  let a: Owner;
  before(async () => { a = await createOwner(t, 'malformed'); });

  const cases: [number, string, (a: Owner) => Call][] = [
    [404, 'chunks id', () => ({ path: '/chunks/nope' })],
    [400, 'negative page', (o) => ({ path: `/chunks/${o.repoId}?page=-1` })],
    [400, 'fractional page', (o) => ({ path: `/chunks/${o.repoId}?page=1.5` })],
    [400, 'text page', (o) => ({ path: `/chunks/${o.repoId}?page=abc` })],
    [400, 'huge page', (o) => ({ path: `/chunks/${o.repoId}?page=99999999999999999999` })],
    [404, 'repository id', () => ({ path: '/repositories/nope' })],
    [404, 'status id', () => ({ path: '/repositories/nope/status' })],
    [404, 'retry id', () => ({ method: 'POST', path: '/repositories/nope/retry-embedding' })],
    [404, 'conversation list id', () => ({ path: '/conversations?repositoryId=nope' })],
    [404, 'conversation id', () => ({ path: '/conversations/nope' })],
    [404, 'eval list id', () => ({ path: '/evals/runs?repositoryId=nope' })],
    [404, 'eval run id', () => ({ path: '/evals/runs/nope' })],
    [404, 'eval result id', (o) => ({ path: `/evals/runs/${o.runId}/results/nope` })],
    [404, 'chat repository id', () => ask('/chat/stream', 'nope')],
    [404, 'chat conversation id', (o) => ask('/chat/stream', o.repoId, 'nope')],
    [400, 'chat question type', (o) => ({ method: 'POST', path: '/chat/stream', body: { repositoryId: o.repoId, question: 7 } })],
    [400, 'chat null body', () => ({ method: 'POST', path: '/chat/stream', body: null })],
    [404, 'resume turn id', () => ({ path: '/chat/stream/resume?turnId=nope' })],
    [404, 'cancel turn id', () => ({ method: 'POST', path: '/chat/stream/cancel', body: { turnId: 'nope' } })],
    [400, 'cancel null body', () => ({ method: 'POST', path: '/chat/stream/cancel', body: null })],
    [404, 'active workspace id', () => ({ method: 'PUT', path: '/workspaces/active', body: { workspaceId: 'nope' } })],
    [400, 'active workspace null body', () => ({ method: 'PUT', path: '/workspaces/active', body: null })],
    [404, 'usage workspace id', () => ({ path: '/workspaces/nope/usage' })],
    [200, 'usage days', () => ({ path: '/workspaces/current/usage?days=abc' })],
  ];

  for (const [status, label, call] of cases) {
    it(`${label} returns ${status}`, async () => {
      const res = await send(call(a), a.cookie);
      assert.equal(res.status, status, res.text);
      assertNoLlm();
    });
  }
});

describe('spend limits', () => {
  it('/agent/ask returns 402 once the repository workspace is over the daily cap', async () => {
    const a = await createOwner(t, 'capped');
    await setSpent(a.workspaceId, 100);
    const res = await send(ask('/agent/ask', a.repoId), a.cookie);
    assert.equal(res.status, 402, res.text);
    assert.match(res.text, /Daily cap reached \(\$100\.00 \/ \$5\)/);
    assertNoLlm();
  });

  it('/agent/ask shares the chat rate limit', async () => {
    const user = await createUser(t, 'chatty');
    for (let i = 0; i < 20; i++) {
      assert.equal((await send(ask('/agent/ask', randomUUID()), user.cookie)).status, 404);
    }
    assert.equal((await send(ask('/agent/ask', randomUUID()), user.cookie)).status, 429);
    assert.equal((await send(ask('/chat/stream', randomUUID()), user.cookie)).status, 429);
    assertNoLlm();
  });

  it('retry-embedding is limited to 5 per hour', async () => {
    const user = await createUser(t, 'retrier');
    const call: Call = { method: 'POST', path: `/repositories/${randomUUID()}/retry-embedding` };
    for (let i = 0; i < 5; i++) assert.equal((await send(call, user.cookie)).status, 404);
    assert.equal((await send(call, user.cookie)).status, 429);
  });
});

describe('two workspaces', () => {
  it('lists and creates in the active one, and reads by id from either', async () => {
    const user = await createUser(t, 'member');
    const first = user.workspaceId;
    const second = await createWorkspace(t, user.id, 'member-second');
    const inFirst = await createRepo(t, first, 'in-first', 'failed');
    const inSecond = await createRepo(t, second, 'in-second');

    const listed = async () => (JSON.parse((await send({ path: '/repositories' }, user.cookie)).text)
      .repositories as { id: string }[]).map((r) => r.id);
    const activate = (workspaceId: string) =>
      send({ method: 'PUT', path: '/workspaces/active', body: { workspaceId } }, user.cookie);

    assert.equal((await activate(second)).status, 200);
    assert.deepEqual(await listed(), [inSecond]);

    const created = await send(
      { method: 'POST', path: '/repositories', body: { githubUrl: 'https://github.com/test/created' } },
      user.cookie,
    );
    assert.equal(created.status, 201, created.text);
    assert.equal(JSON.parse(created.text).repository.workspaceId, second);

    assert.equal((await send({ path: `/repositories/${inFirst}` }, user.cookie)).status, 200);
    const retried = await send({ method: 'POST', path: `/repositories/${inFirst}/retry-embedding` }, user.cookie);
    assert.equal(retried.status, 200, retried.text);

    assert.equal((await activate(first)).status, 200);
    assert.deepEqual(await listed(), [inFirst]);
  });
});

// Last: it is the only test that is meant to reach the (stubbed) LLM.
describe('/agent/ask by the owner', () => {
  it('answers, records the cost, and continues the conversation', async () => {
    const a = await createOwner(t, 'asker');
    const calls = t.llmCalls.length;

    const first = await send(ask('/agent/ask', a.repoId), a.cookie);
    assert.equal(first.status, 200, first.text);
    const { conversationId } = JSON.parse(first.text);
    const second = await send(ask('/agent/ask', a.repoId, conversationId), a.cookie);
    assert.equal(second.status, 200, second.text);
    assert.equal(t.llmCalls.length, calls + 2);

    const [usage] = await t.db.select().from(t.schema.workspaceUsage)
      .where(t.schema.eq(t.schema.workspaceUsage.workspaceId, a.workspaceId));
    const one = computeCost(
      LLM_USAGE.input_tokens, LLM_USAGE.cache_read_input_tokens, LLM_USAGE.output_tokens,
      'claude-sonnet-4-6', LLM_USAGE.cache_creation_input_tokens,
    );
    assert.equal(usage.requestCount, 2);
    assert.ok(Math.abs(usage.costUsd - 2 * one) < 1e-12);
    assert.deepEqual(t.externalCalls, []);
  });
});
