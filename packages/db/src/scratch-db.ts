// Test helper: a new database on the local test server, so these tests do not race
// other test files that migrate the shared one. It is left behind on purpose: the
// test server keeps its data in memory and is thrown away.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

/** A scratch database with every migration applied, for tests in other packages. */
export async function createMigratedScratchDb(): Promise<string> {
  const url = await createScratchDb();
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(sql), { migrationsFolder: resolve(__dirname, '../migrations') });
  } finally {
    await sql.end();
  }
  return url;
}

export async function createScratchDb(): Promise<string> {
  const url = new URL(process.env.TEST_DATABASE_URL ?? 'postgres://cortex:cortex_test@127.0.0.1:5434/cortex_test');
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error(`TEST_DATABASE_URL points to "${url.hostname}". Tests only run against localhost or 127.0.0.1.`);
  }
  const name = `scratch_${randomUUID().replaceAll('-', '')}`;
  const admin = postgres(url.href, { max: 1 });
  try {
    await admin.unsafe(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  url.pathname = `/${name}`;
  return url.href;
}
