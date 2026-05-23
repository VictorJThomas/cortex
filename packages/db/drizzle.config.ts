import { config } from 'dotenv';
import { resolve } from 'path';
import type { Config } from 'drizzle-kit';

config({ path: resolve(__dirname, '../../.env'), override: true });

export default {
  schema: './src/schema.ts',
  out: './migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
} satisfies Config;