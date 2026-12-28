import pino, { type Logger } from 'pino';

const isProd = process.env.NODE_ENV === 'production';

// Redact secrets anywhere they might surface in a log object. Pino redaction
// paths are case-sensitive and support wildcards for nested objects.
const redact = [
  'authorization',
  'cookie',
  'headers.authorization',
  'headers.cookie',
  '*.access_token',
  '*.refresh_token',
  '*.password',
  '*.apiKey',
  '*.api_key',
  'access_token',
  'refresh_token',
  'password',
  'apiKey',
  'api_key',
];

/**
 * Create a named pino logger. Pretty-prints in dev, structured JSON in prod
 * (Railway parses JSON; pino-pretty ANSI would corrupt those logs).
 */
export function createLogger(name: string): Logger {
  // For programs whose stdout is their output, such as the CLI: LOG_STDERR=1.
  const stderr = process.env.LOG_STDERR === '1';
  const options: pino.LoggerOptions = {
    name,
    level: process.env.LOG_LEVEL ?? (isProd ? 'info' : 'debug'),
    redact: { paths: redact, censor: '[redacted]' },
    ...(isProd
      ? {}
      : {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname', destination: stderr ? 2 : 1,
            },
          },
        }),
  };
  // A transport names its own destination; without one, pino takes it here.
  return stderr && isProd ? pino(options, pino.destination(2)) : pino(options);
}

export type { Logger };
