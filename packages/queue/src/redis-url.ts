import Redis from 'ioredis';

/**
 * REDIS_URL as every Redis client is given it, so that all of them agree on what it means,
 * the database number included. Unset means the local Redis. A value that is set but cannot
 * be used throws: falling back would send jobs to a Redis that nobody named.
 */
export function readRedisUrl(value = process.env.REDIS_URL): string {
  if (!value) {
    console.error('[queue] REDIS_URL is not set — falling back to localhost:6379');
    return 'redis://localhost:6379';
  }
  // ioredis turns TLS on for a lowercase "rediss://" only.
  const url = value.replace(/^rediss?:/i, (scheme) => scheme.toLowerCase());
  if (isUsable(url)) return url;
  // The value is not quoted: it may hold a password.
  throw new Error('REDIS_URL is not a valid Redis URL');
}

function isUsable(url: string): boolean {
  // ioredis reads any other form as a host or a socket path, and errors then name all of it.
  if (!/^rediss?:\/\//.test(url)) return false;
  try {
    const { hostname, pathname } = new URL(url);
    // Also throws what ioredis would: an encoding it cannot decode, for one.
    new Redis(url, { lazyConnect: true }).disconnect();
    return hostname !== '' && /^\/?\d*$/.test(pathname);
  } catch {
    // Not passed on: the error quotes the value.
    return false;
  }
}
