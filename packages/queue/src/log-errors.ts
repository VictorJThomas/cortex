import { createLogger } from '@cortex/shared/logger';

const log = createLogger('cortex-redis');

type ErrorSource = { on(event: 'error', listener: (err: Error) => void): unknown };

/**
 * For every Redis client, queue and worker. Only the message is logged: ioredis attaches the
 * failed command to the error, and its arguments can hold a password or user content.
 */
export function logRedisErrors<T extends ErrorSource>(source: T, name: string): T {
  source.on('error', (err) => log.error({ source: name, message: err.message }, 'Redis error'));
  return source;
}
