import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

const connectionString = process.env.DATABASE_URL!;
const client = postgres(connectionString, { max: 10 });

export const db = drizzle(client, { schema });
export * from './schema';
export type DB = typeof db;

// Re-export drizzle-orm utilities for use by workspace consumers
export { eq, gt, and, sql, isNull, inArray, desc, asc } from 'drizzle-orm';