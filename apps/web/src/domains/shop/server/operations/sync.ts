import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId, RunId } from "@cubby/schemas/identifiers";
import {
  runStatus,
  shopSyncInput,
  shopSyncScope,
  type ShopSyncInput,
} from "@cubby/schemas/run-fields";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { getExternalAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { externalAccountStub } from "~/server/generic/external-account/client";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import type { ShopSyncMode } from "../policy/read";
import { lockShopSource, readShopSourceControl } from "../repo/source-pause";
import { relinkUnlinkedShopOrdersPage } from "./order-relink";

const STRANDED_HEARTBEAT_STALE_MS = 2 * 60_000;
const STRANDED_WAIT_OVERDUE_MS = 60_000;

function shopSyncScopeMatchSql(
  mode: ShopSyncMode,
  options?: { scope?: "all"; from?: string },
) {
  if (mode !== "backfill") return sql`${run.input}->>'mode' = ${mode}`;
  if (options?.scope === "all") {
    return sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.backfill} AND ${run.input}->>'scope' = ${shopSyncScope.enum.all}`;
  }
  return sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.backfill} AND ${run.input}->>'scope' IS NULL AND ${run.input}->>'from' = ${options?.from ?? ""}`;
}

async function findActiveShopSync(
  db: Database,
  party: LedgerPartyId,
  mode: ShopSyncMode,
  options?: { scope?: "all"; from?: string; includePaused?: boolean },
) {
  const statusPredicate = options?.includePaused
    ? mode === "backfill"
      ? inArray(run.status, ["running", "paused", "paused_auth"])
      : or(
          eq(run.status, "running"),
          eq(run.status, "paused_auth"),
          and(eq(run.status, "paused"), eq(run.failureCode, "shop_sync_error")),
        )
    : eq(run.status, "running");
  const [active] = await getDb(db)
    .select({
      id: run.id,
      status: run.status,
      trigger: run.trigger,
      progress: run.progress,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        eq(run.purpose, "shop_sync"),
        eq(run.ledgerPartyId, party),
        statusPredicate,
        isNull(run.retiredAt),
        shopSyncScopeMatchSql(mode, options),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${run.status} = ${runStatus.enum.running} THEN 0 ELSE 1 END`,
      desc(run.startedAt),
      desc(run.id),
    )
    .limit(1);
  return active ?? null;
}

/**
 * Resume a paused or auth-paused Shop sync Run in place by advancing its
 * generation (`attempt`), clearing pause/wait state, and clearing an expired
 * cursor flag if present so pagination can restart cleanly without losing
 * cumulative progress or creating duplicate Runs.
 */
async function resumePausedShopSyncInTx(
  tx: Database,
  runId: RunId,
  reason: string,
): Promise<boolean> {
  const [resumed] = await getDb(tx)
    .update(run)
    .set({
      status: "running",
      failureCode: null,
      dispatchError: null,
      endedAt: null,
      heartbeatAt: new Date(),
      progress: sql`
        (coalesce(${run.progress}, '{}'::jsonb) - 'waitingUntil' - 'shopBackstopAt')
        || jsonb_build_object(
          'attempt', coalesce((${run.progress}->>'attempt')::int, 1) + 1,
          'shopStepSeq', coalesce((${run.progress}->>'shopStepSeq')::int, 0) + 1
        )
        || CASE
          WHEN jsonb_typeof(${run.progress}->'shopCursor') = 'object' THEN
            CASE
              WHEN coalesce((${run.progress}->'shopCursor'->>'cursorExpired')::boolean, false) THEN
                jsonb_build_object(
                  'shopCursor',
                  jsonb_build_object(
                    'scope', ${shopSyncScope.enum.all}::text,
                    'counts', jsonb_build_object(
                      'nativeOrders', 0,
                      'emailOrders', 0,
                      'standaloneShipments', 0,
                      'pagesFetched', 0,
                      'upstream429Count', coalesce((${run.progress}->'shopSummary'->>'upstream429Count')::int, coalesce((${run.progress}->'shopCursor'->'counts'->>'upstream429Count')::int, 0)),
                      'localDeferralCount', coalesce((${run.progress}->'shopSummary'->>'localDeferralCount')::int, coalesce((${run.progress}->'shopCursor'->'counts'->>'localDeferralCount')::int, 0))
                    )
                  ),
                  'shopSummary',
                  jsonb_build_object(
                    'pagesFetched', 0,
                    'nativeOrders', 0,
                    'emailOrders', 0,
                    'standaloneShipments', 0,
                    'upstream429Count', coalesce((${run.progress}->'shopSummary'->>'upstream429Count')::int, coalesce((${run.progress}->'shopCursor'->'counts'->>'upstream429Count')::int, 0)),
                    'localDeferralCount', coalesce((${run.progress}->'shopSummary'->>'localDeferralCount')::int, coalesce((${run.progress}->'shopCursor'->'counts'->>'localDeferralCount')::int, 0)),
                    'unresolvedOrders', 0,
                    'oldestPlacedAt', NULL,
                    'lastPageAt', NULL
                  ) || CASE
                    WHEN jsonb_typeof(${run.progress}->'shopSummary'->'activity') = 'array'
                      THEN jsonb_build_object('activity', ${run.progress}->'shopSummary'->'activity')
                    ELSE '{}'::jsonb
                  END
                )
              ELSE
                jsonb_build_object(
                  'shopCursor',
                  ((${run.progress}->'shopCursor') - 'consecutiveFailures'::text)
                )
            END
          ELSE '{}'::jsonb
        END
      `,
    })
    .where(
      and(
        eq(run.id, runId),
        eq(run.purpose, "shop_sync"),
        inArray(run.status, ["paused", "paused_auth"]),
        notDeleted(run),
        isNull(run.retiredAt),
      ),
    )
    .returning({ id: run.id });
  if (!resumed) return false;
  await recordChange(tx, { kind: "source", categories: ["run"] });
  await runAfterCommit(tx, async () => {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId,
      purpose: "shop_sync",
      reason,
    });
  });
  return true;
}

/**
 * Pause any active `running` `shop_sync` Runs for a member when their Shop
 * account disconnects or loses authorization, so Runs never sit stuck running.
 */
export async function pauseShopSyncsForDisconnect(
  db: Database,
  party: LedgerPartyId,
  detail = "Shop account was disconnected. Reconnect Shop to resume.",
): Promise<number> {
  return withTransactionDatabase(db, async (tx) => {
    const paused = await getDb(tx)
      .update(run)
      .set({
        status: "paused_auth",
        failureCode: "shop_disconnected",
        dispatchError: detail,
        progress: sql`coalesce(${run.progress}, '{}'::jsonb) - 'waitingUntil' - 'shopBackstopAt'`,
      })
      .where(
        and(
          notDeleted(run),
          eq(run.purpose, "shop_sync"),
          eq(run.ledgerPartyId, party),
          eq(run.status, "running"),
          isNull(run.retiredAt),
        ),
      )
      .returning({ id: run.id });
    if (paused.length > 0) {
      await recordChange(tx, { kind: "source", categories: ["run"] });
    }
    return paused.length;
  });
}

/**
 * Automatically resume `paused_auth` `shop_sync` Runs for a member after Shop
 * OAuth is reconnected or confirmed healthy. When `includeTransientErrors` is
 * set (scheduled sweep), also resumes Runs paused on transient `shop_sync_error`
 * outages across every mode (dated/all backfill, incremental, tracking) so a
 * short outage recovers without manual intervention or duplicate concurrent Runs.
 */
export async function resumeAuthPausedShopSyncs(
  db: Database,
  party: LedgerPartyId,
  reason = "auth_recovered",
  options?: { includeTransientErrors?: boolean },
): Promise<number> {
  return withTransactionDatabase(db, async (tx) => {
    const statusFilter = options?.includeTransientErrors
      ? or(
          eq(run.status, "paused_auth"),
          and(eq(run.status, "paused"), eq(run.failureCode, "shop_sync_error")),
        )
      : eq(run.status, "paused_auth");
    const paused = await getDb(tx)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          notDeleted(run),
          eq(run.purpose, "shop_sync"),
          eq(run.ledgerPartyId, party),
          statusFilter,
          isNull(run.retiredAt),
        ),
      );
    let resumedCount = 0;
    for (const row of paused) {
      if (await resumePausedShopSyncInTx(tx, row.id, reason)) {
        resumedCount += 1;
      }
    }
    return resumedCount;
  });
}

/**
 * Re-enqueue an idempotent `run_step` for active `running` backfill Runs whose
 * queue message or DO backstop appears stranded.
 */
export async function recoverStrandedShopBackfills(
  db: Database,
  party: LedgerPartyId,
  options?: { force?: boolean; now?: number },
): Promise<number> {
  const now = options?.now ?? Date.now();
  const staleCutoff = new Date(now - STRANDED_HEARTBEAT_STALE_MS);
  const overdueCutoff = new Date(now - STRANDED_WAIT_OVERDUE_MS);
  const running = await getDb(db)
    .select({
      id: run.id,
      heartbeatAt: run.heartbeatAt,
      updatedAt: run.updatedAt,
      progress: run.progress,
      failureCode: run.failureCode,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        eq(run.purpose, "shop_sync"),
        eq(run.ledgerPartyId, party),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.backfill}`,
      ),
    );
  const waitSchema = z.object({
    waitingUntil: z.iso.datetime({ offset: true }).optional(),
    shopBackstopAt: z.iso.datetime({ offset: true }).optional(),
  });
  let woken = 0;
  for (const row of running) {
    const parsed = waitSchema.safeParse(row.progress).data;
    const waitingUntilMs = parsed?.waitingUntil
      ? Date.parse(parsed.waitingUntil)
      : NaN;
    const backstopMs = parsed?.shopBackstopAt
      ? Date.parse(parsed.shopBackstopAt)
      : NaN;
    const lastTouch = row.heartbeatAt ?? row.updatedAt;
    const stranded =
      Boolean(options?.force) ||
      (Number.isFinite(backstopMs) && backstopMs <= overdueCutoff.getTime()) ||
      (Number.isFinite(waitingUntilMs) &&
        waitingUntilMs <= overdueCutoff.getTime()) ||
      (!Number.isFinite(waitingUntilMs) &&
        !Number.isFinite(backstopMs) &&
        lastTouch <= staleCutoff);
    if (!stranded) continue;
    if (options?.force) {
      await getDb(db)
        .update(run)
        .set({
          failureCode: null,
          progress: sql`coalesce(${run.progress}, '{}'::jsonb) - 'waitingUntil' - 'shopBackstopAt'`,
        })
        .where(and(eq(run.id, row.id), eq(run.status, "running")));
    }
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId: row.id,
      purpose: "shop_sync",
      reason: options?.force ? "rate_limit_cleared" : "backfill_recovery",
    });
    woken += 1;
  }
  return woken;
}

export function startShopSync(
  db: Database,
  actor: ActorContext,
  party: LedgerPartyId,
  mode: ShopSyncMode,
  scheduled?: false,
  from?: string,
): Promise<RunId>;
export function startShopSync(
  db: Database,
  actor: ActorContext,
  party: LedgerPartyId,
  mode: ShopSyncMode,
  scheduled: true,
  from?: string,
): Promise<RunId | null>;
export async function startShopSync(
  db: Database,
  actor: ActorContext,
  party: LedgerPartyId,
  mode: ShopSyncMode,
  scheduled = false,
  from?: string,
) {
  const to = householdLocalDate();
  const isFullBackfill = mode === "backfill" && from === undefined;
  let runInput: ShopSyncInput;
  if (isFullBackfill) {
    runInput = { kind: "shop_sync", mode: "backfill", scope: "all" };
  } else {
    const [last] = await getDb(db)
      .select({ input: run.input, progress: run.progress })
      .from(run)
      .where(
        and(
          notDeleted(run),
          eq(run.purpose, "shop_sync"),
          eq(run.ledgerPartyId, party),
          eq(run.status, "completed"),
          sql`${run.input}->>'mode' = ${shopSyncInput.shape.mode.enum.incremental}`,
        ),
      )
      .orderBy(desc(run.endedAt))
      .limit(1);
    const latest = shopSyncInput.safeParse(last?.input).data;
    const recent = shiftPlainDate(to, -13);
    let incrementalAnchor: string | null = null;
    if (latest?.mode === "incremental" && latest.from && latest.to) {
      const progressCoverageSchema = z.object({
        partialCoverage: z.boolean().optional(),
        provenCoveredThrough: z.iso.date().nullable().optional(),
        skippedDays: z.array(z.object({ day: z.iso.date() })).optional(),
      });
      const parsedProgress = progressCoverageSchema.safeParse(
        last?.progress,
      ).data;
      const skipped = (parsedProgress?.skippedDays ?? [])
        .map((entry) => entry.day)
        .sort();
      // Never advance incremental coverage past an unproven skipped day.
      incrementalAnchor =
        skipped[0] ??
        (parsedProgress?.partialCoverage === true
          ? (parsedProgress.provenCoveredThrough ?? latest.from)
          : latest.to);
    }
    const since =
      mode === "tracking"
        ? to
        : mode === "backfill"
          ? from!
          : incrementalAnchor && incrementalAnchor < recent
            ? incrementalAnchor
            : recent;
    if (since > to) throw new Error("The start date is after today.");
    runInput = { kind: "shop_sync", mode, from: since, to };
  }
  const ensureInput = {
    purpose: "shop_sync" as const,
    trigger: scheduled ? ("scheduled" as const) : ("manual" as const),
    ...(scheduled && {
      clientKey: `shop-sync:${mode === "incremental" ? "" : `${mode}:`}${party}:${new Date().toISOString().slice(0, 13)}`,
    }),
    input: runInput,
  };
  const matchOptions = isFullBackfill
    ? { scope: "all" as const, includePaused: !scheduled }
    : mode === "backfill"
      ? { from: from!, includePaused: !scheduled }
      : { includePaused: !scheduled };
  return withTransactionDatabase(db, async (tx) => {
    if (scheduled) await lockShopSource(tx, party);
    const existing = await findActiveShopSync(tx, party, mode, matchOptions);
    if (existing) {
      if (existing.status === "paused" || existing.status === "paused_auth") {
        await resumePausedShopSyncInTx(tx, existing.id, "manual_resume");
        return existing.id;
      }
      await runAfterCommit(tx, async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "run_step",
          runId: existing.id,
          purpose: "shop_sync",
          reason:
            existing.trigger === "scheduled"
              ? "scheduled_retry"
              : "manual_resume",
        });
      });
      return existing.id;
    }
    // A source pause holds new scheduled scans at admission. Existing Runs
    // keep their generation, saved pages, retry dates, and recovery path.
    if (scheduled && (await readShopSourceControl(tx, party))?.pauseReason)
      return null;
    const createdId = await ensureRun(tx, actor, {
      ...ensureInput,
      ledgerPartyId: party,
      execution: false,
    });
    await getDb(tx)
      .update(run)
      .set({
        progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('attempt', coalesce((${run.progress}->>'attempt')::int, 1))`,
      })
      .where(
        and(
          eq(run.id, createdId),
          eq(run.purpose, "shop_sync"),
          eq(run.status, "running"),
        ),
      );
    // Always enqueue an idempotent run_step job for live running rows so a
    // prior failed after-commit enqueue is recovered on same-hour retries.
    const [liveRow] = await getDb(tx)
      .select({ id: run.id })
      .from(run)
      .where(
        and(
          eq(run.id, createdId),
          eq(run.purpose, "shop_sync"),
          eq(run.status, "running"),
        ),
      )
      .limit(1);
    if (liveRow) {
      await runAfterCommit(tx, async () => {
        await enqueueBackgroundJob({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "run_step",
          runId: createdId,
          purpose: "shop_sync",
          reason: scheduled ? "scheduled_start" : "manual_start",
        });
      });
    }
    return createdId;
  });
}

/** Runs one daytime Shop discovery sweep directly without kernel passes (ADR 0036). */
export async function runDirectShopDiscovery(db: Database): Promise<void> {
  const namespace = getExternalAccountNamespace();
  if (namespace) {
    const members = await getDb(db)
      .select({ party: ledgerParty.id, user: ledgerParty.userId })
      .from(ledgerParty)
      .where(
        and(
          notDeleted(ledgerParty),
          eq(ledgerParty.kind, "member"),
          isNotNull(ledgerParty.userId),
        ),
      );
    for (const member of members) {
      if (!member.user) continue;
      const accountStatus = await externalAccountStub(
        "shop",
        member.party,
        namespace,
      )?.status();
      if (accountStatus?.connected) {
        const actor = buildActorContext(member.user, "system");
        await resumeAuthPausedShopSyncs(
          db,
          member.party,
          "scheduled_recovery",
          { includeTransientErrors: true },
        );
        await recoverStrandedShopBackfills(db, member.party);
        // The light in-progress poll refreshes active packages without
        // spending the date-window pagination budget.
        await startShopSync(db, actor, member.party, "tracking", true);
        await startShopSync(db, actor, member.party, "incremental", true);
      } else if (accountStatus && !accountStatus.connected) {
        await pauseShopSyncsForDisconnect(
          db,
          member.party,
          accountStatus.issue ??
            "Shop account is disconnected. Reconnect Shop to resume.",
        );
      }
    }
  }
  // Re-link one page of durable unlinked ShopOrders when late email or bank
  // evidence landed. Any remaining pages are drained by the scheduled daily
  // `purchase-discovery` sweep (`shop_orders` phase in `discoverPurchases`).
  await relinkUnlinkedShopOrdersPage(db, null);
}
