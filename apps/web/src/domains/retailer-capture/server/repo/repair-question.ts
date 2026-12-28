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
  // What another owner was asked cannot be answered by this one, and settled
  // questions stay closed rather than being reopened.
  const standsRows: {
    row: (typeof openRows)[number];
    ask: RepairAsk;
  }[] = [];
  for (const row of openRows) {
    if (row.memberPartyId !== memberPartyId || !row.stillOpen) {
      if (row.memberPartyId !== memberPartyId)
        await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
      continue;
    }
    const existingAsk = readRepairAsk(row.metadata);
    if (existingAsk) standsRows.push({ row, ask: existingAsk });
  }
  const existing = standsRows.find(({ ask: one }) => one.slot === ask.slot);
  if (held && !existing) return false;
  if (held && existing) {
    await dismissNeedsYouByDedupeKey(tx, existing.row.dedupeKey);
    return false;
  }
  // This Run did ask, also when the question already says so.
  await recordRepairAsk(tx, ask);
  // Only the Run and its page differ, and an answer works from either.
  if (
    existing &&
    existing.ask.shown === ask.shown &&
    (await isAnswerable(tx, existing.ask))
  )
    return true;
  const siblings = standsRows.filter(({ ask: one }) => one.slot !== ask.slot);
  const incoming: RepairAsk = existing?.ask.shared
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
