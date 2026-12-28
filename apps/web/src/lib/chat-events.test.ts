import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStreamEvent, canSend, busyMessage, endsStream, failureKind, stopAwaiting, newStream, onDetach, onStop, onStreamEvent, startReplay } from './chat-events';
import type { ChatMessage, ChatStreamEvent } from './use-cortex-chat';

const answer: ChatMessage = { id: 'a1', role: 'assistant', content: '', toolCalls: [], streaming: true };
const usage = { totalInputTokens: 1, totalOutputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, iterations: 1 };
const done: ChatStreamEvent = { type: 'done', usage, conversationId: 'c1' };
const turn: ChatStreamEvent = { type: 'turn_start', iteration: 1 };
const text: ChatStreamEvent = { type: 'text_delta', text: 'hello' };
const tool: ChatStreamEvent = { type: 'tool_call_start', toolUseId: 't1', toolName: 'search_codebase', input: {} };
const run = (from: ChatMessage, ...events: ChatStreamEvent[]) => events.reduce(applyStreamEvent, from);

test('a replay keeps what is shown until its first event arrives', () => {
  const dropped = run(answer, turn, tool, text);
  const waiting = startReplay({ ...dropped, streaming: false, interrupted: 'dropped' });
  assert.equal(waiting.content, 'hello');
  assert.equal(waiting.toolCalls?.length, 1);
  assert.equal(waiting.interrupted, undefined);
  assert.equal(waiting.streaming, true);

  const replayed = run(waiting, turn);
  assert.equal(replayed.content, '');
  assert.deepEqual(replayed.toolCalls, []);
  assert.equal(run(replayed, tool, text).content, 'hello');
});

test('an answer that ends after a tool call did not reach a final answer', () => {
  assert.equal(run(answer, turn, tool, turn, text, done).interrupted, undefined);
  // The iteration limit: the last turn called a tool and nothing followed.
  assert.equal(run(answer, turn, text, tool, done).interrupted, 'unfinished');
  // A timeout or budget reports an error and then saves the turn normally.
  const limited = run(answer, turn, tool, { type: 'error', message: 'Total timeout' });
  assert.equal(limited.interrupted, 'failed');
  assert.equal(run(limited, done).interrupted, 'unfinished');
  // A cancelled turn carries no usage.
  assert.equal(run(answer, turn, text, { type: 'done', conversationId: 'c1' }).interrupted, 'stopped');
});

test('stop before the turn has an id is remembered and sent when it arrives', () => {
  const stream = newStream();
  assert.equal(onStop(stream), undefined);
  // Nothing is aborted until the server confirms, so the reader keeps reading.
  assert.deepEqual(onStreamEvent(stream, { type: 'conversation', conversationId: 'c1', turnId: 'u1' }), { cancel: 'u1', deliver: true, abort: false });
  assert.equal(onStreamEvent(stream, text).deliver, true);
});

test('stop with a turn id cancels at once', () => {
  const stream = newStream();
  onStreamEvent(stream, { type: 'conversation', conversationId: 'c1', turnId: 'u1' });
  assert.equal(onStop(stream), 'u1');
});

test('a stream nobody watches delivers nothing', () => {
  const left = newStream();
  assert.equal(onDetach(left), true);
  assert.deepEqual(onStreamEvent(left, { type: 'conversation', conversationId: 'c1', turnId: 'u1' }), { cancel: undefined, deliver: false, abort: true });

  // Left after stopping: the request stays open long enough to learn what to cancel.
  const stopped = newStream();
  onStop(stopped);
  assert.equal(onDetach(stopped), false);
  assert.deepEqual(onStreamEvent(stopped, { type: 'conversation', conversationId: 'c1', turnId: 'u2' }), { cancel: 'u2', deliver: false, abort: true });
});

test('a stop that never reached the server is not offered as a resend', () => {
  const stopped = newStream();
  onStop(stopped);
  assert.equal(failureKind(stopped, 'lost'), 'unconfirmed');
  assert.equal(failureKind(stopped, 'open'), 'unconfirmed');
  // The server said no: nothing is running.
  assert.equal(failureKind(stopped, 'refused'), 'send');
  assert.equal(failureKind(newStream(), 'lost'), 'send');
  assert.equal(failureKind(newStream(), 'open'), 'stream');
  // With an id the cancel was sent, and the answer can be rejoined.
  assert.equal(failureKind({ ...stopped, turnId: 'u1' }, 'open'), 'stream');
});

test('a replay that opens with an error keeps what is on screen', () => {
  const shown = run(answer, turn, tool, text);
  const failed = run(startReplay(shown), { type: 'error', message: 'This response was interrupted.' });
  assert.equal(failed.content, 'hello');
  assert.equal(failed.toolCalls?.length, 1);
  assert.equal(failed.interrupted, 'failed');
});

test('nothing can be sent until the conversation on screen has loaded', () => {
  assert.equal(canSend(undefined, null, 0), true);
  assert.equal(canSend('c1', null, 0), false);
  assert.equal(canSend('c1', { id: 'c2', attempt: 0 }, 0), false);
  assert.equal(canSend('c1', { id: 'c1', attempt: 0 }, 0), true);
  // Loading again, or the load failed: what is on screen is about to be replaced.
  assert.equal(canSend('c1', { id: 'c1', attempt: 0 }, 1), false);
  assert.equal(canSend('c1', { id: 'c1', attempt: 0, error: 'boom' }, 0), false);
});

test('an error that is followed by done does not end the stream', () => {
  assert.equal(endsStream(done), true);
  assert.equal(endsStream({ type: 'error', message: 'boom' }), true);
  assert.equal(endsStream({ type: 'error', message: 'limit', more: true }), false);
  assert.equal(endsStream(text), false);
});

test('a limit is shown once, as the reason the answer ended', () => {
  const message = 'The answer reached the length limit of one response.';
  const limited = run(answer, turn, text, { type: 'error', message, more: true });
  // The note under the answer says why, once the turn is saved.
  assert.equal(limited.interrupted, undefined);
  const finished = run(limited, done);
  assert.equal(finished.interrupted, 'unfinished');
  assert.equal(finished.reason, message);
  // A replay starts over, so it starts without a reason.
  assert.equal(run(startReplay(finished), turn).reason, undefined);
});

test('a refusal because of running turns is shown in the words of the server', () => {
  assert.equal(busyMessage({ code: 'budget_held', error: 'Try again later.' }), 'Try again later.');
  assert.equal(busyMessage({ error: 'Rate limit exceeded.' }), 'Too many requests. Wait a moment and try again.');
  assert.equal(busyMessage(null), 'Too many requests. Wait a moment and try again.');
});

test('a history that could not be reloaded is no longer awaited', () => {
  const waiting = { ...answer, streaming: false, awaitingHistory: true };
  const other = { ...answer, id: 'a2' };
  const [first, second] = stopAwaiting([waiting, other]);
  assert.equal(first.awaitingHistory, false);
  assert.equal(second, other);
});

test('cache writes reach the cost of a finished answer', () => {
  const finished = run(answer, turn, text, { ...done, usage: { ...usage, cacheWriteTokens: 7 } });
  assert.equal(finished.usage?.cacheWriteTokens, 7);
});
