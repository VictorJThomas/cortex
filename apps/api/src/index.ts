import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { health } from './routes/health';
import { me } from './routes/me';

const app = new Hono();

app.use('*', logger());
app.use(
  '*',
  cors({
    origin: process.env.WEB_URL ?? 'http://localhost:3000',
    credentials: true,
  })
);

app.route('/health', health);
app.route('/me', me);

const port = Number(process.env.API_PORT ?? 3001);
console.log(`Cortex API listening on :${port}`);

serve({ fetch: app.fetch, port });
