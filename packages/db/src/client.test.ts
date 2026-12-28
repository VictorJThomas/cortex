// The advisory lock against a real Postgres. A transaction pooler keeps one backend only for the
// length of a transaction, so these check that the lock lives in one.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createMigratedScratchDb } from './scratch-db';

let client: typeof import('./client');
let admin: postgres.Sql;

before(async () => {
  const url = await createMigratedScratchDb();
  process.env.DATABASE_URL = url;
  admin = postgres(url, { max: 1 });
  // A server that ends idle transactions, as managed ones often do.
  await admin.unsafe(`alter database "${new URL(url).pathname.slice(1)}" set idle_in_transaction_session_timeout = '200ms'`);
  client = await import('./client');
});
after(async () => {
  await client?.db.$client.end();
  await admin?.end();
});

const holders = () => admin<{ pid: number; state: string; xid: string | null; xmin: string | null; changed: string }[]>`
  select a.pid, a.state, a.backend_xid::text as xid, a.backend_xmin::text as xmin, a.state_change::text as changed
  from pg_locks l join pg_stat_activity a using (pid)
  where l.locktype = 'advisory' and l.granted and a.datname = current_database()`;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test('the lock is held by an open transaction that outlives the idle timeout and pins no snapshot', async () => {
  const lock = (await client.tryAdvisoryLock('a'))!;
  await pause(600);

  assert.equal(await lock.isHeld(), true);
  const [holder, ...others] = await holders();
  assert.deepEqual(others, []);
  assert.deepEqual([holder.state, holder.xid, holder.xmin], ['idle in transaction', null, null]);
  assert.equal(await client.tryAdvisoryLock('a'), null);

  await lock.release();
  assert.equal(await lock.isHeld(), false);
  assert.deepEqual([...await holders()], []);
  const next = await client.tryAdvisoryLock('a');
  assert.ok(next);
  await next.release();
});

test('a held lock sends a keep-alive query, and none once released', async (tc) => {
  tc.mock.timers.enable({ apis: ['setInterval'] });
  const lock = (await client.tryAdvisoryLock('b'))!;
  const [first] = await holders();

  tc.mock.timers.tick(30_000);
  await pause(100);

  const [second] = await holders();
  assert.notEqual(second.changed, first.changed);
  await lock.release();
  tc.mock.timers.tick(30_000);
});

test('a killed connection loses the lock for good, and reconnecting does not look like holding it', async () => {
  const lock = (await client.tryAdvisoryLock('c'))!;
  const [{ pid }] = await holders();
  await admin`select pg_terminate_backend(${pid}, 5000)`;

  assert.equal(await lock.isHeld(), false);
  const other = await client.tryAdvisoryLock('c');
  assert.ok(other, 'the server released it');
  assert.equal(await lock.isHeld(), false);
  // Ending the lost lock leaves the new holder's alone.
  await lock.release();
  assert.equal(await other.isHeld(), true);
  await other.release();
});
