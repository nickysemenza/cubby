import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, type LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, eq, getTableColumns, isNull, sql } from "drizzle-orm";

import { repairLineSubject } from "~/domains/expense/server/repo/product-link-hold";
import {
  dismissNeedsYouByDedupeKey,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  decisionCurrentState,
  purchase as purchases,
  run,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { currentRepairTarget, targetPurchase } from "./purchase-scope";
import {
  markShared,
  openRepairAsk,
  readRepairAsk,
  recordRepairAsk,
  repairAskActions,
  repairAskPrompt,
  type RepairAsk,
} from "./repair-ask";

/** Where a member's "leave it" is kept. On an item it is the same hold that
 * an undone link leaves, so nothing automatic links the item either. */
const leftAs = ({ slot, item }: RepairAsk, purchaseId: string) => ({
  subject: `${repairLineSubject}:${item?.id ?? purchaseId}`,
  slot: item ? "productId" : slot,
});

export async function leaveAsIs(
  tx: Database,
  actor: ActorContext,
  purchaseId: string,
  ask: RepairAsk,
) {
  await repositoryQueries(tx)
    .insert(decision)
    .values({
      ...leftAs(ask, purchaseId),
      channel: "assignment",
      kind: "none",
      field: repairLineSubject,
      value: { seen: ask.seen, orderKey: ask.order?.orderKey ?? null },
      ...decisionActor(actor),
    });
}

/** Whether an answer can still be written from the page of the Run that asked.
 * The Run may be over. */
async function isAnswerable(
  tx: Database,
  { runId, purchaseShortcode }: RepairAsk,
) {
  const q = repositoryQueries(tx);
  const [prior] = await q
    .select({ input: run.input })
    .from(run)
    .where(
      and(
        eq(run.id, parseEntityId("run", runId)),
        notDeleted(run),
        isNull(run.retiredAt),
        currentRepairTarget(),
      ),
    );
  const input = purchaseRepairRunInput.safeParse(prior?.input);
  if (!input.success) return false;
  const scope = targetPurchase(input.data, purchaseShortcode, true);
  return (
    !!scope &&
    (await q.$count(purchases, and(scope, notDeleted(purchases)))) > 0
  );
}

/**
 * Ask the purchase's member about one item or order. It joins the one open
 * question the purchase has, in place of what that asked about the same
 * thing, and leaves the question as it is when that was the same. What the
 * member left as it is, on the same evidence, is not asked again, and closes
 * what another page had asked about it. Returns whether the member is asked.
 */
export async function askMember(
  tx: Database,
  purchase: { id: string; shortcode: string },
  memberPartyId: LedgerPartyId,
  ask: RepairAsk,
) {
  const q = repositoryQueries(tx);
  const left = leftAs(ask, purchase.id);
  const held = await q.$count(
    decisionCurrentState,
    and(
      eq(decisionCurrentState.subject, left.subject),
      eq(decisionCurrentState.channel, "assignment"),
      eq(decisionCurrentState.slot, left.slot),
      sql`${decisionCurrentState.value}->>'seen' = ${ask.seen}`,
    ),
  );
  const clusterKey = `repair:${purchase.id}`;
  const openRows = await q
    .select({
      ...getTableColumns(needsYouQuestion),
      stillOpen: openRepairAsk(),
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, clusterKey),
        eq(needsYouQuestion.status, "open"),
      ),
    );
  // Dismiss rows owned by another member or legacy rows without `repairAsk`.
  // Same-member rows (including settled siblings) stay in `markShared` so a
  // listing seen on two items stays marked shared; settled same-slot rows are
  // dismissed before upserting so undoing an order page cannot resurrect two.
  const memberRows: {
    row: (typeof openRows)[number];
    ask: RepairAsk;
  }[] = [];
  for (const row of openRows) {
    const existingAsk = readRepairAsk(row.metadata);
    if (row.memberPartyId !== memberPartyId || !existingAsk) {
      await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
      continue;
    }
    memberRows.push({ row, ask: existingAsk });
  }
  const sameSlot = memberRows.filter(({ ask: one }) => one.slot === ask.slot);
  const existing = sameSlot.find(({ row }) => row.stillOpen);
  const staleSameSlot = sameSlot.filter(({ row }) => !row.stillOpen);
  if (held && !existing) return false;
  if (!held) await recordRepairAsk(tx, ask);
  // Only the Run and its page differ, and an answer works from either.
  if (
    !held &&
    existing &&
    existing.ask.shown === ask.shown &&
    (await isAnswerable(tx, existing.ask))
  )
    return true;
  const siblings = memberRows.filter(({ ask: one }) => one.slot !== ask.slot);
  const incoming: RepairAsk = sameSlot.some(({ ask: one }) => one.shared)
    ? { ...ask, shared: true }
    : ask;
  const all = markShared([...siblings.map(({ ask: one }) => one), incoming]);
  const bySlot = new Map(all.map((one) => [one.slot, one]));
  for (const { row, ask: prev } of siblings) {
    const updated = bySlot.get(prev.slot);
    if (updated && updated.shared !== prev.shared) {
      await q
        .update(needsYouQuestion)
        .set({
          metadata: { ...row.metadata, repairAsk: updated },
          updatedAt: new Date(),
        })
        .where(eq(needsYouQuestion.id, row.id));
    }
  }
  for (const { row } of staleSameSlot)
    await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
  if (held) {
    if (existing) await dismissNeedsYouByDedupeKey(tx, existing.row.dedupeKey);
    return false;
  }
  const nextAsk = bySlot.get(ask.slot)!;
  await upsertNeedsYouQuestion(tx, {
    dedupeKey:
      existing?.row.dedupeKey ??
      `${clusterKey}:${ask.slot}:${crypto.randomUUID()}`,
    clusterKey,
    kind: "triage_decision",
    primaryEntity: "purchase",
    primaryEntityId: purchase.id,
    primaryShortcode: purchase.shortcode,
    memberPartyId,
    prompt: repairAskPrompt(nextAsk),
    actions: repairAskActions(nextAsk),
    metadata: {
      repairAsk: nextAsk,
      reason: nextAsk.reason,
      unrankedActions: true,
    },
  });
  return true;
}
