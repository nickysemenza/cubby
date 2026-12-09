import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { shopSyncInput } from "@cubby/schemas/run-fields";
import { and, eq, desc, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { getShopAccountNamespace } from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, run } from "~/server/db/schema";
import { attachShopOrderLineThumbnails } from "~/server/domains/purchase-import/operations/line-thumbnails";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { definePass } from "~/server/kernel/declare";
import { registerShopSyncDomainPorts } from "~/server/machinery/run/shop-sync-runner";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { intakeShopOrder, relinkUnlinkedShopOrdersPage } from "./order-intake";

registerShopSyncDomainPorts({
  intakeShopOrder,
  attachShopOrderLineThumbnails,
});

async function findActiveShopSync(
  db: Database,
  party: LedgerPartyId,
  mode: "incremental" | "backfill",
) {
  const [active] = await getDb(db)
    .select({
      id: run.id,
      trigger: run.trigger,
    })
    .from(run)
    .where(
      and(
        notDeleted(run),
        eq(run.purpose, "shop_sync"),
        eq(run.ledgerPartyId, party),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        sql`${run.input}->>'mode' = ${mode}`,
      ),
    )
    .orderBy(desc(run.startedAt))
    .limit(1);
  return active ?? null;
}

export async function startShopSync(
  db: Database,
  actor: ActorContext,
  party: LedgerPartyId,
  mode: "incremental" | "backfill",
  scheduled = false,
  from?: string,
) {
  const to = householdLocalDate();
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
  if (latest?.mode === "incremental") {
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
    mode === "backfill"
      ? (from ?? shiftPlainDate(to, -364))
      : incrementalAnchor && incrementalAnchor < recent
        ? incrementalAnchor
        : recent;
  if (since > to) throw new Error("The start date is after today.");
  const ensureInput = {
    purpose: "shop_sync" as const,
    trigger: scheduled ? ("scheduled" as const) : ("manual" as const),
    ...(scheduled && {
      clientKey:
        "shop-sync:" + party + ":" + new Date().toISOString().slice(0, 13),
    }),
    input: { kind: "shop_sync" as const, mode, from: since, to },
  };
  return withTransactionDatabase(db, async (tx) => {
    const existing = await findActiveShopSync(tx, party, mode);
    if (existing) {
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
    const createdId = await ensureRun(tx, actor, {
      ...ensureInput,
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
  const namespace = getShopAccountNamespace();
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
      if (
        member.user &&
        (await namespace.getByName(member.party).status()).connected
      ) {
        const actor = buildActorContext(member.user, "system");
        await startShopSync(db, actor, member.party, "incremental", true);
      }
    }
  }
}

export const shopSyncPass = definePass({
  name: "shop.discovery",
  async run(db, raw, claim) {
    const namespace = getShopAccountNamespace();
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
        if (
          member.user &&
          (await namespace.getByName(member.party).status()).connected
        ) {
          const actor = buildActorContext(member.user, "system");
          await claim.fenced((tx) =>
            startShopSync(tx, actor, member.party, "incremental", true),
          );
        }
      }
    }
    // Re-link durable unlinked ShopOrders when late email or bank evidence landed.
    await relinkUnlinkedShopOrdersPage(db, null, claim);
    return { cursor: raw, done: true };
  },
});
