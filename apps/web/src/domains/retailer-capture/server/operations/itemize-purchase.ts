import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import { browserPageReference } from "@cubby/schemas/browser-repair";
import type { ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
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

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { loadExpenseAllocations } from "~/domains/household-contribution/server/repo/allocation";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { releaseUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  digestOtherPurchases,
  loadItemizationGraph,
  readItemizations,
  ownUndoneHolds,
  recordItemization,
  releaseUndoneItemization,
  type ItemizationGraph,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  settleOrderEvidence,
  type SettleOrderOutcome,
} from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { executeLeasedOperation } from "~/domains/run/server/repo/operation";
import { assertRunCapability } from "~/domains/run/server/repo/purpose-policy-rules";
import { plainDateDaysBetween } from "~/lib/household-date";
import { BROWSER_ORDER_EXTRACTION_FEATURE } from "~/server/ai/policy/features";
import type {
  BrowserClipBundle,
  BrowserExtractedOrder,
} from "~/server/ai/policy/prompts/browser-clip";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  run as runTable,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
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
  refuse,
} from "../policy/printed-order";
import { lockCapture, orderAccountConflict, toBinding } from "../repo/grants";
import { findUnreleasedHold, releaseHold } from "../repo/held-receipts";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { memberOwnsPurchase } from "../repo/purchase-scope";
import { completedRunPages } from "../repo/repair-receipt";
import { readCapturedObservation } from "../repo/settle-receipt";
import { resolveStoreVendor } from "../repo/store-resolver";
import {
  deliverableObservation,
  loadActivePurchaseRepairRun,
} from "./browser-command-lifecycle";
import { bundleOf, captureKeys, replayAliases } from "./clip-handler";

const log = createLogger("itemize-purchase");
const unauthorized = (message: string) =>
  createAppError("RUN_CONTROL_REFUSED", message);

type RepairDispatch = { runId: RunId; generation: string | null };
/**
 * Authorize the caller's private repair in a transaction and work inside it.
 * It runs once before the second reading and again, under the money lock, for
 * the write: whatever changed while the reader ran is checked anew.
 */
export type EnterRepair = <T>(
  db: Database,
  work: (tx: Database, dispatch: RepairDispatch) => Promise<T>,
) => Promise<T>;

type OrderReading = { order: BrowserExtractedOrder; model: string };
/** Reads the order on a page. It is given the page and nothing of the claim. */
export type OrderReader = (
  page: BrowserClipBundle,
  owner: { db: Database; runId: RunId; includedOnly: boolean },
) => Promise<OrderReading>;

/** The live repair Run, its member and its one target Purchase, under lock. */
async function lockRepairTarget(
  tx: Database,
  actor: ActorContext,
  { runId, generation }: RepairDispatch,
  purchaseShortcode: string,
) {
  const q = repositoryQueries(tx);
  await q
    .select({ id: runTable.id })
    .from(runTable)
    .where(eq(runTable.id, runId))
    .for("no key update");
  const loaded = await loadActivePurchaseRepairRun(tx, runId);
  if (
    !loaded ||
    loaded.run.status !== "running" ||
    !generation ||
    loaded.run.dispatchEventId !== generation ||
    loaded.member.userId !== actor.userId
  )
    throw unauthorized("This private repair Run is no longer active.");
  assertRunCapability(loaded.run.purpose, "itemize_purchase");
  if (loaded.input.mode !== "repair")
    throw unauthorized(
      "This Run may only investigate. It cannot change a purchase.",
    );
  const { input } = loaded;
  if (
    input.targetKind === "vendor_account" ||
    input.targetKind === "product" ||
    input.purchaseShortcode !== purchaseShortcode
  )
    throw unauthorized("Only this Run's own target purchase can be itemized.");
  const [target] = await q
    .select()
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", input.purchaseId)),
        notDeleted(purchase),
        memberOwnsPurchase(loaded.member),
      ),
    )
    .for("no key update");
  if (!target)
    throw unauthorized("The purchase is no longer available to this member.");
  return { loaded, generation, target };
}

/** The one completed page of this dispatch the reference names. */
async function readRunPage(
  tx: Database,
  { loaded, generation }: Awaited<ReturnType<typeof lockRepairTarget>>,
  pageRef: string,
) {
  for (const row of await completedRunPages(tx, loaded.run.id, generation)) {
    if ((await browserPageReference(row.id)) !== pageRef) continue;
    const page = await deliverableObservation(tx, row, loaded);
    const grantId = loaded.input.targetGrantId ?? row.targetGrantId;
    if (page && grantId) return { page, grantId, commandId: row.id };
  }
  throw unauthorized("This Run has no completed page with that reference.");
}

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

/**
 * Every card the page or either reading gives must be one of the paying
 * account's. Without a recorded order number the card is part of the match,
 * so an account whose cards Cubby does not know cannot settle it.
 *
 * What the page leaves out, the recorded payment must supply on its own: the
 * whole total for a payment printed without its amount, and for a date
 * printed without its year also a day near it on that very card.
 */
async function checkRecordedPayment(
  tx: Database,
  target: typeof purchase.$inferSelect,
  {
    cardEndings,
    yearInferred,
    tenderInferred,
  }: { cardEndings: string[]; yearInferred: boolean; tenderInferred: boolean },
  { orderedAt, totalMinor }: { orderedAt: string; totalMinor: bigint },
) {
  const payments = (
    await repositoryQueries(tx)
      .select({
        date: financialTransaction.transactionDate,
        postedDate: financialTransaction.postedDate,
        cards: financialAccount.cardNumbers,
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
  ).map(({ cards, date, postedDate, amountMinor }) => {
    const paidAt = date ?? postedDate;
    return { paidAt, amountMinor, known: cardLastFoursOn(cards, paidAt) };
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
  if (!yearInferred && !tenderInferred) return;
  const paid = payments.reduce((sum, entry) => sum + entry.amountMinor, 0n);
  if (!payments.length || paid !== totalMinor)
    refuse(
      "needs_member",
      "The page leaves out the year or the paid amount, and no recorded payment of the whole total supports it.",
    );
  const near = (day: string | null) =>
    day !== null &&
    Math.abs(plainDateDaysBetween(day, orderedAt)) <=
      ORDER_BANK_MATCH_WINDOW_DAYS;
  if (
    yearInferred &&
    !payments.every(({ paidAt, known }) => near(paidAt) && paidByCard(known))
  )
    refuse(
      "needs_member",
      "The page prints no year, and no recorded payment near that day on the printed card supports it.",
    );
}

/** Per-party cents by role, whatever lines carry them. */
async function partyCents(
  tx: Database,
  graph: ItemizationGraph,
): Promise<string> {
  const rows = await loadExpenseAllocations(tx, {
    expenseIds: graph.expenses.map((line) => parseEntityId("expense", line.id)),
    includeFuture: true,
  });
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    const key = `${row.role}:${row.ledgerPartyId ?? ""}`;
    totals.set(key, (totals.get(key) ?? 0n) + row.cents);
  }
  return digestValue(
    [...totals]
      .filter(([, cents]) => cents !== 0n)
      .map(([key, cents]) => `${key}=${cents}`)
      .toSorted(),
  );
}

/** File the order as this Run's evidence, and read back what was stored. */
async function recordCapture(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  binding: ReturnType<typeof toBinding>,
  order: ReturnType<typeof claimAsExtraction>,
  source: { externalKey: string; run: string },
) {
  const { items } = await ingestRetailerCapture(tx, actor, ledgerPartyId, {
    ...captureInputFromExtraction(order, {
      vendorShortcode: binding.vendorShortcode,
      vendorName: binding.vendorName,
      vendorAccountShortcode: binding.vendorAccountShortcode,
      externalKey: source.externalKey,
    }),
    runId: parseShortcodeFor("run", source.run),
  });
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
const readClipOrder: OrderReader = async (page, { includedOnly, ...owner }) => {
  let model: string = BROWSER_ORDER_EXTRACTION_FEATURE.model;
  const admit = (route: "paid" | "included_cover") => () =>
    assertCoordinatorSend(owner.db, owner.runId, route);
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
  { page, commandId, runId, includedOnly }: Extract<Plan, { page: unknown }>,
  read: OrderReader,
): Promise<OrderReading> {
  try {
    return await executeLeasedOperation(
      db,
      {
        runId,
        operationId: `order-reading:${digestValue(page)}`,
        kind: "browser.order_reading",
        payload: { page: digestValue(page) },
      },
      () => read(page, { db, runId, includedOnly }),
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
    };

/** Everything that can be settled without the second reading. */
async function checkRequest(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
) {
  const scope = await lockRepairTarget(
    tx,
    actor,
    dispatch,
    request.purchaseShortcode,
  );
  const { loaded, target } = scope;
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
    if (prior.receipt.requestDigest !== requestDigest)
      throw createAppError(
        "RUN_OPERATION_REPLAY_CONFLICT",
        "This request key was already used for a different order. Choose a new key.",
      );
    return {
      replay: applied(target.shortcode, prior.receipt, true, prior.undone),
    };
  }
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped itemizing purchases from pages.");

  const { page, grantId, commandId } = await readRunPage(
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
  if (target.sourceCurrency)
    refuse("order_unclear", "This purchase was paid in a foreign currency.");

  const store = await resolveStoreVendor(tx, loaded.member, page.finalUrl);
  if (
    store.kind !== "resolved" ||
    !store.vendor.vendorIds.includes(target.vendorId)
  )
    return refuse("wrong_store", "The page is not on this purchase's store.");
  const { account, vendor } = store;
  if (
    !account ||
    (loaded.run.vendorAccountId &&
      loaded.run.vendorAccountId !== account.vendorAccountId) ||
    (target.vendorAccountId &&
      target.vendorId === vendor.vendorId &&
      target.vendorAccountId !== account.vendorAccountId)
  )
    return refuse(
      "account_conflict",
      "The purchase is not on the member's one account at this store.",
    );
  return {
    ...scope,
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
  const checked = await checkRequest(tx, actor, dispatch, request);
  if (checked.replay) return checked.replay;
  const {
    loaded,
    target,
    receipts,
    requestDigest,
    page,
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
  const corroborated =
    checkRecordedMoney(before, moneyToMinor(request.order.total)) ||
    target.orderId !== null;
  await checkRecordedPayment(
    tx,
    target,
    {
      cardEndings: [...new Set([...facts.cardEndings, ...cardEndings])],
      yearInferred: facts.yearInferred,
      tenderInferred: [request.order, reading.order].some(({ payments }) =>
        payments.some((payment) => payment.amount === null),
      ),
    },
    {
      orderedAt: request.order.orderedAt,
      totalMinor: moneyToMinor(request.order.total),
    },
  );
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
    throw unauthorized("The browser or its store account is no longer linked.");
  if (await orderAccountConflict(tx, binding, key, order.orderId!, externalKey))
    refuse(
      "account_conflict",
      "This order belongs to another member or merchant.",
    );
  const undone = receipts.find((entry) => entry.undone);
  const ownHolds = await ownUndoneHolds(tx, receipts);
  if (
    await findUnreleasedHold(tx, member, {
      vendorIds: vendor.vendorIds,
      externalKey,
      alternateExternalKeys,
      orderId: order.orderId,
      aliases: await replayAliases([page.url, page.finalUrl], [order.orderId]),
      exceptIds: ownHolds,
    })
  )
    refuse("held", "This order is already held for a member's review.");

  // This explicit request answers the member's earlier undo of this order.
  if (undone) await releaseUndoneItemization(tx, actor, undone.receipt);
  await releaseUndoneOrder(tx, actor, {
    vendorIds: [...vendor.vendorIds, target.vendorId],
    ledgerPartyId: member.ledgerPartyId,
    candidate: { orderId: order.orderId },
  });

  const [others, parties] = await Promise.all([
    digestOtherPurchases(tx, target.id),
    partyCents(tx, before),
  ]);
  const capture = () =>
    recordCapture(tx, actor, member.ledgerPartyId, binding, order, {
      externalKey,
      run: loaded.run.shortcode,
    });
  let observation = await capture();
  // The very page an undo held: this request releases that hold, and the
  // evidence is then filed under the order as any other.
  if (observation && ownHolds.includes(observation.id)) {
    await releaseHold(tx, actor, observation);
    observation = await capture();
  }
  if (!observation || isBrowserReviewHeld(observation.extraction))
    return refuse("needs_member", "The order needs a member's review.");

  const [outcome] = await settle(tx, [observation], { actor });
  const createdExpenseIds = settledLines(
    outcome,
    target.id,
    before.expenses.length === 0,
  );
  const after = await loadItemizationGraph(tx, target.id, orderSubjects);
  checkRecordedMoney(after, moneyToMinor(request.order.total));
  if (others !== (await digestOtherPurchases(tx, target.id)))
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
    orderSubjects,
    before,
    after,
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
