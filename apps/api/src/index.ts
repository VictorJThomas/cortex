// Must stay the first import.
import './env-check';
import { serve } from '@hono/node-server';
import { createLogger } from '@cortex/shared/logger';
import { app } from './app';

const port = Number(process.env.PORT ?? process.env.API_PORT ?? 3001);
const log = createLogger('cortex-api');
log.info({ port }, 'Cortex API listening');

serve({ fetch: app.fetch, port });
