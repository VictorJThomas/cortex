import { config } from 'dotenv';
import { resolve } from 'path';
config({ path: resolve(__dirname, '../../../.env') });

import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL missing');
  // The host only: the rest of the value holds credentials.
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    // The URL parser's own error quotes the value.
    throw new Error('DATABASE_URL is not a valid Postgres URL');
  }
  console.log('Connecting to:', host);

  const client = postgres(url, { max: 1 });
  const db = drizzle(client);

  try {
    await migrate(db, { migrationsFolder: resolve(__dirname, '../migrations') });
    console.log('Migrations applied');
  } catch (err) {
    console.error('Migration failed:', err);
    process.exit(1);
  } finally {
    await client.end();
  }
}

main();
