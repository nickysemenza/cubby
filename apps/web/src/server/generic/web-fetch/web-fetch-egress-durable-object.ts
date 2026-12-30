import type { DurableObjectState } from "@cloudflare/workers-types";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import {
  webFetchRedirectHop,
  webFetchReplayTarget,
  webFetchTierTrace,
  type WebFetchAttempt,
  type WebFetchAttemptFilter,
  type WebFetchAttemptInput,
  type WebFetchAttemptSummary,
  type WebFetchBudget,
  type WebFetchBudgetDecision,
  type WebFetchHostCooldown,
  type WebFetchSummary,
  webFetchCaller,
  webFetchOutcome,
} from "@cubby/schemas/web-fetch";
import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  lt,
  lte,
  type SQL,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import { SqlDurableObject } from "~/server/durable-sql-object";

import { initializeWebFetchEgress } from "./repo/web-fetch-initialization";
import {
  webFetchAttempts,
  webFetchDailyBudget,
  webFetchHostCooldowns,
} from "./repo/web-fetch-sql-schema";
import {
  WEB_FETCH_BROWSER_CALLS_PER_DAY,
  WEB_FETCH_BROWSER_MS_PER_DAY,
  webFetchBudgetDay,
  type WebFetchEgressRpc,
} from "./rpc";

const DAY_MS = 24 * 60 * 60_000;
/** Attempts kept: a rolling 30 days, never more than this many rows. */
const RETENTION_MS = 30 * DAY_MS;
const RETENTION_ROWS = 5_000;
const PREVIEW_CHARS = 16_384;
const DEFAULT_LIST_LIMIT = 50;
const TOP_HOSTS = 12;

const parsedJson = <T>(
  schema: ParseableSchema<T>,
  raw: string | null,
  fallback: T,
) => {
  if (!raw) return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : fallback;
  } catch {
    // SILENT: a malformed stored trace reads as empty rather than failing the console.
    return fallback;
  }
};

type AttemptRow = typeof webFetchAttempts.$inferSelect;

function summaryOf(row: AttemptRow): WebFetchAttemptSummary {
  return {
    id: row.id,
    createdAt: new Date(row.createdAt).toISOString(),
    caller: webFetchCaller.catch("admin_test").parse(row.caller),
    entityType: row.entityType,
    entityId: row.entityId,
    runId: row.runId,
    host: row.host,
    requestedUrl: row.requestedUrl,
    finalUrl: row.finalUrl,
    tiers: parsedJson(z.array(webFetchTierTrace), row.tiersTriedJson, []),
    outcome: webFetchOutcome.catch("error").parse(row.outcome),
    httpStatus: row.httpStatus,
    contentType: row.contentType,
    durationMs: row.durationMs,
    browserMsUsed: row.browserMsUsed,
    title: row.title,
    errorDetail: row.errorDetail,
    replayTarget: parsedJson(
      webFetchReplayTarget.nullable(),
      row.replayTargetJson,
      null,
    ),
  };
}

function reachedUpstream(
  row: Pick<AttemptRow, "httpStatus" | "tiersTriedJson" | "redirectChainJson">,
): boolean {
  if (
    row.httpStatus !== null ||
    parsedJson(z.array(webFetchRedirectHop), row.redirectChainJson, []).length >
      0
  )
    return true;
  return parsedJson(z.array(webFetchTierTrace), row.tiersTriedJson, []).some(
    ({ tier, status, durationMs, rejectReason }) =>
      tier === "direct_http" ||
      status !== null ||
      durationMs > 0 ||
      // The gateway also records a synthetic browser tier for these two refusals.
      (!rejectReason?.startsWith("Browser Run skipped:") &&
        !rejectReason?.startsWith("Daily Browser Run budget spent (")),
  );
}

/**
 * One global identity: every web fetch's redacted trace, the daily Browser Run
 * budget and per-host cooldowns live in this object's SQLite, never in Neon.
 */
export class WebFetchEgressDurableObject
  extends SqlDurableObject
  implements WebFetchEgressRpc
{
  private readonly db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
    void ctx.blockConcurrencyWhile(() => initializeWebFetchEgress(ctx.storage));
  }

  private budgetRow(now: number): WebFetchBudget {
    const day = webFetchBudgetDay(now);
    const row = this.db
      .select()
      .from(webFetchDailyBudget)
      .where(eq(webFetchDailyBudget.day, day))
      .get();
    return {
      day,
      calls: row?.calls ?? 0,
      browserMs: row?.browserMs ?? 0,
      callLimit: WEB_FETCH_BROWSER_CALLS_PER_DAY,
      browserMsLimit: WEB_FETCH_BROWSER_MS_PER_DAY,
    };
  }

  private prune(now: number) {
    this.db
      .delete(webFetchAttempts)
      .where(lt(webFetchAttempts.createdAt, now - RETENTION_MS))
      .run();
    this.ctx.storage.sql.exec(
      `DELETE FROM web_fetch_attempts WHERE id IN (
        SELECT id FROM web_fetch_attempts ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)`,
      RETENTION_ROWS,
    );
    this.db
      .delete(webFetchDailyBudget)
      .where(lt(webFetchDailyBudget.day, webFetchBudgetDay(now - RETENTION_MS)))
      .run();
    this.db
      .delete(webFetchHostCooldowns)
      .where(lt(webFetchHostCooldowns.untilMs, now))
      .run();
  }

  recordAttempt(
    input: WebFetchAttemptInput,
    options: { now?: number } = {},
  ): { id: string; createdAt: string } {
    const now = options.now ?? Date.now();
    const id = crypto.randomUUID();
    this.ctx.storage.transactionSync(() => {
      this.db
        .insert(webFetchAttempts)
        .values({
          id,
          createdAt: now,
          caller: input.caller,
          entityType: input.entityType,
          entityId: input.entityId,
          runId: input.runId,
          host: input.host,
          requestedUrl: input.requestedUrl,
          finalUrl: input.finalUrl,
          redirectChainJson: JSON.stringify(input.redirects),
          tiersTriedJson: JSON.stringify(input.tiers),
          outcome: input.outcome,
          httpStatus: input.httpStatus,
          contentType: input.contentType,
          durationMs: Math.max(0, Math.round(input.durationMs)),
          browserMsUsed: input.browserMsUsed,
          title: input.title?.slice(0, 300) ?? null,
          contentPreview: input.contentPreview?.slice(0, PREVIEW_CHARS) ?? null,
          errorDetail: input.errorDetail?.slice(0, 2_000) ?? null,
          replayTargetJson: input.replayTarget
            ? JSON.stringify(input.replayTarget)
            : null,
        })
        .run();
      if (input.browserMsUsed)
        this.db
          .insert(webFetchDailyBudget)
          .values({
            day: webFetchBudgetDay(now),
            calls: 0,
            browserMs: input.browserMsUsed,
          })
          .onConflictDoUpdate({
            target: webFetchDailyBudget.day,
            set: {
              browserMs: sql`${webFetchDailyBudget.browserMs} + ${input.browserMsUsed}`,
            },
          })
          .run();
      this.prune(now);
    });
    return { id, createdAt: new Date(now).toISOString() };
  }

  checkAndReserveBrowserBudget(input: {
    bypassBudget: boolean;
    now?: number;
  }): WebFetchBudgetDecision {
    const now = input.now ?? Date.now();
    return this.ctx.storage.transactionSync(() => {
      const before = this.budgetRow(now);
      const allowed =
        input.bypassBudget ||
        (before.calls < before.callLimit &&
          before.browserMs < before.browserMsLimit);
      if (!allowed) return { ...before, allowed, bypassed: false };
      this.db
        .insert(webFetchDailyBudget)
        .values({ day: before.day, calls: 1, browserMs: 0 })
        .onConflictDoUpdate({
          target: webFetchDailyBudget.day,
          set: { calls: sql`${webFetchDailyBudget.calls} + 1` },
        })
        .run();
      return {
        ...before,
        calls: before.calls + 1,
        allowed,
        bypassed: input.bypassBudget,
      };
    });
  }

  getHostCooldown(host: string, now = Date.now()): WebFetchHostCooldown | null {
    const row = this.db
      .select()
      .from(webFetchHostCooldowns)
      .where(
        and(
          eq(webFetchHostCooldowns.host, host.toLowerCase()),
          gt(webFetchHostCooldowns.untilMs, now),
        ),
      )
      .get();
    return row ?? null;
  }

  setHostCooldown(input: WebFetchHostCooldown): void {
    const host = input.host.toLowerCase();
    // A longer standing cooldown is never shortened by a later, shorter one.
    this.db
      .insert(webFetchHostCooldowns)
      .values({ host, untilMs: input.untilMs, reason: input.reason })
      .onConflictDoUpdate({
        target: webFetchHostCooldowns.host,
        set: {
          untilMs: sql`max(${webFetchHostCooldowns.untilMs}, excluded.until_ms)`,
          reason: sql`excluded.reason`,
        },
      })
      .run();
  }

  listAttempts(filter: WebFetchAttemptFilter): WebFetchAttemptSummary[] {
    const where: SQL[] = [];
    if (filter.caller) where.push(eq(webFetchAttempts.caller, filter.caller));
    if (filter.host)
      where.push(eq(webFetchAttempts.host, filter.host.toLowerCase()));
    if (filter.outcome)
      where.push(eq(webFetchAttempts.outcome, filter.outcome));
    if (filter.entityType)
      where.push(eq(webFetchAttempts.entityType, filter.entityType));
    if (filter.entityId)
      where.push(eq(webFetchAttempts.entityId, filter.entityId));
    return this.db
      .select()
      .from(webFetchAttempts)
      .where(and(...where))
      .orderBy(desc(webFetchAttempts.createdAt), desc(webFetchAttempts.id))
      .limit(Math.min(filter.limit ?? DEFAULT_LIST_LIMIT, 200))
      .all()
      .map(summaryOf);
  }

  getAttempt(id: string): WebFetchAttempt | null {
    const row = this.db
      .select()
      .from(webFetchAttempts)
      .where(eq(webFetchAttempts.id, id))
      .get();
    if (!row) return null;
    return {
      ...summaryOf(row),
      redirects: parsedJson(
        z.array(webFetchRedirectHop),
        row.redirectChainJson,
        [],
      ),
      contentPreview: row.contentPreview,
    };
  }

  private dailyOutcomes(
    now: number,
  ): NonNullable<WebFetchSummary["dailyOutcomes"]> {
    const rows = this.db
      .select({
        createdAt: webFetchAttempts.createdAt,
        durationMs: webFetchAttempts.durationMs,
        outcome: webFetchAttempts.outcome,
        httpStatus: webFetchAttempts.httpStatus,
        tiersTriedJson: webFetchAttempts.tiersTriedJson,
        redirectChainJson: webFetchAttempts.redirectChainJson,
      })
      .from(webFetchAttempts)
      .where(
        and(
          gte(webFetchAttempts.createdAt, now - RETENTION_MS),
          lte(webFetchAttempts.createdAt, now),
        ),
      )
      .orderBy(webFetchAttempts.durationMs)
      .all();

    const buckets = new Map<
      string,
      {
        durations: number[];
        outcomes: Map<string, number>;
        rateLimitedCount: number;
      }
    >();
    for (const row of rows) {
      const day = webFetchBudgetDay(row.createdAt);
      let bucket = buckets.get(day);
      if (!bucket) {
        bucket = { durations: [], outcomes: new Map(), rateLimitedCount: 0 };
        buckets.set(day, bucket);
      }
      if (reachedUpstream(row)) bucket.durations.push(row.durationMs);
      if (row.httpStatus === 429) bucket.rateLimitedCount++;
      else
        bucket.outcomes.set(
          row.outcome,
          (bucket.outcomes.get(row.outcome) ?? 0) + 1,
        );
    }

    return [...buckets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, { durations, outcomes, rateLimitedCount }]) => {
        // Rows arrive sorted by duration. The existing numeric fields use zero
        // when the day has outcomes but no upstream timings.
        const quantile = (p: number) =>
          durations[Math.ceil(p * durations.length) - 1] ?? 0;
        return {
          day,
          byOutcome: [...outcomes].map(([key, count]) => ({ key, count })),
          rateLimitedCount,
          durationMsP50: quantile(0.5),
          durationMsP95: quantile(0.95),
          durationMsP99: quantile(0.99),
        };
      });
  }

  getSummary(now = Date.now()): Omit<WebFetchSummary, "available"> {
    const grouped = (
      column: typeof webFetchAttempts.caller,
      limit?: number,
    ) => {
      const query = this.db
        .select({ key: column, count: count() })
        .from(webFetchAttempts)
        .groupBy(column)
        .orderBy(desc(count()), column);
      return limit ? query.limit(limit).all() : query.all();
    };
    const total = this.db
      .select({ count: count() })
      .from(webFetchAttempts)
      .get();
    if (!total) throw new Error("Expected web fetch attempt count row");
    const budget = this.budgetRow(now);
    const dailyBudget = this.db
      .select()
      .from(webFetchDailyBudget)
      .where(
        and(
          gte(webFetchDailyBudget.day, webFetchBudgetDay(now - RETENTION_MS)),
          lt(webFetchDailyBudget.day, budget.day),
        ),
      )
      .orderBy(webFetchDailyBudget.day)
      .all();
    return {
      budget,
      dailyOutcomes: this.dailyOutcomes(now),
      dailyBudget: [
        ...dailyBudget,
        {
          day: budget.day,
          calls: budget.calls,
          browserMs: budget.browserMs,
        },
      ],
      cooldowns: this.db
        .select()
        .from(webFetchHostCooldowns)
        .where(gt(webFetchHostCooldowns.untilMs, now))
        .orderBy(desc(webFetchHostCooldowns.untilMs))
        .all(),
      total: total.count,
      byOutcome: grouped(webFetchAttempts.outcome),
      byCaller: grouped(webFetchAttempts.caller),
      byHost: grouped(webFetchAttempts.host, TOP_HOSTS),
    };
  }
}
