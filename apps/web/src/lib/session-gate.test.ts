import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isSignedIn, REFUSED_SIGN_IN, signInPageRedirect, signInRedirect } from './session-gate';

const src = join(__dirname, '..');
const read = (path: string) => readFileSync(join(src, path), 'utf-8');

// What auth() can give back. The last one is what a broken adapter answers: an object
// that is truthy and signs nobody in.
const SIGNED_IN = [{ user: { id: 'u' }, expires: 'x' }];
const SIGNED_OUT = [null, undefined, {}, { message: 'There was a problem with the server configuration.' }];

test('the two redirects never both apply, so nobody is sent in a loop', () => {
  // The proxy sends to /sign-in only those the sign-in page will not send back.
  for (const session of SIGNED_IN) {
    assert.equal(isSignedIn(session), true);
    assert.equal(signInRedirect(session, 'GET'), null);
  }
  for (const session of SIGNED_OUT) {
    assert.equal(isSignedIn(session), false);
    assert.equal(signInRedirect(session, 'GET'), '/sign-in');
    assert.equal(signInRedirect(session, 'HEAD'), '/sign-in');
  }
  assert.match(read('components/sign-in.tsx'), /signInPageRedirect\(session, refused\)/);
  assert.match(read('proxy.ts'), /signInRedirect\(req\.auth, req\.method\)/);
});

// The web app and the API check a session each on its own, and can disagree.
test('a visitor the API refused stays on the sign-in page, so the two do not loop', () => {
  for (const session of SIGNED_IN) {
    assert.equal(signInPageRedirect(session, true), null);
    assert.equal(signInPageRedirect(session, false), '/dashboard');
  }
  for (const session of SIGNED_OUT) {
    assert.equal(signInPageRedirect(session, true), null);
    assert.equal(signInPageRedirect(session, false), null);
  }
  // The mark is one fixed value: it names no address to go to.
  assert.equal(REFUSED_SIGN_IN, '/sign-in?reason=refused');
  assert.match(read('app/sign-in/page.tsx'), /refused=\{\(await searchParams\)\.reason === 'refused'\}/);
  assert.match(read('app/dashboard/repositories/[id]/page.tsx'), /status === 401\) redirect\(REFUSED_SIGN_IN\)/);
});

// A link can only open the page. Ending the session takes the button, a form post.
test('opening the sign-in page signs nobody out', () => {
  const page = read('components/sign-in.tsx');
  assert.equal(page.match(/signOut\(/g)?.length, 1);
  assert.match(page, /action=\{async \(\) => \{\s*'use server';[^}]*await signOut\(\{ redirect: false \}\);/);
});

test('a form post is left to the checks of the page it goes to', () => {
  // A redirect would replay the post on /sign-in.
  assert.equal(signInRedirect(null, 'POST'), null);
});

test('every page that needed a session is behind the proxy and keeps the layout check', () => {
  const matcher = /matcher: \['([^']+)'\]/.exec(read('proxy.ts'))?.[1];
  assert.equal(matcher, '/dashboard/:path*');
  assert.match(read('app/dashboard/layout.tsx'), /if \(!session\?\.user\?\.id\) redirect\('\/'\)/);

  // Outside /dashboard no page reads a session, apart from the two that offer sign-in.
  const app = join(src, 'app');
  const outside = readdirSync(app, { recursive: true, encoding: 'utf-8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('page.tsx') && !file.startsWith('dashboard/'))
    .sort();
  assert.deepEqual(outside, ['evals/page.tsx', 'examples/[slug]/page.tsx', 'page.tsx', 'sign-in/page.tsx']);
  for (const file of outside) {
    assert.doesNotMatch(read(relative(src, join(app, file))), /@\/lib\/auth|@cortex\/db/, file);
  }
  // Nor does anything the public pages are made of, the root layout included.
  for (const file of ['app/layout.tsx', 'components/demo/demo-page.tsx', 'components/demo/demo-workspace.tsx', 'lib/demo.ts', 'lib/demo-files.ts', 'lib/eval-figures.ts']) {
    assert.doesNotMatch(read(file), /@\/lib\/(auth|api)|@cortex\/db|apiFetch|fetch\(/, file);
  }
});
