import test from 'node:test';
import assert from 'node:assert/strict';
import Redis from 'ioredis';
import { readRedisUrl } from './redis-url';

/** What ioredis makes of the value, without connecting. */
function options(value: string) {
  const client = new Redis(readRedisUrl(value), { lazyConnect: true });
  client.disconnect();
  const { host, port, username, password, db, tls } = client.options;
  return { host, port, username, password, db, tls: Boolean(tls) };
}

test('rediss:// keeps TLS however the scheme is written', () => {
  for (const scheme of ['rediss', 'REDISS', 'Rediss']) {
    assert.equal(options(`${scheme}://cache.example:6380`).tls, true, scheme);
  }
  assert.equal(options('REDIS://cache.example:6380').tls, false);
});

test('an encoded user and password are decoded', () => {
  assert.deepEqual(options('rediss://us%40er:p%3Aa%2Fss@cache.example:6380/2'), {
    host: 'cache.example', port: 6380, username: 'us@er', password: 'p:a/ss', db: 2, tls: true,
  });
});

test('no database number and /0 both mean database 0', () => {
  for (const value of ['redis://cache.example:6379', 'redis://cache.example:6379/', 'redis://cache.example:6379/0']) {
    assert.equal(options(value).db, 0, value);
  }
});

test('an unset REDIS_URL means the local Redis', () => {
  assert.equal(readRedisUrl(''), 'redis://localhost:6379');
});

test('a set but unusable REDIS_URL is refused without quoting it', () => {
  for (const value of [
    'redis://someone:s3cretvalue@[nowhere',
    'http://someone:s3cretvalue@nowhere',
    'someone:s3cretvalue@nowhere:6379',
    'redis://someone:s3cretvalue@nowhere/first',
    'redis://someone:s3cretvalue%zz@nowhere',
    'redis://',
  ]) {
    assert.throws(() => readRedisUrl(value), (err: Error) => {
      assert.equal(err.message, 'REDIS_URL is not a valid Redis URL', value);
      assert.equal(err.cause, undefined);
      return true;
    }, value);
  }
});
