import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import type {
  ItemizePurchaseRequest,
  ItemizePurchaseResult,
} from "@cubby/schemas/purchase-itemization";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, sql } from "drizzle-orm";

import { soleCardAccess } from "~/domains/financial-account/server/policy/purchaser";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  matchUndoneOrder,
  releaseUndoneOrder,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  digestOtherPurchases,
  joinItemizationParts,
  loadItemizationGraph,
  lockPossibleParts,
  readItemizations,
  ownUndoneHolds,
  partyCents,
  recordItemization,
  releaseUndoneItemization,
  type ItemizationGraph,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { resolveAccountPurchaserId } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  settleOrderEvidence,
  type SettleOrderOutcome,
} from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { executeLeasedOperation } from "~/domains/run/server/repo/operation";
import { plainDateDaysBetween } from "~/lib/household-date";
import { BROWSER_ORDER_EXTRACTION_FEATURE } from "~/server/ai/policy/features";
import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
} from "~/server/ai/policy/prompts/browser-clip";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run as runTable,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";

import {
  autoSettleDecision,
  captureInputFromExtraction,
  claimAsExtraction,
  conservationRefusal,
  previewOnlyReasons,
  tenderClean,
  withWholePayment,
} from "../policy/ai-receipt-extraction";
import {
  checkReadingsAgree,
  checkStoredPage,
  ItemizationRefused,
  provenCard,
  readingsGiveCard,
  refuse,
} from "../policy/printed-order";
import { isUnattended, loginUnproven } from "../policy/unattended-repair";
import { lockCapture, orderAccountConflict, toBinding } from "../repo/grants";
import {
  findUnreleasedHolds,
  heldCopyDifferences,
  linkHeldCopies,
  memberReasons,
  releaseHold,
  settleHold,
} from "../repo/held-receipts";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { isOrderTakenBack } from "../repo/order-number-guard";
import { mayContinue } from "../repo/repair-admission";
import { readCapturedObservation } from "../repo/settle-receipt";
import { bundleOf, captureKeys, replayAliases } from "./clip-handler";
import {
  assertSameRequest,
  lockRepairTarget,
  purchaseStore,
  readRunPage,
  repairUnauthorized,
  type EnterRepair,
  type RepairDispatch,
} from "./repair-target";

const log = createLogger("itemize-purchase");
type OrderReading = { order: BrowserExtractedOrder; model: string };
/** Reads the order on a page. It is given the page and nothing of the claim. */
export type OrderReader = (
  page: BrowserClipBundle,
  owner: {
    db: Database;
    runId: RunId;
    includedOnly: boolean;
    /** Throws once the Run may send nothing more. Ask before every send. */
    beforeSend: () => Promise<void>;
  },
) => Promise<OrderReading>;

/**
 * The amounts Cubby already recorded for the Purchase. Each must equal the
 * printed total, so a page can only explain money, never change it.
 */
function checkRecordedMoney(graph: ItemizationGraph, totalMinor: bigint) {
  const minor = (value: unknown) =>
    typeof value === "number" ? BigInt(value) : null;
  const sum = (values: readonly unknown[]) =>
    values.reduce<bigint>((total, value) => total + (minor(value) ?? 0n), 0n);
  const recorded = [
    minor(graph.purchase.statedTotalMinor),
    graph.expenses.length
      ? sum(graph.expenses.map((line) => line.costMinor))
      : null,
    graph.allocations.length
      ? sum(graph.allocations.map((entry) => entry.amountMinor))
      : null,
  ].filter((value) => value !== null);
  if (recorded.some((value) => value !== totalMinor))
    refuse(
      "total_differs",
      "The printed total is not what Cubby recorded for this purchase.",
    );
  return recorded.length > 0;
}

/** An order's one tip and the rest of its total, or nothing. */
function tipAndRest({ charges, total }: ItemizePurchaseRequest["order"]) {
  const [tip, ...others] = charges.filter(({ kind }) => kind === "tip");
  if (!tip || others.length) return [];
  const tipMinor = moneyToMinor(tip.amount);
  const restMinor = moneyToMinor(total) - tipMinor;
  return tipMinor > 0n && restMinor > 0n ? [restMinor, tipMinor] : [];
}

/** The bank may record an order some days late, and never early. */
const PROOF_LAG_DAYS = 7;

/**
 * Every card the page or either reading gives must be one of the paying
 * account's. Without a recorded order number the card is part of the match,
 * so an account whose cards Cubby does not know cannot settle it.
 *
 * What the page leaves out, the recorded payment must supply on its own: the
 * whole total for a payment printed without its amount, and for a date
 * printed without its year also a day near it on that very card. Where the
 * page alone shows whose login it is, `proof` says if both readings give its
 * card, and the order must be from the week before the recorded date.
 *
 * Returns whether that card is the member's alone, as only then it shows whose
 * store account this is.
 */
async function checkRecordedPayment(
  tx: Database,
  target: typeof purchase.$inferSelect,
  {
    cardEndings,
    yearInferred,
    tenderInferred,
    proof,
  }: {
    cardEndings: string[];
    yearInferred: boolean;
    tenderInferred: boolean;
    proof: { cardAgreed: boolean; ledgerPartyId: LedgerPartyId } | null;
  },
  { orderedAt, totalMinor }: { orderedAt: string; totalMinor: bigint },
) {
  const payments = (
    await repositoryQueries(tx)
      .select({
        date: financialTransaction.transactionDate,
        postedDate: financialTransaction.postedDate,
        account: financialAccount,
        amountMinor: financialTransactionAllocation.amountMinor,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .innerJoin(
        financialAccount,
        eq(financialAccount.id, financialTransaction.accountId),
      )
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, target.id),
          notDeleted(financialTransactionAllocation),
        ),
      )
  ).map(({ account, date, postedDate, amountMinor }) => {
    const paidAt = date ?? postedDate;
    const known = cardLastFoursOn(account.cardNumbers, paidAt);
    return { account, paidAt, amountMinor, known };
  });
  const paidByCard = (known: readonly string[]) =>
    cardEndings.length > 0 &&
    cardEndings.every((lastFour) => known.includes(lastFour));
  if (
    cardEndings.length &&
    payments.some(({ known }) =>
      known.length ? !paidByCard(known) : target.orderId === null,
    )
  )
    refuse(
      "account_conflict",
      "A card printed on the page is not a known card of the account that paid.",
      "payments",
    );
  const paid = payments.reduce((sum, entry) => sum + entry.amountMinor, 0n);
  const near = (day: string | null) =>
    day !== null &&
    Math.abs(plainDateDaysBetween(day, orderedAt)) <=
      ORDER_BANK_MATCH_WINDOW_DAYS;
  const lag = target.date ? plainDateDaysBetween(orderedAt, target.date) : -1;
  if (
    proof &&
    !(
      proof.cardAgreed &&
      payments.length &&
      paid === totalMinor &&
      lag >= 0 &&
      lag <= PROOF_LAG_DAYS &&
      payments.every(({ paidAt, known }) => near(paidAt) && paidByCard(known))
    )
  )
    refuse(
      "needs_member",
      "Nothing but this page shows whose login the browser has, and its total, date and card do not all match the recorded payment.",
      "payments",
    );
  if (
    (yearInferred || tenderInferred) &&
    (!payments.length || paid !== totalMinor)
  )
    refuse(
      "needs_member",
      "The page leaves out the year or the paid amount, and no recorded payment of the whole total supports it.",
    );
  if (
    yearInferred &&
    !payments.every(({ paidAt, known }) => near(paidAt) && paidByCard(known))
  )
    refuse(
      "needs_member",
      "The page prints no year, and no recorded payment near that day on the printed card supports it.",
    );
  for (const { account, paidAt } of proof ? payments : [])
    if (
      !soleCardAccess(account.authorizedUsers, paidAt) ||
      (await resolveAccountPurchaserId(tx, account, paidAt)) !==
        proof?.ledgerPartyId
    )
      return false;
  return true;
}

/** File the order as this Run's evidence, and read back what was stored. */
async function recordCapture(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  binding: ReturnType<typeof toBinding>,
  order: ReturnType<typeof claimAsExtraction>,
  source: { externalKey: string; run: string; namesAccount: boolean },
) {
  const { items } = await ingestRetailerCapture(
    tx,
    actor,
    ledgerPartyId,
    {
      ...captureInputFromExtraction(order, {
        vendorShortcode: binding.vendorShortcode,
        vendorName: binding.vendorName,
        vendorAccountShortcode: source.namesAccount
          ? binding.vendorAccountShortcode
          : undefined,
        externalKey: source.externalKey,
      }),
      runId: parseShortcodeFor("run", source.run),
    },
    { parkNothing: true },
  );
  const [item] = items;
  return item
    ? readCapturedObservation(tx, {
        ledgerPartyId,
        vendorId: binding.vendorId,
        externalKey: item.externalKey,
        checksum: item.checksum,
        orderId: order.orderId!,
      })
    : null;
}

/** The kernel's own answer, accepted only when it itemized the target. */
function settledLines(
  outcome: SettleOrderOutcome | undefined,
  target: PurchaseId,
  wasEmpty: boolean,
): readonly string[] {
  const result = outcome?.result;
  if (!result) return refuse("needs_member", "The order could not be settled.");
  // The kernel booked a new Purchase because it would not use the target.
  if (result.kind === "created_from_order" && result.purchaseId !== target)
    return refuse(
      "needs_member",
      "Cubby could not match this order to the purchase by date, total and account, or a member edited its spending.",
    );
  if (
    "purchaseId" in result &&
    result.purchaseId &&
    result.purchaseId !== target
  )
    return refuse(
      "different_purchase",
      "Cubby matches this order to another purchase.",
    );
  switch (result.kind) {
    case "enriched_bank_purchase":
      return result.createdExpenseIds;
    case "created_from_order":
      return wasEmpty
        ? result.createdExpenseIds
        : refuse("needs_member", "The recorded items need a member's review.");
    case "ambiguous":
      return refuse(
        "several_matches",
        "Several purchases match this order, so a member must choose.",
      );
    case "conservation_mismatch":
      return refuse(
        "total_differs",
        "The order does not add up to what this purchase paid.",
      );
    default:
      return refuse(
        "needs_member",
        outcome.error ??
          "The recorded spending was edited or needs a member's review.",
      );
  }
}

/** The second reader: the order extraction every Chrome clip uses. */
const readClipOrder: OrderReader = async (
  page,
  { includedOnly, beforeSend, ...owner },
) => {
  let model: string = BROWSER_ORDER_EXTRACTION_FEATURE.model;
  const admit = (route: "paid" | "included_cover") => async () => {
    await assertCoordinatorSend(owner.db, owner.runId, route);
    await beforeSend();
  };
  const order = await runStructuredFeature(
    BROWSER_ORDER_EXTRACTION_FEATURE,
    BROWSER_ORDER_EXTRACTION_FEATURE.request(page),
    {
      ...owner,
      operation: "run.itemizePurchase.read",
      interactive: true,
      // `readPageOnce` owns the durable reading of this page.
      ownAsk: true,
      ...(includedOnly
        ? {
            funding: "included" as const,
            beforeIncludedRequest: admit("included_cover"),
          }
        : { beforePaidRequest: admit("paid") }),
      onAnswered: (answered) => {
        model = answered;
      },
    },
  );
  return { order, model };
};

/**
 * One reading per page per Run, however often the Run read that page. A
 * corrected claim is held to the reading already made, so nothing is gained
 * by asking again.
 */
async function readPageOnce(
  db: Database,
  { page, commandId, ...owner }: Extract<Plan, { page: unknown }>,
  read: OrderReader,
): Promise<OrderReading> {
  const { runId } = owner;
  try {
    return await executeLeasedOperation(
      db,
      {
        runId,
        operationId: `order-reading:${digestValue(page)}`,
        kind: "browser.order_reading",
        payload: { page: digestValue(page) },
      },
      () => read(page, { db, ...owner }),
    );
  } catch (error) {
    log.warn("second reading unavailable", { runId, commandId, error });
    return refuse(
      "reader_unavailable",
      "The page could not be read a second time, so nothing was booked. Try the same request again later.",
    );
  }
}

/**
 * Replace a Purchase's bank placeholder with the item lines printed on a page
 * this Run already read. The agent's reading is only a claim. A second reader
 * that never sees it must give the same order, the settlement kernel matches
 * that order, and the match must be the Run's target with every recorded cent
 * unchanged. Anything else rolls back, the order evidence included.
 *
 * The second reading runs outside every transaction and lock.
 */
export async function itemizePurchase(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: ItemizePurchaseRequest,
  deps: { read?: OrderReader; settle?: typeof settleOrderEvidence } = {},
): Promise<ItemizePurchaseResult> {
  try {
    const plan = await enter(db, async (tx, dispatch): Promise<Plan> => {
      const checked = await checkRequest(tx, actor, dispatch, request);
      if (checked.replay) return { replay: checked.replay };
      const { loaded, bundle, commandId } = checked;
      return {
        page: bundle,
        commandId,
        runId: dispatch.runId,
        includedOnly:
          "includedOnly" in loaded.input && loaded.input.includedOnly === true,
        beforeSend: async () => {
          if (!(await mayContinue(db, loaded)))
            throw repairUnauthorized("This repair Run may not continue.");
        },
      };
    });
    if ("replay" in plan) return plan.replay;
    const reading = await readPageOnce(db, plan, deps.read ?? readClipOrder);
    return await withMoneyLock(
      db,
      (locked) =>
        enter(locked, (tx, dispatch) =>
          writeItemization(tx, actor, dispatch, request, {
            reading: { ...reading, pageDigest: digestValue(plan.page) },
            settle: deps.settle ?? settleOrderEvidence,
          }),
        ),
      { limits: "queued" },
    );
  } catch (error) {
    if (!(error instanceof ItemizationRefused)) throw error;
    const { reason, detail, field } = error;
    return { status: "refused", reason, detail, ...(field ? { field } : {}) };
  }
}
type Plan =
  | { replay: ItemizePurchaseResult }
  | {
      page: BrowserClipBundle;
      commandId: string;
      runId: RunId;
      includedOnly: boolean;
      beforeSend: () => Promise<void>;
    };

const TAKEN_BACK =
  "A member undid saving this order's page, or said it is not this purchase. Only the member can bring it back, by setting the order number again.";

/** Everything that can be settled without the second reading. */
async function checkRequest(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  /** Only a write, under the money lock, may lock more than its target. */
  writing = false,
) {
  const scope = await lockRepairTarget(
    tx,
    actor,
    dispatch,
    request.purchaseShortcode,
    { capability: "itemize_purchase", verb: "itemized" },
  );
  const { target } = scope;
  if (writing)
    await lockPossibleParts(tx, target.vendorId, tipAndRest(request.order));
  const requestDigest = digestValue({
    pageRef: request.pageRef,
    order: request.order,
  });
  const receipts = await readItemizations(tx, target.id);
  const prior = receipts.find(
    ({ receipt }) =>
      receipt.runId === dispatch.runId &&
      receipt.requestKey === request.requestKey,
  );
  if (prior) {
    assertSameRequest(prior, requestDigest);
    return {
      replay: applied(target.shortcode, prior.receipt, true, prior.undone),
    };
  }
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped itemizing purchases from pages.");

  const { page, pages, grantId, commandId } = await readRunPage(
    tx,
    scope,
    request.pageRef,
  );
  const facts = checkStoredPage(page, request.order);
  if (
    target.orderId &&
    normalizeOrderKey(target.orderId) !==
      normalizeOrderKey(request.order.orderId)
  )
    refuse("different_purchase", "This purchase has another order number.");
  if (
    !target.orderId &&
    (await isOrderTakenBack(tx, target, request.order.orderId))
  )
    refuse("needs_member", TAKEN_BACK);
  if (target.sourceCurrency)
    refuse("order_unclear", "This purchase was paid in a foreign currency.");

  const { account, vendor } = await purchaseStore(
    tx,
    scope,
    page.finalUrl,
    refuse,
  );
  const card = loginUnproven(scope.loaded)
    ? (provenCard(pages, moneyToMinor(request.order.total)) ??
      refuse(
        "needs_member",
        "Nothing but this page shows whose login the browser has, and not every read of it clearly prints this total and the one card that paid it.",
        "payments",
      ))
    : null;
  return {
    ...scope,
    card,
    requestDigest,
    receipts,
    page,
    bundle: {
      ...bundleOf({
        pageUrl: page.finalUrl,
        title: page.title,
        compactText: page.text,
        tables: page.tables,
      }),
      readOn: page.observedAt.slice(0, 10),
    },
    grantId,
    commandId,
    facts,
    account,
    vendor,
  };
}

async function writeItemization(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  {
    reading,
    settle,
  }: {
    reading: OrderReading & { pageDigest: string };
    settle: typeof settleOrderEvidence;
  },
): Promise<ItemizePurchaseResult> {
  const checked = await checkRequest(tx, actor, dispatch, request, true);
  if (checked.replay) return checked.replay;
  const {
    loaded,
    target,
    receipts,
    requestDigest,
    page,
    card,
    grantId,
    commandId,
    facts,
    account,
    vendor,
  } = checked;
  const { member } = loaded;
  if (digestValue(checked.bundle) !== reading.pageDigest)
    refuse("page_unusable", "The stored page changed while it was read.");
  const order = claimAsExtraction(request.order);
  const read = withWholePayment(reading.order);
  const cardEndings = checkReadingsAgree(order, read, facts);

  const orderSubjects = [
    ...new Set([...vendor.vendorIds, target.vendorId]),
  ].flatMap((vendorId) => {
    const key = orderKeyAt(vendorId, member.ledgerPartyId, order.orderId!);
    return [key, `purchaseEvent:${key}`];
  });
  const before = await loadItemizationGraph(tx, target.id, orderSubjects);
  if (before.expenses.some((line) => line.lineBasis === "item_line"))
    refuse("already_itemized", "This purchase already has its items.");
  const totalMinor = moneyToMinor(request.order.total);
  const cards = [...new Set([...facts.cardEndings, ...cardEndings])];
  let namesAccount = true;
  const checkMoney = async (graph: ItemizationGraph) => {
    const recorded = checkRecordedMoney(graph, totalMinor);
    namesAccount = await checkRecordedPayment(
      tx,
      target,
      {
        cardEndings: cards,
        yearInferred: facts.yearInferred,
        tenderInferred: [request.order, reading.order].some(({ payments }) =>
          payments.some((payment) => payment.amount === null),
        ),
        proof: card
          ? {
              cardAgreed: readingsGiveCard(card, [order, read]),
              ledgerPartyId: member.ledgerPartyId,
            }
          : null,
      },
      { orderedAt: request.order.orderedAt, totalMinor },
    );
    return recorded || target.orderId !== null;
  };
  // Both readings agree on the tip by now. A Purchase that recorded only it, or
  // only the rest, has its money checked once the other part has joined it.
  const [line, ...more] = before.expenses.map((e) => String(e.costMinor));
  const split = tipAndRest(request.order);
  const isPart = !more.length && split.some((part) => String(part) === line);
  if (isPart && isUnattended(loaded.run))
    refuse(
      "needs_member",
      "The store charged this order's tip apart, and Cubby started this Run by itself, so a member must ask for it.",
      "payments",
    );
  const amounts = isPart ? split : null;
  const corroborated = amounts !== null || (await checkMoney(before));
  // Both readings must be fit to book, though only the claim is booked.
  const gates = [order, read].flatMap((candidate) => [
    ...previewOnlyReasons(candidate),
    ...autoSettleDecision({
      autoSettleEnabled: true,
      conservation: conservationRefusal(candidate),
      vendor: "resolved",
      tenderClean: tenderClean(candidate),
      corroboratedByLedger: corroborated,
      confidence: candidate.confidence,
      warnings: candidate.warnings,
      refundPresent: candidate.refunds.length > 0,
    }).reasons,
  ]);
  if (gates.length)
    refuse(
      "order_unclear",
      `The order cannot be booked from this page: ${[...new Set(gates)].join(", ")}.`,
    );

  // The same locks and conflict checks as a Chrome clip of this order.
  const binding = toBinding(member, account);
  const host = normalizeBrowserDomain(page.finalUrl);
  if (!host) return refuse("wrong_store", "The page has no store address.");
  const { externalKey, alternateExternalKeys } = await captureKeys(
    { pageUrl: page.finalUrl },
    host,
    binding.vendorId,
    order.orderId,
  );
  const key = sourceOrderKey({
    vendorId: binding.vendorId,
    orderId: order.orderId,
  });
  if (
    await lockCapture(
      tx,
      binding,
      [
        ...vendor.vendorIds.map((vendorId) =>
          sourceOrderKey({ vendorId, orderId: order.orderId }),
        ),
        externalKey,
        ...alternateExternalKeys,
      ].toSorted(),
      grantId,
    )
  )
    throw repairUnauthorized(
      "The browser or its store account is no longer linked.",
    );
  if (await orderAccountConflict(tx, binding, key, order.orderId!, externalKey))
    refuse(
      "account_conflict",
      "This order belongs to another member or merchant.",
    );
  const undone = receipts.find((entry) => entry.undone);
  const ownHolds = await ownUndoneHolds(tx, receipts);
  const holds = await findUnreleasedHolds(tx, member, {
    vendorIds: vendor.vendorIds,
    externalKey,
    alternateExternalKeys,
    orderId: order.orderId,
    aliases: await replayAliases([page.url, page.finalUrl], [order.orderId]),
    exceptIds: ownHolds,
  });
  const undoneScope = {
    vendorIds: [...vendor.vendorIds, target.vendorId],
    ledgerPartyId: member.ledgerPartyId,
    candidate: { orderId: order.orderId },
  };
  // A member may ask again for what they took back. Cubby alone never does.
  if (
    (holds.length || isUnattended(loaded.run)) &&
    (await matchUndoneOrder(tx, {
      ...undoneScope,
      booking: { totalMinor, date: order.orderedAt },
      hasMemberTarget: false,
      linkedPurchaseId: null,
    }))
  )
    refuse(
      "held",
      "This is an order whose items a member took back. Only the member can settle it.",
    );
  const heldCopies = await agreeingCopies(tx, holds, order);

  // This explicit request answers the member's earlier undo of this order.
  if (undone) await releaseUndoneItemization(tx, actor, undone.receipt);
  await releaseUndoneOrder(tx, actor, undoneScope);

  let [others, parties] = await Promise.all([
    digestOtherPurchases(tx, target.id),
    partyCents(tx, before),
  ]);
  const capture = () =>
    recordCapture(tx, actor, member.ledgerPartyId, binding, order, {
      externalKey,
      run: loaded.run.shortcode,
      namesAccount,
    });
  let observation = await capture();
  // The very page an undo or a member's review held: this request releases
  // that hold, and the evidence is then filed under the order as any other.
  // It replaces an older read of the same page, which books nothing.
  const heldPage = heldCopies.filter(
    (copy) =>
      copy.sourceExternalKey === observation?.sourceExternalKey &&
      copy.createdAt <= observation.createdAt,
  );
  if (observation && ownHolds.includes(observation.id))
    await releaseHold(tx, actor, observation);
  const settled = await Promise.all(
    heldPage.map(async (copy) => (await settleHold(tx, copy)).settled),
  );
  if (observation && isBrowserReviewHeld(observation.extraction))
    observation = await capture();
  if (!observation || isBrowserReviewHeld(observation.extraction))
    return refuse("needs_member", "The order needs a member's review.");

  const parts =
    amounts &&
    (await joinItemizationParts(tx, actor, observation, {
      target,
      before,
      orderSubjects,
      amounts,
      cardLastFour: cards.length === 1 ? cards[0]! : "",
    }));
  if (parts && "refused" in parts) return refuse(parts.refused, parts.detail);
  if (parts) {
    ({ others, parties } = parts);
    await checkMoney(await loadItemizationGraph(tx, target.id, orderSubjects));
  }
  const partIds = parts?.purchaseIds ?? [];
  for (const id of partIds)
    if (await isOrderTakenBack(tx, { id, orderId: null }, order.orderId))
      refuse("needs_member", TAKEN_BACK);

  const [outcome] = await settle(tx, [observation], { actor });
  const createdExpenseIds = settledLines(
    outcome,
    target.id,
    before.expenses.length === 0,
  );
  const linked = await linkHeldCopies(
    tx,
    actor,
    heldCopies.filter((copy) => !heldPage.includes(copy)),
    target.id,
  );
  const after = await loadItemizationGraph(
    tx,
    target.id,
    orderSubjects,
    partIds,
  );
  checkRecordedMoney(after, totalMinor);
  if (others !== (await digestOtherPurchases(tx, target.id, ...partIds)))
    refuse("different_purchase", "Booking this would change another purchase.");
  if (before.expenses.length && parties !== (await partyCents(tx, after)))
    refuse(
      "needs_member",
      "Booking this would change how the purchase is shared between people.",
    );
  const receipt = await recordItemization(tx, actor, {
    runId: dispatch.runId,
    requestKey: request.requestKey,
    requestDigest,
    pageRef: request.pageRef,
    commandId,
    claimModel: loaded.run.coordinatorModel,
    readerModel: reading.model,
    readingDigest: digestValue(reading.order),
    generation: checked.generation,
    observationId: observation.id,
    effectiveVendorId: target.vendorId,
    createdExpenseIds: [...createdExpenseIds],
    purchaseId: target.id,
    heldCopies: [...settled, ...linked],
    orderSubjects,
    before: parts?.before ?? before,
    after,
    joined: parts?.joined ?? null,
  });
  if (!receipt)
    return refuse(
      "needs_member",
      "Booking this would change more than the placeholder and could not be undone.",
    );
  await repositoryQueries(tx)
    .update(runTable)
    .set({ updated: sql`${runTable.updated} + 1` })
    .where(eq(runTable.id, dispatch.runId));
  return applied(target.shortcode, receipt, false, false);
}

/** The held copies of this order that its proven page settles. Refuses, naming
 * the receipt and why, when one disagrees or is held for its member. */
async function agreeingCopies(
  tx: Database,
  ids: readonly string[],
  order: ReturnType<typeof claimAsExtraction>,
) {
  if (!ids.length) return [];
  const copies = await repositoryQueries(tx)
    .select()
    .from(sourceOrderObservation)
    .where(
      sql`${sourceOrderObservation.id}::text = ANY(${textArrayParam(ids)})`,
    )
    .orderBy(sourceOrderObservation.id)
    .for("update");
  const candidate = {
    ...order,
    printedGrandTotal: order.total,
    payments: order.payments.flatMap(({ amount, cardLastFour }) =>
      amount === null
        ? []
        : { amount, cardLastFour: cardLastFour ?? undefined },
    ),
  };
  for (const copy of copies) {
    const differing = heldCopyDifferences(copy, candidate).join(", ");
    const kept = memberReasons(copy).join(", ");
    if (differing || kept)
      refuse(
        "held",
        `The receipt held for a member's review since ${copy.createdAt.toISOString().slice(0, 10)} ${differing ? `differs from this page in: ${differing}` : `is held for: ${kept}`}.`,
      );
  }
  return copies;
}

const orderKeyAt = (
  vendorId: PurchaseVendorId,
  ledgerPartyId: LedgerPartyId,
  orderId: string,
) =>
  orderEventKey({
    vendorId,
    ledgerPartyId,
    orderKey: sourceOrderKey({ vendorId, orderId }),
    sourceKind: "vendor_export",
    sourceExternalKey: "",
    sourceClaimId: null,
    extraction: { candidate: { orderId } },
  });
type PurchaseVendorId = (typeof purchase.$inferSelect)["vendorId"];

const applied = (
  purchaseShortcode: string,
  receipt: { receiptRef: string; expenseShortcodes: readonly string[] },
  replayed: boolean,
  undone: boolean,
): ItemizePurchaseResult => ({
  status: "applied",
  receiptRef: receipt.receiptRef,
  purchaseShortcode: parseShortcodeFor("purchase", purchaseShortcode),
  expenseShortcodes: receipt.expenseShortcodes.map((code) =>
    parseShortcodeFor("expense", code),
  ),
  replayed,
  undone,
});
