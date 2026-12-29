import type { ActorContext } from "@cubby/schemas/context";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { z } from "zod";

import { plainDateDaysBetween } from "~/lib/household-date";
import { distinctWebsiteDomain } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { requestedRows } from "~/server/db/helpers/requested";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState, vendor } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "../policy/order-identity";
import { arePurchasersCompatible } from "../policy/order-match";
import { orderIdentityTokens } from "../policy/payment-keys";
import { resolveCanonicalEntityId } from "./canonical-entity";

/**
 * The household's answer after it undid an itemization: this member's order at
 * this store stays as it was. The order's evidence, whichever source brings
 * it and whenever, then neither creates nor enriches a Purchase. Only an
 * explicit new itemization of the same order lifts it.
 */

/** The `noop` reason of evidence for an order whose itemization was undone. */
export const ITEMIZATION_UNDONE = "itemization_undone";

const SUBJECT = "itemizationUndo";
const undoneOrder = z.object({
  purchaseId: z.string(),
  receiptRef: z.string(),
  vendorId: z.string(),
  ledgerPartyId: z.string().nullable(),
  /** The order's own total and day, to know it again without its number. */
  totalMinor: z.number().nullable(),
  date: z.string().nullable(),
  /** Identity retained when undo also retires the newly booked Vendor. */
  seller: z.object({ name: z.string(), domain: z.string() }).optional(),
});
type UndoneOrder = z.output<typeof undoneOrder>;

type Candidate = Parameters<typeof orderIdentityTokens>[0];
type OrderScope = {
  /** Every Vendor id of the store, its known sibling retailers included. */
  vendorIds: readonly string[];
  ledgerPartyId: string | null;
  candidate: Candidate;
};

const subjectsOf = (candidate: Candidate) =>
  orderIdentityTokens(candidate).map((token) => `${SUBJECT}:${token}`);
/** An undone order that printed no number is known by its Purchase. */
const unnumberedAt = (purchaseId: string) =>
  `${SUBJECT}:purchase:${purchaseId}`;
const slotOf = (order: UndoneOrder) =>
  `${order.vendorId}:${order.ledgerPartyId ?? "household"}`;

type Evidence = {
  totalMinor: bigint | null;
  date: string | null;
  /** The Purchase this evidence already belongs to, or is asked for. */
  linkedPurchaseId: string | null;
};
const isAlike = (order: UndoneOrder, evidence: Evidence) =>
  (evidence.linkedPurchaseId === null ||
    evidence.linkedPurchaseId === order.purchaseId) &&
  (!order.date ||
    !evidence.date ||
    Math.abs(plainDateDaysBetween(order.date, evidence.date)) <=
      ORDER_BANK_MATCH_WINDOW_DAYS);

const isFarFrom = (order: UndoneOrder, date: string | null) =>
  date !== null &&
  order.date !== null &&
  Math.abs(plainDateDaysBetween(order.date, date)) > ORDER_ID_REUSE_DAYS;

/** The live undo decisions of this order, of the unnumbered one on its Purchase,
 * or, without a number, of its look-alike. */
async function undoneOrders(
  tx: Database,
  { vendorIds, ledgerPartyId, candidate }: OrderScope,
  evidence?: Evidence,
) {
  const subjects = subjectsOf(candidate);
  if (evidence?.linkedPurchaseId)
    subjects.push(unnumberedAt(evidence.linkedPurchaseId));
  const unnumbered = normalizeOrderKey(candidate?.orderId ?? "")
    ? undefined
    : evidence;
  const named = subjects.length
    ? inArray(decisionCurrentState.subject, subjects)
    : undefined;
  const alike =
    unnumbered && unnumbered.totalMinor !== null
      ? and(
          eq(decisionCurrentState.subjectType, SUBJECT),
          sql`${decisionCurrentState.value}->>'totalMinor' = ${String(unnumbered.totalMinor)}`,
        )
      : undefined;
  if (!named && !alike) return [];
  const rows = await repositoryQueries(tx)
    .select({
      subject: decisionCurrentState.subject,
      slot: decisionCurrentState.slot,
      value: decisionCurrentState.value,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, decisionChannel.enum.assignment),
        eq(decisionCurrentState.kind, decisionKind.enum.set),
        or(named, alike),
      ),
    );
  const orders = rows.map((row) => undoneOrder.parse(row.value));
  const liveVendors =
    vendorIds.length && orders.some(({ seller }) => seller)
      ? await repositoryQueries(tx)
          .select({
            name: vendor.name,
            aliases: vendor.aliases,
            website: vendor.website,
          })
          .from(vendor)
          .where(
            and(
              sql`${vendor.id} = ANY(${textArrayParam(vendorIds)}::uuid[])`,
              notDeleted(vendor),
            ),
          )
      : [];
  const matches = await Promise.all(
    rows.map(async (row, index) => {
      const order = orders[index]!;
      const { seller } = order;
      const isNamed = subjects.includes(row.subject);
      return (
        arePurchasersCompatible(order.ledgerPartyId, ledgerPartyId) &&
        (isNamed || (unnumbered && isAlike(order, unnumbered))) &&
        (vendorIds.includes(order.vendorId) ||
          (isNamed &&
            seller &&
            liveVendors.some(
              (row) =>
                distinctWebsiteDomain(row.website) === seller.domain &&
                [row.name, ...row.aliases].some(
                  (name) =>
                    statementMerchantKey(name) ===
                    statementMerchantKey(seller.name),
                ),
            )) ||
          vendorIds.includes(
            await resolveCanonicalEntityId(tx, order.vendorId),
          ))
      );
    }),
  );
  return rows.filter((_, index) => matches[index]);
}

/**
 * Whether this evidence is for an order the household undid. Evidence that
 * prints no order number counts when its store, total and day are that
 * order's, unless a member already said which Purchase it belongs to. The
 * same number on a day far from that order's is `reused`: a store may number
 * another order alike, so a member tells the two apart.
 */
export async function matchUndoneOrder(
  tx: Database,
  scope: OrderScope & {
    booking: { totalMinor: bigint | null; date: string | null };
    hasMemberTarget: boolean;
    linkedPurchaseId: string | null;
    /** The Purchases a member named as other orders. */
    distinctFrom?: readonly string[];
  },
): Promise<"undone" | "reused" | null> {
  const numbered = normalizeOrderKey(scope.candidate?.orderId ?? "") !== "";
  const found = (
    await undoneOrders(
      tx,
      scope,
      scope.hasMemberTarget
        ? undefined
        : {
            totalMinor: scope.booking.totalMinor,
            date: scope.booking.date,
            linkedPurchaseId: scope.linkedPurchaseId,
          },
    )
  ).filter(
    ({ value }) =>
      !scope.distinctFrom?.includes(undoneOrder.parse(value).purchaseId),
  );
  if (!found.length) return null;
  const { date } = scope.booking;
  const isReused = found.every(({ value }) => {
    const order = undoneOrder.parse(value);
    return (
      numbered &&
      scope.linkedPurchaseId !== order.purchaseId &&
      isFarFrom(order, date)
    );
  });
  if (!isReused) return "undone";
  return scope.hasMemberTarget ? null : "reused";
}

/**
 * The Purchases whose undone order printed this number, when this order's day
 * is too far from all of theirs to be the same one. Their undo then says
 * nothing about it, and settlement asks a member to tell the two apart.
 */
export async function reusedNumberPurchases(
  tx: Database,
  scope: OrderScope,
  date: string | null,
): Promise<string[]> {
  if (!normalizeOrderKey(scope.candidate?.orderId ?? "") || !date) return [];
  const orders = (await undoneOrders(tx, scope)).map(({ value }) =>
    undoneOrder.parse(value),
  );
  return orders.every((order) => isFarFrom(order, date))
    ? [...new Set(orders.map((order) => order.purchaseId))]
    : [];
}

/** Record the undo for every printed identity of the order, or for its Purchase. */
export async function recordUndoneOrder(
  tx: Database,
  actor: ActorContext,
  candidate: Candidate,
  order: UndoneOrder,
): Promise<void> {
  const named = subjectsOf(candidate);
  const subjects = named.length ? named : [unnumberedAt(order.purchaseId)];
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      subjects.map((subject) => ({
        channel: "assignment" as const,
        kind: "set" as const,
        subject,
        slot: slotOf(order),
        field: SUBJECT,
        value: order,
        ...decisionActor(actor),
      })),
    );
}

/** An explicit new itemization of this order answers its earlier undo, or only
 * the undo on `purchaseIds`, when a member said whether these are its order. */
export async function releaseUndoneOrder(
  tx: Database,
  actor: ActorContext,
  scope: OrderScope,
  purchaseIds?: readonly string[],
  /** What a member asked to itemize again, and where. */
  asked?: Evidence,
): Promise<void> {
  const found = (await undoneOrders(tx, scope, asked)).filter(
    ({ value }) =>
      !purchaseIds || purchaseIds.includes(undoneOrder.parse(value).purchaseId),
  );
  if (!found.length) return;
  const receipts = requestedRows(
    found.map(({ value }) => undoneOrder.parse(value)),
    { receiptRef: "text", purchaseId: "text" },
    "undone_receipts",
  );
  const q = repositoryQueries(tx);
  const currentTokens = await q
    .select({
      subject: decisionCurrentState.subject,
      slot: decisionCurrentState.slot,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.channel, decisionChannel.enum.assignment),
        eq(decisionCurrentState.kind, decisionKind.enum.set),
        eq(decisionCurrentState.subjectType, SUBJECT),
        sql`EXISTS (
          SELECT 1 FROM ${receipts.from}
          WHERE ${receipts.col("receiptRef")} = ${decisionCurrentState.value}->>'receiptRef'
            AND ${receipts.col("purchaseId")} = ${decisionCurrentState.value}->>'purchaseId'
        )`,
      ),
    );
  if (!currentTokens.length) return;
  await q.insert(decision).values(
    currentTokens.map(({ subject, slot }) => ({
      channel: "assignment" as const,
      kind: "release" as const,
      subject,
      slot,
      field: SUBJECT,
      value: null,
      ...decisionActor(actor),
    })),
  );
}

/** Names the receipt of a grouped fold, or of a charge that joined its order. */
export const DUPLICATE_FOLD_FIELD = "grouped-duplicate-reconcile";

export const decisionActor = (actor: ActorContext) => ({
  other: null,
  actorKind:
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const),
  actorId: actor.agentId ?? actor.userId,
});
