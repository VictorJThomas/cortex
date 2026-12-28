import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { computeCost } from '@cortex/shared/pricing';
import { createOwner, startTestApp, type TestApp } from './setup';

// DAILY_CAP_USD is 5 in the tests.
let t: TestApp;
before(async () => {
  t = await startTestApp();
  process.env.ANTHROPIC_BASE_URL = modelUrl = await listen();
});
after(async () => {
  model.closeAllConnections();
  model.close();
  await t.close();
});

// A model that answers only when told to, so that turns overlap.
type Held = { res: ServerResponse; stream: boolean };
let waiting: Held[] = [];
let answerAtOnce: 'answer' | 'fail' | undefined;
const usage = { input_tokens: 1000, output_tokens: 100 };
const realCost = computeCost(1000, 0, 100, 'claude-sonnet-4-6', 0);
let modelUrl = '';
const model = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const held = { res, stream: !!JSON.parse(body).stream };
    if (answerAtOnce) return reply(held, answerAtOnce);
    waiting.push(held);
    if (held.stream) {
      const send = sse(res);
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'part' } });
      // The SDK hands an event on only once more bytes follow it.
      send('ping', {});
    }
  });
});
const listen = () => new Promise<string>((done) => model.listen(0, '127.0.0.1', () => done(`http://127.0.0.1:${(model.address() as AddressInfo).port}`)));

function sse(res: ServerResponse) {
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' });
  return (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function reply({ res, stream }: Held, how: 'answer' | 'fail') {
  if (how === 'fail') {
    if (stream) sse(res)('error', { error: { type: 'overloaded_error', message: 'overloaded' } });
    else res.writeHead(400, { 'content-type': 'application/json' }).write('{"type":"error","error":{"type":"invalid_request_error","message":"no"}}');
  } else if (stream) {
    const send = sse(res);
    if (answerAtOnce) {
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'test', content: [], stop_reason: null, usage } });
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    }
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } });
    send('message_stop', {});
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'test', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }));
  }
  res.end();
}

const until = async (ready: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 300; i++) {
    if (await ready()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail('gave up waiting');
};

type Owner = Awaited<ReturnType<typeof createOwner>>;
const post = (owner: Owner, path: string, body?: object) => t.app.request(path, {
  method: 'POST',
  headers: { cookie: owner.cookie, 'content-type': 'application/json' },
  body: JSON.stringify(body ?? { repositoryId: owner.repoId, question: 'q' }),
});
const today = () => new Date().toISOString().slice(0, 10);
const spend = (owner: Owner, costUsd: number) =>
  t.db.insert(t.schema.workspaceUsage).values({ workspaceId: owner.workspaceId, day: today(), costUsd });
const rows = (owner: Owner) =>
  t.db.select().from(t.schema.workspaceUsage).where(t.schema.eq(t.schema.workspaceUsage.workspaceId, owner.workspaceId));
const holds = async (owner: Owner) => (await rows(owner)).filter((r) => r.day.startsWith('hold:'));
const spent = async (owner: Owner) => (await rows(owner)).find((r) => r.day === today())?.costUsd ?? 0;

async function settled(owner: Owner, expected: number) {
  await until(async () => (await holds(owner)).length === 0);
  assert.ok(Math.abs((await spent(owner)) - expected) < 1e-9, `spent ${await spent(owner)}, expected ${expected}`);
}

test('turns that start together are admitted only while the budget has room', async () => {
  waiting = [];
  const owner = await createOwner(t, 'cap-together');
  // Room for two running turns, not three.
  await spend(owner, 3.6);
  const paths = ['/chat/stream', '/agent/ask', '/chat/stream', '/agent/ask', '/chat/stream', '/agent/ask'];
  const responses = paths.map((path) => post(owner, path));
  let refused = 0;
  responses.forEach((res) => void Promise.resolve(res).then((r) => { if (r.status === 429) refused++; }));
  // Nothing is answered until every turn has been admitted or refused.
  await until(() => waiting.length === 2 && refused === 4);
  assert.equal((await holds(owner)).length, 2);
  waiting.forEach((held) => reply(held, 'answer'));

  const done = await Promise.all(responses);
  await Promise.all(done.map((res) => res.text()));
  assert.equal(done.filter((res) => res.status === 200).length, 2);
  assert.equal(done.filter((res) => res.status === 429).length, 4);
  await settled(owner, 3.6 + 2 * realCost);
});

test('a refusal because of running turns says so', async () => {
  waiting = [];
  const owner = await createOwner(t, 'cap-message');
  await spend(owner, 4.9);
  const first = post(owner, '/agent/ask');
  await until(() => waiting.length === 1);
  const second = await post(owner, '/chat/stream');
  assert.equal(second.status, 429);
  const body = (await second.json()) as { code: string; error: string };
  assert.equal(body.code, 'budget_held');
  assert.match(body.error, /being written/);
  reply(waiting[0], 'answer');
  assert.equal((await first).status, 200);
});

test('below the cap a lone turn is admitted, at the cap it is not', async () => {
  answerAtOnce = 'answer';
  const owner = await createOwner(t, 'cap-alone');
  await spend(owner, 4.999);
  const res = await post(owner, '/agent/ask');
  assert.equal(res.status, 200);
  assert.equal((await post(owner, '/agent/ask')).status, 402);
  assert.equal((await post(owner, '/chat/stream')).status, 402);
  await settled(owner, 4.999 + realCost);
  answerAtOnce = undefined;
});

test('one workspace at its limit does not affect another', async () => {
  waiting = [];
  const busy = await createOwner(t, 'cap-busy');
  const other = await createOwner(t, 'cap-other');
  await spend(busy, 4.9);
  const running = post(busy, '/agent/ask');
  await until(() => waiting.length === 1);
  const free = post(other, '/agent/ask');
  await until(() => waiting.length === 2);
  waiting.forEach((held) => reply(held, 'answer'));
  assert.equal((await running).status, 200);
  assert.equal((await free).status, 200);
});

test('a finished and a failed turn leave only what they used', async () => {
  for (const path of ['/chat/stream', '/agent/ask']) {
    for (const how of ['answer', 'fail'] as const) {
      answerAtOnce = how;
      const owner = await createOwner(t, `cap-${how}`);
      await (await post(owner, path)).text();
      await until(async () => (await holds(owner)).length === 0);
      const cost = await spent(owner);
      // A request the provider turned down used nothing; a stream that broke off used something.
      if (how === 'answer') await settled(owner, realCost);
      else if (path === '/agent/ask') assert.equal(cost, 0);
      else assert.ok(cost > 0 && cost < 0.01, `left ${cost}`);
    }
  }
  answerAtOnce = undefined;
});

test('a stopped turn leaves only what it used', async () => {
  waiting = [];
  const owner = await createOwner(t, 'cap-stopped');
  const res = await post(owner, '/chat/stream');
  await until(() => waiting.length === 1);
  const reader = res.body!.getReader();
  let seen = '';
  while (!seen.includes('text_delta')) seen += new TextDecoder().decode((await reader.read()).value);
  const turnId = /"turnId":"([^"]+)"/.exec(seen)![1];
  assert.equal((await post(owner, '/chat/stream/cancel', { turnId })).status, 200);
  await reader.cancel();
  // The model stays silent from here on.
  await until(async () => (await holds(owner)).length === 0);
  assert.ok((await spent(owner)) > 0 && (await spent(owner)) < 0.01);
});

test('a turn whose reader left is settled when it ends', async () => {
  waiting = [];
  const owner = await createOwner(t, 'cap-left');
  const res = await post(owner, '/chat/stream');
  await res.body!.cancel();
  await until(() => waiting.length === 1);
  assert.equal((await holds(owner)).length, 1);
  reply(waiting[0], 'answer');
  await settled(owner, realCost);
});

test('a turn that cannot be started or stored holds nothing', async () => {
  const owner = await createOwner(t, 'cap-unstored');
  const xadd = t.redis.xadd;
  t.redis.xadd = (() => Promise.reject(new Error('store unavailable'))) as typeof xadd;
  try {
    await (await post(owner, '/chat/stream')).body!.cancel();
    await until(async () => (await rows(owner)).every((r) => !r.day.startsWith('hold:')));
    assert.equal(await spent(owner), 0);
  } finally {
    t.redis.xadd = xadd;
  }
});

test('a hold that nobody releases stops counting', async () => {
  answerAtOnce = 'answer';
  const owner = await createOwner(t, 'cap-expired');
  await spend(owner, 4.9);
  await t.db.insert(t.schema.workspaceUsage).values({ workspaceId: owner.workspaceId, day: 'hold:left-behind', costUsd: 1 });
  assert.equal((await post(owner, '/agent/ask')).status, 429);
  await t.db.execute(t.schema.sql`update workspace_usage set updated_at = now() - interval '11 minutes' where workspace_id = ${owner.workspaceId} and day = 'hold:left-behind'`);
  assert.equal((await post(owner, '/agent/ask')).status, 200);
  await settled(owner, 4.9 + realCost);
  answerAtOnce = undefined;
});

test('a turn that is still running keeps its hold, however long it takes', async (context) => {
  waiting = [];
  const owner = await createOwner(t, 'cap-long');
  await spend(owner, 4.9);
  context.mock.timers.enable({ apis: ['setInterval'] });
  const running = post(owner, '/agent/ask');
  await until(() => waiting.length === 1);
  await t.db.execute(t.schema.sql`update workspace_usage set updated_at = now() - interval '11 minutes' where workspace_id = ${owner.workspaceId} and day like 'hold:%'`);
  context.mock.timers.tick(60_000);
  await until(async () => (await t.db.execute(t.schema.sql`select 1 from workspace_usage where workspace_id = ${owner.workspaceId} and day like 'hold:%' and updated_at > now() - interval '1 minute'`)).length === 1);
  assert.equal((await post(owner, '/agent/ask')).status, 429);
  reply(waiting[0], 'answer');
  assert.equal((await running).status, 200);
  await settled(owner, 4.9 + realCost);
});

test('a hold is not renewed for ever', async (context) => {
  waiting = [];
  const owner = await createOwner(t, 'cap-stuck');
  await spend(owner, 4.9);
  context.mock.timers.enable({ apis: ['setInterval'] });
  const running = post(owner, '/agent/ask');
  await until(() => waiting.length === 1);
  const pause = () => new Promise((done) => setTimeout(done, 300));
  // Half an hour of renewals, a minute apart.
  for (let minute = 0; minute < 30; minute++) context.mock.timers.tick(60_000);
  await pause();
  await t.db.execute(t.schema.sql`update workspace_usage set updated_at = now() - interval '11 minutes' where workspace_id = ${owner.workspaceId} and day like 'hold:%'`);
  context.mock.timers.tick(60_000);
  await pause();
  answerAtOnce = 'answer';
  assert.equal((await post(owner, '/agent/ask')).status, 200);
  answerAtOnce = undefined;
  reply(waiting[0], 'answer');
  assert.equal((await running).status, 200);
});

test('a turn whose start cannot be saved holds nothing', async () => {
  const owner = await createOwner(t, 'cap-unsaved');
  // The database takes no null character in text, so saving the question fails.
  const res = await post(owner, '/chat/stream', { repositoryId: owner.repoId, question: 'q\u0000' });
  assert.equal(res.status, 500);
  assert.deepEqual(await rows(owner), []);
});

test('the usage page shows what was spent, not what is held', async () => {
  waiting = [];
  const owner = await createOwner(t, 'cap-usage-page');
  await spend(owner, 1);
  const running = post(owner, '/agent/ask');
  await until(() => waiting.length === 1);
  const res = await t.app.request(`/workspaces/${owner.workspaceId}/usage`, { headers: { cookie: owner.cookie } });
  const { days } = (await res.json()) as { days: { day: string; costUsd: number }[] };
  assert.deepEqual(days.map((d) => [d.day, d.costUsd]), [[today(), 1]]);
  reply(waiting[0], 'answer');
  await running;
});
