// The lock transaction ending between `begin` and the lock query, as when the connection drops and
// the driver opens a new one. A local proxy does it, by committing just before the lock query.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createScratchDb } from './scratch-db';

let client: typeof import('./client');
let proxy: net.Server;
let drop = false;

// What the server answers to the added `commit`: CommandComplete and ReadyForQuery.
const COMMIT_ANSWER = 18;
const query = (text: string) => {
  const message = Buffer.alloc(text.length + 6);
  message.write('Q');
  message.writeInt32BE(text.length + 5, 1);
  message.write(text, 5);
  return message;
};

before(async () => {
  const url = new URL(await createScratchDb());
  const server = { port: Number(url.port), host: url.hostname };
  proxy = net.createServer((downstream) => {
    const upstream = net.connect(server.port, server.host);
    let skip = 0;
    downstream.on('data', (data) => {
      if (drop && data.includes('pg_try_advisory_xact_lock')) {
        skip = COMMIT_ANSWER;
        upstream.write(query('commit'));
      }
      upstream.write(data);
    });
    upstream.on('data', (data: Buffer) => {
      const cut = Math.min(skip, data.length);
      skip -= cut;
      if (data.length > cut) downstream.write(data.subarray(cut));
    });
    downstream.on('close', () => upstream.destroy());
    upstream.on('close', () => downstream.destroy());
    downstream.on('error', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
  url.port = String((proxy.address() as net.AddressInfo).port);
  process.env.DATABASE_URL = url.href;
  client = await import('./client');
});
after(async () => {
  await client?.db.$client.end();
  proxy?.close();
});

test('a lock whose transaction ended before it was taken is not returned', async () => {
  drop = true;
  await assert.rejects(client.tryAdvisoryLock('a'), /lost while taking/);

  drop = false;
  const lock = (await client.tryAdvisoryLock('a'))!;
  assert.equal(await lock.isHeld(), true);
  await lock.release();
});
