import type { ActorContext } from "@cubby/schemas/context";
import { expenseUpdateData } from "@cubby/schemas/entities/expense";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type RunId,
  userId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";

import { emailLinkDecisionsReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import {
  chargesNotOfOrder,
  memberChosenCharge,
} from "~/domains/email/server/repo/email-purchase-decision";
import { updateExpenses } from "~/domains/expense/server/repo/crud";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import type {
  RetainedMail,
  RetainedMailRow,
} from "~/domains/mail/server/repo/retained-mail";
import { watchNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import {
  bareWord,
  printedNumbers,
} from "~/domains/purchase-import/server/policy/mail-order-proof";
import { readCompleteMail } from "~/domains/purchase-import/server/repo/gmail/read-content";
import { isOpenTotal } from "~/domains/purchase-money/server/policy/import-plan";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { releaseUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { joinedCharge } from "~/domains/purchase-money/server/repo/open-order-charge";
import { orderEventKey } from "~/domains/purchase-money/server/repo/order-evidence";
import {
  fittingCharge,
  readOrderReviewCandidates,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  loadItemizationGraph,
  ownUndoneHolds,
  readItemizations,
  recordItemization,
  splitShares,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  AGGREGATE_TRANSFER_CAUSE,
  UNPRICED_TOTAL_MISMATCH,
  keepApart,
  loadCarriedChoices,
  openGroupedDuplicateSettlementReview,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import {
  mailProofVendor,
  senderProofVendors,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import type { SettleOrderOutcome } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import {
  printedAmounts,
  statesTotal,
} from "~/domains/retailer-capture/server/policy/printed-order";
import { releaseHold } from "~/domains/retailer-capture/server/repo/held-receipts";
import { repairWritesEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { senderAddress } from "~/lib/vendor/domains";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityLink,
  expense,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { AppError, createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { resolveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

type Observation = typeof sourceOrderObservation.$inferSelect;

/**
 * Whether this mail may fill the one booked charge it fits: one of any kind,
 * but no cancellation or refund, that prints the whole order and labels exactly
 * this total. A parcel it brings is not part
 * of the undo, so such a mail still asks.
 */
export async function mailFillsBooked(
  tx: Database,
  mail: RetainedMail | null,
  extraction: Observation["extraction"],
  verifiedShopReceipt = false,
): Promise<boolean> {
  const order = extraction.candidate;
  if (
    !mail ||
    !order ||
    !(extraction.status === "ready" || isOpenTotal(extraction)) ||
    isReversal(order) ||
    order.shipments?.length ||
    order.currency !== "USD" ||
    order.printedGrandTotal === null ||
    order.payments.some(
      ({ amount }) => amount !== null && amount !== order.printedGrandTotal,
    )
  )
    return false;
  const { text, truncated } = readCompleteMail(mail.content);
  // An order number is no sum, also not in "Order 1001 is paid".
  const lines = [mail.subject, text].join("\n");
  const printed = lines.replace(/\S+/gu, (word) =>
    bareWord(word) === bareWord(order.orderId ?? " ") ? " " : word,
  );
  // The sealed Shop and its exact payment citation can show a prepaid
  // preorder. A balance or installment elsewhere still blocks the fill.
  const [payment] = order.payments;
  const paidPreorderQuotes =
    verifiedShopReceipt &&
    order.payments.length === 1 &&
    payment?.tender === "card" &&
    payment.cardLastFour &&
    payment.amount === order.printedGrandTotal
      ? order.sourceReferences?.lines.filter(
          (_, index) => order.lines[index]?.lineKind === "principal",
        )
      : undefined;
  return (
    !truncated &&
    statesTotal(
      printed,
      order.printedGrandTotal,
      order.lines,
      paidPreorderQuotes,
    ) &&
    (await repairWritesEnabled(tx))
  );
}

/** What a mail without a total says about its order's charge. */
type UnpricedCharge = {
  orderKey: string;
  nothingDue: boolean;
  chargedFrom: string | null;
};

/** The booked charges near a mail that its member did not decide on yet, none
 * from before `chargedFrom`, and none at all if the mail prints nothing due. */
export async function undecidedCharges(
  tx: Database,
  mail: RetainedMailRow,
  vendorId: VendorId,
  unpriced: UnpricedCharge | null,
) {
  if (unpriced?.nothingDue) return [];
  const chargedFrom = unpriced?.chargedFrom;
  const charges = (
    await readOrderReviewCandidates(tx, { ...mail, vendorId })
  ).filter(
    ({ basis, date }) =>
      basis === "statement_lump" &&
      !(chargedFrom && date && date < chargedFrom),
  );
  if (!charges.length) return [];
  const decided = emailLinkDecisionsReadForEmail(sql`${mail.emailId}::uuid`);
  const choices = await repositoryQueries(tx)
    .select({ code: purchase.shortcode })
    .from(decided)
    .innerJoin(purchase, eq(purchase.id, decided.purchaseId))
    .where(and(eq(decided.active, true), eq(decided.authority, "member")));
  const settled = new Set<string>([
    ...choices.map(({ code }) => code),
    ...(unpriced ? await chargesNotOfOrder(tx, unpriced.orderKey) : []),
  ]);
  return charges.filter(({ id }) => !settled.has(id));
}

/**
 * The booked charges to ask a member about: each of the mail's proven Vendor,
 * within 14 days, for an amount it prints, that they did not decide on yet. One
 * that already has an order number counts only if the mail prints it. A
 * mail that names an order without its total asks about the only charge near
 * it. An answer only links, so also a charge that someone edited, which no
 * order fills. The fill still needs `mailFillsBooked`.
 */
export async function chargesToOffer(
  tx: Database,
  found: RetainedMailRow,
  readOriginal: () => Promise<RetainedMail>,
  unpriced: UnpricedCharge | null,
): Promise<PurchaseId[]> {
  if (!found.receivedAt) return [];
  // An address alone proves most Vendors; only a disputed one needs the text.
  const address = senderAddress(found.sender);
  if (!address) return [];
  const known = await readSenderAttributions(tx, [address]);
  let mail: RetainedMail | undefined;
  let vendorId = (await senderProofVendors(tx, [address], known)).get(
    address,
  )?.id;
  const needsPerMessageProof =
    (!vendorId &&
      (known[0]?.state === "disputed" || known[0]?.state === "shared")) ||
    (vendorId !== undefined &&
      (await loadSiblingVendorIds(tx, vendorId)).length > 0);
  if (needsPerMessageProof) {
    mail = await readOriginal();
    vendorId = (await mailProofVendor(tx, mail))?.vendor.id;
  }
  if (!vendorId) return [];
  const charges = await undecidedCharges(tx, found, vendorId, unpriced);
  if (!charges.length) return [];
  const original = mail ?? (await readOriginal());
  const { text } = readCompleteMail(original.content);
  const printed = printedAmounts(text);
  const numbers = printedNumbers(text);
  const fits = await Promise.all(
    charges.flatMap(({ amount, date, id, orderId }) =>
      amount &&
      date &&
      (orderId === null || numbers.includes(normalizeOrderKey(orderId))) &&
      (printed.has(Math.round(amount * 100)) ||
        (unpriced && charges.length === 1))
        ? fittingCharge(tx, {
            mail: original,
            vendorId,
            code: id,
            // Import asks about each of these, so offer each, whatever its day.
            date,
            totalMinor: moneyToMinor(amount),
            orderId: null,
            heldNumber: orderId,
            memberChose: true,
          })
        : [],
    ),
  );
  return fits.flatMap((id) => id ?? []);
}

/** What review chose for the mail order whose evidence stands at `at`. */
export type ReviewedMailOrder = {
  mail: RetainedMail;
  vendorId: VendorId;
  extractionRevision: string;
  at: number;
  targetPurchaseId: PurchaseId | null;
  /** The booked charge this commit must fill, chosen without a question. */
  bookedChargeId: PurchaseId | null;
  distinctFrom: readonly string[];
};

/** By observation: the Purchases its order was named distinct from. */
export async function namedDistinct(
  tx: Database,
  orders: readonly ReviewedMailOrder[],
  observations: readonly Observation[],
): Promise<ReadonlyMap<string, readonly PurchaseId[]>> {
  const targets = await resolveShortcodes(
    tx,
    orders.flatMap(({ distinctFrom }) => distinctFrom),
  );
  return new Map(
    orders.map(({ at, distinctFrom }) => [
      observations[at]!.id,
      distinctFrom.flatMap((code) => {
        const target = targets.get(code);
        return target ? [parseEntityId("purchase", target.id)] : [];
      }),
    ]),
  );
}

/** A member who links a mail to a charge whose fill they took back, or marks it
 * distinct from that charge, answers the undo. Returns the evidence without the
 * hold that undo left on it. */
export async function releaseAnsweredUndo(
  tx: Database,
  actor: ActorContext,
  orders: readonly ReviewedMailOrder[],
  observations: readonly Observation[],
  distinctFrom: Awaited<ReturnType<typeof namedDistinct>>,
): Promise<Observation[]> {
  const answers = [...observations];
  for (const { at, mail, vendorId, bookedChargeId } of orders) {
    const { id, extraction } = observations[at]!;
    const linked = await memberChosenCharge(tx, mail);
    const filled = linked === bookedChargeId ? linked : null;
    const answered = [
      ...(distinctFrom.get(id) ?? []),
      ...(filled ? [filled] : []),
    ];
    if (!answered.length) continue;
    await releaseUndoneOrder(
      tx,
      actor,
      {
        vendorIds: [vendorId, ...(await loadSiblingVendorIds(tx, vendorId))],
        ledgerPartyId: mail.ledgerPartyId,
        candidate: extraction.candidate,
      },
      answered,
      // Only the charge they linked it to is the one to fill again.
      { totalMinor: null, date: null, linkedPurchaseId: filled },
    );
    const receipts = await Promise.all(
      answered.map((purchaseId) => readItemizations(tx, purchaseId)),
    );
    if ((await ownUndoneHolds(tx, receipts.flat())).includes(id))
      answers[at] = await releaseHold(tx, actor, observations[at]!);
  }
  return answers;
}

const isReversal = (order: Observation["extraction"]["candidate"]) =>
  order?.sourceEvent === "cancelled" || order?.sourceEvent === "refunded";

/** The order already holds a charge that joined it, and this mail prints another
 * total. It keeps its money, and the source review asks the member. */
const asksAboutJoinedCharge = async (
  tx: Database,
  { extraction }: Observation,
  { purchaseId }: { purchaseId?: string },
) =>
  purchaseId !== undefined &&
  extraction.candidate?.currency === "USD" &&
  (await joinedCharge(tx, parseEntityId("purchase", purchaseId))) !== null;

const asks = (message: string) =>
  createAppError(
    "ORDER_IDENTITY_CANDIDATE",
    `${message} Compare them, then prepare again with targetPurchaseId set to that Purchase if it is this order, or name it in distinctFromPurchases if it is another.`,
  );

/** Which of these are booked charges without an order number or an item. */
async function bareCharges(tx: Database, ids: readonly PurchaseId[]) {
  if (!ids.length) return new Set<PurchaseId>();
  const rows = await repositoryQueries(tx)
    .select({ id: purchase.id })
    .from(purchase)
    .innerJoin(
      expense,
      and(eq(expense.purchaseId, purchase.id), notDeleted(expense)),
    )
    .innerJoin(
      financialTransactionAllocation,
      and(
        eq(financialTransactionAllocation.purchaseId, purchase.id),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .where(
      and(
        inArray(purchase.id, [...ids]),
        isNull(purchase.orderId),
        notExists(
          repositoryQueries(tx)
            .select({ id: sql`1` })
            .from(acceptedOrdersBoundTo((id) => eq(id, purchase.id))),
        ),
      ),
    )
    .groupBy(purchase.id)
    .having(sql`bool_and(${expense.lineBasis} = ${"allocation"})`);
  return new Set(rows.map(({ id }) => id));
}

/** Whether settlement booked a cost above zero on any of these. */
async function booksCost(tx: Database, ids: readonly string[]) {
  const [cost] = await repositoryQueries(tx)
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        inArray(
          expense.id,
          ids.map((id) => parseEntityId("expense", id)),
        ),
        gt(expense.cost, 0n),
        notDeleted(expense),
      ),
    )
    .limit(1);
  return cost !== undefined;
}

/**
 * A mail order fills a booked charge only when review chose it. Read what the
 * chosen charges hold before settlement. The returned step proves each order
 * filled exactly its own, records the undo receipt, and refuses any other
 * booked charge settlement matched by itself. A proven set of charges, one for
 * each payment the order prints, is settlement's own and has its own undo.
 *
 * The Purchase that holds an order stays apart from the ones the order was named
 * distinct from, also for its next mail. A fill stores no such pair. The pair
 * names the holder, so it means nothing once that is deleted.
 */
export async function beginMailSettlement(
  tx: Database,
  orders: readonly ReviewedMailOrder[],
  observations: readonly Observation[],
  distinctFrom: Awaited<ReturnType<typeof namedDistinct>>,
  keepExistingChoices = true,
) {
  const fills: Awaited<ReturnType<typeof beginBookedFill>>[] = [];
  for (const { bookedChargeId, ...order } of orders)
    if (bookedChargeId)
      fills.push(
        await beginBookedFill(
          tx,
          order,
          bookedChargeId,
          observations,
          keepExistingChoices,
        ),
      );
  const bare = await bareCharges(
    tx,
    orders.flatMap(({ targetPurchaseId }) => targetPurchaseId ?? []),
  );
  const settleMailOrders = async (
    ...settled: Parameters<(typeof fills)[number]["record"]>
  ) => {
    const bookedFills = [];
    for (const { record } of fills) bookedFills.push(await record(...settled));
    for (const { at, targetPurchaseId, bookedChargeId } of orders) {
      const result = settled[2].find(
        (row) => row.observationId === observations[at]!.id,
      )?.result;
      if (
        (result?.kind === "enriched_bank_purchase" ||
          (result?.kind === "merged_duplicate" && !result.settlementFoldId) ||
          (result?.kind === "noop" &&
            result.reason === "incomplete_order_linked")) &&
        result.purchaseId !== (bookedChargeId ?? targetPurchaseId)
      )
        throw asks(
          `${result.purchaseShortcode} is a booked charge that may be this order, and nobody chose it.`,
        );
      // Accepting it would close the mail and book none of its items.
      if (
        (result?.kind === "conflict" &&
          result.gaps?.some(
            ({ cause }) =>
              cause === AGGREGATE_TRANSFER_CAUSE ||
              cause === UNPRICED_TOTAL_MISMATCH,
          ) &&
          !(await asksAboutJoinedCharge(tx, observations[at]!, result))) ||
        (targetPurchaseId &&
          bare.has(targetPurchaseId) &&
          !(result?.kind === "merged_duplicate" && result.settlementFoldId))
      )
        throw createAppError(
          "ORDER_IDENTITY_CANDIDATE",
          `The target is one booked charge, and this Email does not prove enough to fill it. Nothing was imported. Leave the Email unresolved and ask the member. Linking it would not book its items.`,
        );
      if (
        isReversal(observations[at]!.extraction.candidate) &&
        result &&
        "createdExpenseIds" in result &&
        (await booksCost(tx, result.createdExpenseIds))
      )
        throw createAppError(
          "ORDER_IDENTITY_CANDIDATE",
          "A cancellation or refund cannot book what the order bought. Nothing was imported. Link the Email to the order's Purchase, or leave it unresolved until Cubby has one.",
        );
      const named = distinctFrom.get(observations[at]!.id) ?? [];
      if (bookedChargeId || !named.length) continue;
      const [holder] = await repositoryQueries(tx)
        .select({ id: sourceOrderObservation.purchaseId })
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.id, observations[at]!.id));
      if (!holder?.id) continue;
      // Settlement asked whether they are one before it could read the choice.
      if (await keepApart(tx, settled[0], holder.id, named))
        await openGroupedDuplicateSettlementReview(tx, holder.id);
    }
    return bookedFills;
  };
  return { settleMailOrders, placeholderId: fills[0]?.placeholderId };
}

/** The items take the category and project a member chose for the line they
 * replace, as that member's choice. */
async function carryChoices(
  tx: Database,
  actor: ActorContext,
  choices: Awaited<ReturnType<typeof loadCarriedChoices>>,
  createdIds: readonly string[],
) {
  const items = await repositoryQueries(tx)
    .select({ shortcode: expense.shortcode })
    .from(expense)
    .where(
      and(
        inArray(
          expense.id,
          createdIds.map((id) => parseEntityId("expense", id)),
        ),
        eq(expense.lineKind, "principal"),
      ),
    );
  for (const { slot, actorId, shortcode } of choices) {
    const misfit = asks(
      "The category or project a member chose for this charge was deleted or does not fit its items.",
    );
    if (!shortcode || !items.length) throw misfit;
    const data = expenseUpdateData.parse({ [slot]: shortcode });
    await updateExpenses(
      tx,
      items.map((item) => ({
        id: parseShortcodeFor("expense", item.shortcode),
        data,
      })),
      { ...actor, userId: userId.parse(actorId), agentId: null, runId: null },
    ).catch((error: unknown) => {
      throw error instanceof AppError ? misfit : error;
    });
  }
}

async function beginBookedFill(
  tx: Database,
  fill: Omit<ReviewedMailOrder, "bookedChargeId">,
  purchaseId: PurchaseId,
  observations: readonly Observation[],
  keepExistingChoices: boolean,
) {
  const { mail } = fill;
  const observation = observations[fill.at]!;
  const event = orderEventKey(observation);
  const orderSubjects = [
    event,
    `purchaseEvent:${event}`,
    `purchase:${purchaseId}`,
  ];
  const read = async () => {
    const graph = await loadItemizationGraph(tx, purchaseId, orderSubjects);
    const products = await repositoryQueries(tx).$count(
      entityLink,
      and(
        eq(entityLink.fromEntityId, purchaseId),
        liveLinks("purchaseProduct"),
      ),
    );
    return { graph, kept: `${products}:${await splitShares(tx, graph)}` };
  };
  const before = await read();
  const placeholderId = before.graph.expenses[0]!.id;
  const choices = await loadCarriedChoices(tx, placeholderId);
  if (choices.length && !keepExistingChoices)
    throw asks(
      "The booked charge has existing choices. Ask its purchaser to repair it.",
    );
  const closedQuestions = await watchNeedsYouQuestions(tx, [
    purchaseId,
    ...[...before.graph.expenses, ...before.graph.transactions].map(
      ({ id }) => id,
    ),
  ]);
  const record = async (
    actor: ActorContext,
    run: { id: RunId; operationId: string },
    outcomes: readonly SettleOrderOutcome[],
  ) => {
    const result = outcomes.find(
      (row) => row.observationId === observation.id,
    )?.result;
    const createdExpenseIds =
      result?.kind === "enriched_bank_purchase"
        ? result.createdExpenseIds
        : result?.kind === "noop" && result.reason === "incomplete_order_linked"
          ? []
          : null;
    if (createdExpenseIds?.length)
      await carryChoices(tx, actor, choices, createdExpenseIds);
    const after = await read();
    const receipt =
      createdExpenseIds &&
      result &&
      "purchaseId" in result &&
      result.purchaseId === purchaseId &&
      before.kept === after.kept
        ? await recordItemization(tx, actor, {
            runId: run.id,
            requestKey: `${run.operationId}:${observation.id}`,
            requestDigest: digestValue(observation.extraction),
            pageRef: null,
            commandId: null,
            mail: {
              emailId: mail.emailId,
              checksum: mail.rawChecksum,
              imported: true,
            },
            closedQuestions: await closedQuestions(),
            claimModel: null,
            readerModel: fill.extractionRevision,
            readingDigest: digestValue(observation.extraction),
            includedDiscount: null,
            generation: run.operationId,
            observationId: observation.id,
            effectiveVendorId: fill.vendorId,
            createdExpenseIds: [...createdExpenseIds],
            closedReviews: [],
            joined: null,
            purchaseId,
            heldCopies: [],
            orderSubjects,
            before: before.graph,
            after: after.graph,
          })
        : null;
    if (!receipt)
      throw asks(
        "A booked charge fits this order, but Cubby could not fill it in a way it can undo.",
      );
    return {
      purchaseId,
      receiptRef: receipt.receiptRef,
      itemCount: receipt.createdExpenseIds.length,
    };
  };
  return { record, placeholderId };
}
