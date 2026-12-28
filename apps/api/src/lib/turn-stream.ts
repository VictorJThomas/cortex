import { logRedisErrors } from '@cortex/queue';
import { redis } from './redis';

// A "turn" is one assistant generation. Its events (text deltas, tool calls,
// the terminal done/error) are mirrored to a Redis Stream keyed by the turn id
// (= the assistant message id). This decouples generation from the HTTP request:
// the producer keeps writing even after the client disconnects, and any number
// of SSE connections can replay-from-start + tail-live by reading the stream.

export type TurnEvent = { type: string } & Record<string, unknown>;

const TTL_SECONDS = 3600; // keep finished streams for 1h for late reconnects
const MAXLEN = 5000; // cap per-turn event count (~ approximate trim)
const BLOCK_MS = 5000; // XREAD block window
const READER_MAX_MS = 150_000; // hard ceiling so an SSE tail can't hang forever

const key = (turnId: string) => `turn:${turnId}`;
const cancelChannel = (turnId: string) => `turn:${turnId}:cancel`;
const cancelKey = (turnId: string) => `turn:${turnId}:cancel`;

function isTerminal(ev: TurnEvent): boolean {
  // An error the generator reported is followed by 'done'; the producer marks those.
  return ev.type === 'done' || (ev.type === 'error' && !ev.more);
}

/** Append one event to the turn's stream. Non-blocking; safe on the shared client. */
export async function publishEvent(turnId: string, event: TurnEvent): Promise<void> {
  // The expiry is renewed with every event, so a producer that dies leaves nothing behind.
  await Promise.all([
    redis.xadd(key(turnId), 'MAXLEN', '~', MAXLEN, '*', 'd', JSON.stringify(event)),
    redis.expire(key(turnId), TTL_SECONDS),
  ]);
}

/** Mark a turn's stream done — set a TTL so it's reclaimed after the reconnect window. */
export async function finishStream(turnId: string): Promise<void> {
  await redis.expire(key(turnId), TTL_SECONDS);
}

/** True if a turn's event stream still exists in Redis. */
export async function streamExists(turnId: string): Promise<boolean> {
  return (await redis.exists(key(turnId))) === 1;
}

/**
 * Request cancellation of an in-flight turn. The producer may be on any API
 * instance, so we both PUBLISH (reaches a live subscriber) and SET a key
 * (covers the race where cancel arrives before the producer subscribes — the
 * producer checks the key once on startup).
 */
export async function requestCancel(turnId: string): Promise<void> {
  await redis.set(cancelKey(turnId), '1', 'EX', 120);
  await redis.publish(cancelChannel(turnId), '1');
}

/** Has cancellation already been requested for this turn? */
export async function isCancelRequested(turnId: string): Promise<boolean> {
  return (await redis.exists(cancelKey(turnId))) === 1;
}

/**
 * Subscribe to cancellation for a turn. Calls `onCancel` when a cancel is
 * published. Returns a cleanup function that tears down the subscriber.
 */
export function subscribeCancel(turnId: string, onCancel: () => void): () => void {
  const sub = logRedisErrors(redis.duplicate(), 'turn cancel');
  const channel = cancelChannel(turnId);
  sub.subscribe(channel).catch(() => {});
  sub.on('message', (ch) => { if (ch === channel) onCancel(); });
  return () => { sub.disconnect(); };
}

/**
 * Replay every event recorded so far, then tail live until a terminal event,
 * the signal aborts, the stream disappears (expired/never created), or the
 * reader ceiling is hit. Uses a dedicated connection so the long XREAD BLOCK
 * never stalls the shared client.
 */
export async function readTurn({
  turnId, signal, onEvent,
}: {
  turnId: string;
  signal?: AbortSignal;
  onEvent: (event: TurnEvent) => Promise<void> | void;
}): Promise<void> {
  const sub = logRedisErrors(redis.duplicate(), 'turn reader');
  const k = key(turnId);
  const startedAt = Date.now();
  let lastId = '0'; // start from the beginning → replay buffered events first
  try {
    while (!signal?.aborted && Date.now() - startedAt < READER_MAX_MS) {
      const res = (await sub.xread('COUNT', 200, 'BLOCK', BLOCK_MS, 'STREAMS', k, lastId)) as
        | [string, [string, string[]][]][]
        | null;

      if (!res) {
        // Timed out with no new events. If the stream is gone, stop; else keep tailing.
        if (!(await sub.exists(k))) return;
        continue;
      }

      let terminal = false;
      for (const [, entries] of res) {
        for (const [id, fields] of entries) {
          lastId = id;
          // fields is a flat [name, value, ...]; we only write a single 'd' field.
          const di = fields.indexOf('d');
          if (di === -1) continue;
          let ev: TurnEvent;
          try { ev = JSON.parse(fields[di + 1]); } catch { continue; }
          await onEvent(ev);
          if (isTerminal(ev)) terminal = true;
        }
      }
      if (terminal) return;
    }
  } finally {
    sub.disconnect();
  }
}
