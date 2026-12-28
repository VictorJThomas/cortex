// The proxy itself, given real requests and real database sessions.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import { NextRequest, type NextFetchEvent } from 'next/server';

let client: typeof import('@cortex/db');
let proxy: typeof import('./proxy');

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  process.env.AUTH_SECRET = 'test-only';
  client = await import('@cortex/db');
  proxy = await import('./proxy');
  const { db, users, sessions } = client;
  const [user] = await db.insert(users).values({ email: 'proxy@test.local' }).returning();
  const day = 24 * 60 * 60 * 1000;
  await db.insert(sessions).values([
    { sessionToken: 'live', userId: user.id, expires: new Date(Date.now() + day) },
    { sessionToken: 'expired', userId: user.id, expires: new Date(Date.now() - day) },
  ]);
});

after(async () => {
  await client.db.$client.end();
});

/** Where the proxy sends the request, or null when it lets it through. */
async function sentTo(token?: string, method = 'GET') {
  const request = new NextRequest('http://localhost/dashboard/evals', {
    method,
    // Without the protocol Auth.js assumes https, and looks for a cookie of another name.
    headers: { host: 'localhost', 'x-forwarded-proto': 'http', ...(token && { cookie: `authjs.session-token=${token}` }) },
  });
  const response = await (proxy.proxy as unknown as (r: NextRequest, e: NextFetchEvent) => Promise<Response | undefined>)(
    request, {} as NextFetchEvent,
  );
  const location = response?.headers.get('location');
  return location ? new URL(location).pathname : null;
}

test('a session lets the request through', async () => {
  assert.equal(await sentTo('live'), null);
});

test('no session, an unknown one and an expired one go to the sign-in page', async () => {
  for (const token of [undefined, 'unknown', 'expired']) assert.equal(await sentTo(token), '/sign-in', String(token));
});

test('a form post is left to the page it goes to', async () => {
  assert.equal(await sentTo(undefined, 'POST'), null);
});

test('a request the API refuses goes to the sign-in page, not to the public one', async () => {
  const { apiFetch } = await import('./lib/api');
  const before = { fetch: globalThis.fetch, window: (globalThis as { window?: unknown }).window };
  const window = { location: { href: '' } };
  Object.assign(globalThis, { window, fetch: async () => new Response(null, { status: 401 }) });
  try {
    await assert.rejects(apiFetch('/x'), /Unauthorized/);
  } finally {
    Object.assign(globalThis, before);
  }
  assert.equal(window.location.href, '/sign-in?reason=refused');

  // The chat hook needs React to run, so its two redirects are read instead.
  for (const file of readdirSync(join(__dirname, 'lib')).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))) {
    assert.doesNotMatch(readFileSync(join(__dirname, 'lib', file), 'utf-8'), /location\.href = '\/(sign-in)?';/, file);
  }
});
