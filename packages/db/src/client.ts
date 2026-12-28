import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const connectionString = process.env.DATABASE_URL!;
function openPool() {
  try {
    return postgres(connectionString, { max: 10 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ERR_INVALID_URL') throw err;
    // The driver's error quotes the value, which holds a password.
    throw new Error('DATABASE_URL is not a valid Postgres URL');
  }
}
const client = openPool();

export const db = drizzle(client, { schema });

export type AdvisoryLock = {
  /** False once the transaction that holds the lock is gone, and the lock with it. */
  isHeld(): Promise<boolean>;
  release(): Promise<void>;
};

// Often enough for whatever ends silent connections on the way to the server.
const KEEP_ALIVE_MS = 30_000;

/**
 * A Postgres advisory lock on a connection of its own, outside the pool, so that lock
 * holders can never use up the connections their queries need. Null when it is taken.
 *
 * The lock lives in a transaction that stays open while it is held: a pooler in transaction
 * mode gives every statement outside one any backend, where a session lock would be lost
 * track of and never released. The server releases it when the transaction or the
 * connection ends, so also when the process dies.
 *
 * Everything inside the transaction is sent with the simple protocol: a prepared query's
 * portal would keep its snapshot until the transaction ends.
 */
export async function tryAdvisoryLock(key: string): Promise<AdvisoryLock | null> {
  // Recycling the connection would drop the lock.
  const connection = postgres(connectionString, { max: 1, max_lifetime: null });
  // Bounded: after a write that met a closed socket, the driver's end() alone never returns.
  const close = () => connection.end({ timeout: 1 });
  const send = <T>(text: string) => connection.unsafe(text).simple() as unknown as Promise<T[]>;
  let locked = false;
  let id = '';
  try {
    // The key as the number Postgres makes of it, so that it can be written into the queries.
    [{ id }] = await connection<{ id: string }[]>`select hashtextextended(${key}, 0)::text as id`;
    // Read committed and nothing else: between statements it pins no snapshot and no row.
    await send('begin isolation level read committed');
    await send('set local idle_in_transaction_session_timeout = 0');
    [{ locked }] = await send<{ locked: boolean }>(`select pg_try_advisory_xact_lock('${id}'::bigint) as locked`);
  } finally {
    // Ending the connection ends the transaction.
    if (!locked) await close();
  }
  if (!locked) return null;

  // Once gone it stays gone: nothing takes the lock again.
  let gone = false;
  const lose = () => {
    gone = true;
    clearInterval(keepAlive);
  };
  // postgres.js reconnects by itself, outside any transaction, so a connection that answers
  // proves nothing: the lock has to be listed for the backend that answers. pg_locks splits
  // the key in two.
  const isHeld = async () => {
    if (gone) return false;
    let held = false;
    try {
      [{ held }] = await send<{ held: boolean }>(`
        select exists (
          select 1 from pg_locks
          where locktype = 'advisory' and pid = pg_backend_pid() and objsubid = 1 and granted
            and ((classid::bigint << 32) | objid::bigint) = '${id}'::bigint
        ) as held`);
    } catch {
      // The connection or the transaction is gone, and the lock with it.
    }
    if (!held) lose();
    return held;
  };
  const keepAlive = setInterval(isHeld, KEEP_ALIVE_MS);
  // Had the connection dropped before the lock query, it ran on a new one, outside any
  // transaction: it answers "taken" for a lock that is already gone.
  if (!(await isHeld())) {
    await close();
    throw new Error('The database connection was lost while taking the lock');
  }
  return {
    isHeld,
    async release() {
      try {
        if (await isHeld()) await send('commit');
      } finally {
        lose();
        await close();
      }
    },
  };
}
export * from './schema';
export * from './scope';
export type DB = typeof db;

// Re-export drizzle-orm utilities for use by workspace consumers
export { eq, gt, and, or, sql, isNull, inArray, desc, asc } from 'drizzle-orm';