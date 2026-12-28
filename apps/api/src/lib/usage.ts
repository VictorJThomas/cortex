import { randomUUID } from 'node:crypto';
import { db, workspaceUsage, eq, and, sql } from '@cortex/db';
import type { AgentUsage } from '@cortex/agent';
import { createLogger } from '@cortex/shared/logger';
import { computeCost, type PricingModel } from '@cortex/shared/pricing';

const DAILY_CAP_USD = Number(process.env.DAILY_CAP_USD ?? 5);

// A turn that is still running holds a row of its own, with `hold:<id>` in place of the day
// and its estimated cost. Only real days are ever shown.
export const HOLD_PREFIX = 'hold:';
// A running turn renews its hold, as no fixed time is sure to outlast one. If the process
// dies, the renewals stop and the hold stops counting this long after the last one.
const HOLD_MINUTES = 10;
const RENEW_MS = 60_000;
// Far longer than a turn is allowed to run. A turn stuck past this stops renewing its hold.
const MAX_RENEWALS = 30;
// What a turn is taken to cost until it ends: the input budget of the agent loops and a long reply.
const estimate = (model: PricingModel) => computeCost(200_000, 0, 10_000, model, 0);

const log = createLogger('usage');

// UTC YYYY-MM-DD. The cap is a per-UTC-day budget; we don't chase user-local TZ.
function utcDay(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export type Admission =
  | { ok: true; settle: (usage: AgentUsage) => Promise<void> }
  | { ok: false; status: 402 | 429; body: { error: string; code?: 'budget_held' } };

/**
 * Admits a turn under the daily cap and holds its estimated cost until `settle` replaces it
 * with the real one. A turn is admitted while what was spent plus what running turns hold is
 * below the cap. Its own estimate is not part of that test, so with nothing running anyone
 * below the cap can ask. The cap is then passed by one turn at most, but only while turns cost
 * no more than their estimate: a dearer one adds what it costs above it.
 */
export async function admitTurn(workspaceId: string, model: PricingModel): Promise<Admission> {
  const id = HOLD_PREFIX + randomUUID();
  const own = eq(workspaceUsage.workspaceId, workspaceId);
  const isHold = sql`${workspaceUsage.day} like ${HOLD_PREFIX + '%'}`;

  const refusal = await db.transaction(async (tx) => {
    // Turns that start together pass here one at a time, so each sees the holds before it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'daily-cap:' + workspaceId}))`);
    await tx.delete(workspaceUsage).where(and(
      own, isHold, sql`${workspaceUsage.updatedAt} <= now() - make_interval(mins => ${HOLD_MINUTES})`,
    ));
    const [sum] = await tx
      .select({
        spent: sql<number>`coalesce(sum(${workspaceUsage.costUsd}) filter (where ${workspaceUsage.day} = ${utcDay()}), 0)::float8`,
        held: sql<number>`coalesce(sum(${workspaceUsage.costUsd}) filter (where ${isHold}), 0)::float8`,
      })
      .from(workspaceUsage)
      .where(own);

    if (sum.spent >= DAILY_CAP_USD) {
      return { ok: false, status: 402, body: { error: `Daily cap reached ($${sum.spent.toFixed(2)} / $${DAILY_CAP_USD})` } } as const;
    }
    if (sum.spent + sum.held >= DAILY_CAP_USD) {
      const error = 'Answers that are still being written may use the rest of today\'s budget. Try again when one has finished.';
      return { ok: false, status: 429, body: { error, code: 'budget_held' } } as const;
    }
    await tx.insert(workspaceUsage).values({ workspaceId, day: id, costUsd: estimate(model) });
  });
  if (refusal) return refusal;

  const hold = and(own, eq(workspaceUsage.day, id));
  let renewals = 0;
  const renewal = setInterval(() => {
    if (++renewals > MAX_RENEWALS) return clearInterval(renewal);
    db.update(workspaceUsage).set({ updatedAt: sql`now()` }).where(hold)
      .catch((err: unknown) => log.warn({ workspaceId, err: String(err) }, 'hold not renewed'));
  }, RENEW_MS);
  renewal.unref();

  let settled = false;
  return {
    ok: true,
    // Once per turn, however it ended. A turn that used nothing is not counted.
    async settle(usage) {
      if (settled) return;
      settled = true;
      // Also when what follows fails: a hold that is no longer renewed expires.
      clearInterval(renewal);
      const cost = computeCost(usage.totalInputTokens, usage.cacheReadTokens, usage.totalOutputTokens, model, usage.cacheWriteTokens);
      // One transaction, so that no other turn sees neither the hold nor the cost.
      await db.transaction(async (tx) => {
        await tx.delete(workspaceUsage).where(hold);
        if (cost > 0) await addCost(tx, workspaceId, cost);
      });
    },
  };
}

async function addCost(tx: Pick<typeof db, 'insert'>, workspaceId: string, costUsd: number): Promise<void> {
  await tx
    .insert(workspaceUsage)
    .values({ workspaceId, day: utcDay(), costUsd, requestCount: 1, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [workspaceUsage.workspaceId, workspaceUsage.day],
      set: {
        costUsd: sql`${workspaceUsage.costUsd} + ${costUsd}`,
        requestCount: sql`${workspaceUsage.requestCount} + 1`,
        updatedAt: new Date(),
      },
    });
}

export { DAILY_CAP_USD };
