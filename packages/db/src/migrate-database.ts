import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

/** Applies the pending migrations. Two processes may call it at once. */
export async function migrateDatabase(url: string): Promise<void> {
  const connection = postgres(url, { max: 1, connect_timeout: 10, onnotice: () => {} });
  try {
    // drizzle does not lock while migrating. Closing the connection releases this.
    await connection`select pg_advisory_lock(hashtext('cortex-migrate'))`;
    await migrate(drizzle(connection), { migrationsFolder: resolve(__dirname, '../migrations') });
  } finally {
    await connection.end();
  }
}
