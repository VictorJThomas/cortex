import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { observability } from './middleware/observability';
import { health } from './routes/health';
import { me } from './routes/me';
import { repos } from './routes/repositories';
import { chunksRoute } from './routes/chunks';
import { retrieveRoute } from './routes/retrieve';
import { agentRoute } from './routes/agent';
import { conversationsRoute } from './routes/conversations';
import { chatStream } from './routes/chat-stream';
import { evalsRoute } from './routes/evals';
import { workspacesRoute } from './routes/workspaces';

export const app = new Hono();

// Comma-separated list of allowed origins. credentials:true forbids '*',
// so each request origin must exact-match an entry.
const allowedOrigins = (process.env.WEB_URL ?? 'http://localhost:3000')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

// observability MUST be first so even rejected/erroring requests are logged.
app.use('*', observability);
app.use(
  '*',
  cors({
    origin: (origin) => {
      if (!origin) return allowedOrigins[0];
      return allowedOrigins.includes(origin) ? origin : null;
    },
    credentials: true,
    allowHeaders: ['Content-Type', 'X-Request-Id'],
    exposeHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining'],
  })
);

app.route('/health', health);
app.route('/me', me);
app.route('/repositories', repos);
app.route('/chunks', chunksRoute);
app.route('/retrieve', retrieveRoute);
app.route('/agent', agentRoute);
app.route('/conversations', conversationsRoute);
app.route('/chat/stream', chatStream);
app.route('/evals', evalsRoute);
app.route('/workspaces', workspacesRoute);
