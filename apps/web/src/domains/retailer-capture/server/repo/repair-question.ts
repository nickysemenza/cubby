import type { ActorContext } from "@cubby/schemas/context";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { repairLineSubject } from "~/domains/expense/server/repo/product-link-hold";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import type { Database } from "~/server/db";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import {
  markShared,
  readRepairAsks,
  recordRepairAsk,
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

/**
 * Ask the purchase's member about one item or order. It joins the one open
 * question the purchase has, in place of what that asked about the same
 * thing. What the member left as it is, on the same evidence, is not asked
 * again, and closes what another page had asked about it. Returns whether it
 * asked.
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
  const [open] = await q
    .select()
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.clusterKey, clusterKey),
        eq(needsYouQuestion.status, "open"),
      ),
    );
  // What another owner was asked cannot be answered by this one.
  const older =
    open?.memberPartyId === memberPartyId
      ? (readRepairAsks(open.metadata)?.repairAsks ?? [])
      : [];
  if (held && !older.some(({ slot }) => slot === ask.slot)) return false;
  const all = markShared([...older, ask]);
  const bySlot = new Map(all.map((one) => [one.slot, one]));
  if (held) bySlot.delete(ask.slot);
  else await recordRepairAsk(tx, ask);
  await upsertNeedsYouQuestion(tx, {
    dedupeKey: open?.dedupeKey ?? `${clusterKey}:${crypto.randomUUID()}`,
    clusterKey,
    kind: "triage_decision",
    primaryEntity: "purchase",
    primaryEntityId: purchase.id,
    primaryShortcode: purchase.shortcode,
    memberPartyId,
    // Read from the entries still open, by `repairQuestionView`.
    prompt: ask.title,
    actions: [],
    metadata: { repairAsks: [...bySlot.values()] },
  });
  return !held;
}
