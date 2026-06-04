import { createMiddleware } from 'hono/factory';
import { createLogger, type Logger } from '@cortex/shared/logger';

const baseLogger = createLogger('cortex-api');

// Augment Hono's context so `c.get('log')` / `c.get('requestId')` are typed
// everywhere, independent of each route's own Variables type.
declare module 'hono' {
  interface ContextVariableMap {
    log: Logger;
    requestId: string;
  }
}

/**
 * First middleware in the chain. Generates/propagates an x-request-id, attaches
 * a child logger scoped to the request, logs completion/failure with status +
 * duration, and echoes the id back as X-Request-Id.
 */
export const observability = createMiddleware(async (c, next) => {
  const requestId = c.req.header('x-request-id') ?? crypto.randomUUID();
  const log = baseLogger.child({ reqId: requestId, method: c.req.method, path: c.req.path });

  c.set('requestId', requestId);
  c.set('log', log);
  c.header('X-Request-Id', requestId);

  const start = Date.now();
  try {
    await next();
    log.info({ status: c.res.status, duration: Date.now() - start }, 'request completed');
  } catch (err) {
    log.error(
      { status: 500, duration: Date.now() - start, err: err instanceof Error ? err.message : String(err) },
      'request failed',
    );
    throw err;
  }
});
