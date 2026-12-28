import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createOwner, startTestApp, type TestApp } from './setup';

let t: TestApp;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

// The web app reaches the API through a proxy that gzips, and so holds back, any
// response that does not forbid it. The answer would then arrive all at once.
test('the answer stream forbids transforms, so a proxy cannot buffer it', async () => {
  const owner = await createOwner(t, 'sse');
  const [turn] = await t.db.insert(t.schema.messages)
    .values({ conversationId: owner.conversationId, role: 'assistant', content: '', status: 'streaming' })
    .returning();

  // No live stream behind the row, so the response ends at once with an error event.
  const res = await t.app.request(`/chat/stream/resume?turnId=${turn.id}`, { headers: { cookie: owner.cookie } });

  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.match(res.headers.get('cache-control') ?? '', /no-transform/);
  await res.text();
});
