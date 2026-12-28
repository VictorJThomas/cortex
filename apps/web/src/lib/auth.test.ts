// The GitHub sign-in through the real library and a real database; only GitHub itself is faked.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMigratedScratchDb } from '@cortex/db/scratch-db';
import { NextRequest } from 'next/server';

const ORIGIN = 'http://localhost';
const ISSUER = 'https://github.com/login/oauth';

let client: typeof import('@cortex/db');
let handlers: (typeof import('./auth'))['handlers'];

before(async () => {
  process.env.DATABASE_URL = await createMigratedScratchDb(); // read when the client is imported
  process.env.AUTH_SECRET = 'test-only';
  process.env.AUTH_GITHUB_ID = 'test-id';
  process.env.AUTH_GITHUB_SECRET = 'test-secret';
  client = await import('@cortex/db');
  ({ handlers } = await import('./auth'));
});

after(async () => {
  await client.db.$client.end();
});

function request(path: string, cookies: Map<string, string>, body?: Record<string, string>) {
  return new NextRequest(`${ORIGIN}/api/auth/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      host: 'localhost',
      // Without the protocol Auth.js assumes https, and looks for cookies of other names.
      'x-forwarded-proto': 'http',
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      ...(body && { 'content-type': 'application/x-www-form-urlencoded' }),
    },
    body: body && new URLSearchParams(body).toString(),
  });
}

function keepCookies(response: Response, cookies: Map<string, string>) {
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';')[0];
    const at = pair.indexOf('=');
    cookies.set(pair.slice(0, at), pair.slice(at + 1));
  }
}

/** Starts a sign-in, then comes back from GitHub claiming to be `iss`. */
async function signInFrom(iss: string) {
  const cookies = new Map<string, string>();
  const csrf = await handlers.GET(request('csrf', cookies));
  keepCookies(csrf, cookies);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };

  const started = await handlers.POST(request('signin/github', cookies, { csrfToken }));
  keepCookies(started, cookies);
  const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
  assert.ok(state, 'sign-in sends a state to GitHub');

  const calls: string[] = [];
  const errors: string[] = [];
  const real = { fetch: globalThis.fetch, error: console.error };
  console.error = (...args: unknown[]) => void errors.push(args.map((a) => (a instanceof Error ? `${a.message} ${(a.cause as { err?: Error } | undefined)?.err?.message ?? ''}` : String(a))).join(' '));
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'token', token_type: 'bearer', scope: 'read:user,user:email' });
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ id: 42, login: 'octo', name: 'Octo', email: null, avatar_url: 'https://example.test/a.png' });
    }
    if (url === 'https://api.github.com/user/emails') {
      return Response.json([{ email: 'octo@test.local', primary: true, verified: true }]);
    }
    throw new Error(`unexpected request to ${url}`);
  };
  try {
    const query = new URLSearchParams({ code: 'code', state, iss });
    const response = await handlers.GET(request(`callback/github?${query}`, cookies));
    return { calls, errors: errors.join('\n'), location: response.headers.get('location') };
  } finally {
    globalThis.fetch = real.fetch;
    console.error = real.error;
  }
}

test('a wrong issuer on the callback is refused', async () => {
  const { calls, errors, location } = await signInFrom('https://evil.test');
  assert.match(errors, /"iss"/);
  assert.deepEqual(calls, []);
  assert.match(location ?? '', /error=/);
});

test("GitHub's issuer on the callback signs the visitor in", async () => {
  const { calls, errors } = await signInFrom(ISSUER);
  assert.equal(errors, '');
  assert.ok(calls.includes('https://github.com/login/oauth/access_token'));
  const { db, users, accounts, sessions } = client;
  const [user] = await db.select().from(users);
  assert.equal(user?.email, 'octo@test.local');
  assert.equal((await db.select().from(accounts))[0]?.userId, user.id);
  assert.equal((await db.select().from(sessions))[0]?.userId, user.id);
});
