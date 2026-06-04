import { db, workspaceUsage, eq, and, sql } from '@cortex/db';

const DAILY_CAP_USD = Number(process.env.DAILY_CAP_USD ?? 5);

// UTC YYYY-MM-DD. The cap is a per-UTC-day budget; we don't chase user-local TZ.
function utcDay(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export async function checkDailyCap(workspaceId: string): Promise<{ ok: boolean; spent: number; cap: number }> {
  const day = utcDay();
  const [row] = await db
    .select({ costUsd: workspaceUsage.costUsd })
    .from(workspaceUsage)
    .where(and(eq(workspaceUsage.workspaceId, workspaceId), eq(workspaceUsage.day, day)))
    .limit(1);
  const spent = row?.costUsd ?? 0;
  return { ok: spent < DAILY_CAP_USD, spent, cap: DAILY_CAP_USD };
}

export async function recordUsage(workspaceId: string, costUsd: number): Promise<void> {
  const day = utcDay();
  await db
    .insert(workspaceUsage)
    .values({ workspaceId, day, costUsd, requestCount: 1, updatedAt: new Date() })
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
