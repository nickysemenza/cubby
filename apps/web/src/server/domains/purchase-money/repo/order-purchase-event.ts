import { parseEntityId } from "@cubby/schemas/identifiers";
import { sourceActor, type KernelGapAction } from "@cubby/schemas/kernel/stage";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { minorToMoney } from "@cubby/shared";

import { allocationSetViolation } from "~/server/domains/financial-transaction/policy/allocation-set";
import {
  purchaseRecords,
  restorePurchaseValues,
  expenseRecords,
  allocationRecords,
  attributionRecords,
  bookingVendors,
} from "~/server/domains/financial-transaction/repo/purchase-event-records";
import { pricedOrderLinesWait } from "~/server/domains/financial-transaction/repo/work-facts";
import {
  planLineMatch,
  restatesRecordedLines,
} from "~/server/domains/purchase-money/policy/accepted-source";
import { heldLineRecord } from "~/server/domains/purchase-money/policy/held-line-record";
import { sameLineTitle } from "~/server/domains/purchase-money/policy/import-lines";
import { restatesOrderCapture } from "~/server/domains/purchase-money/policy/order-cancellation";
import {
  canonicalOrderId,
  checkPurchaseMergeSet,
  normalizeOrderKey,
  resolvePurchaseOwner,
} from "~/server/domains/purchase-money/policy/order-identity";
import {
  memberCorrectsRecordedSpending,
  refundLegElsewhere,
  unexplainedSettlements,
} from "~/server/domains/purchase-money/policy/order-settlement-evidence";
import {
  canRefineOrderPrincipals,
  orderAuthorityRank,
} from "~/server/domains/purchase-money/policy/order-source-descriptors";
import {
  orderEventKey,
  orderPurchaseNaturalKey,
  paymentBankEventKey,
  createOrderPaymentMatcher,
} from "~/server/domains/purchase-money/policy/payment-keys";
import { corroboratesRecordedInvoiceBreakdown } from "~/server/domains/purchase-money/policy/recorded-invoice-breakdown";
import {
  replacementAttributions,
  reviewedAttributionPrefix,
} from "~/server/domains/purchase-money/policy/replacement-attributions";
import { replacementLineFields } from "~/server/domains/purchase-money/policy/replacement-lines";
import {
  orderBindingScope,
  resolveOrderOccurrence,
} from "~/server/domains/purchase-money/repo/order-identity";
import { acceptedOrderHeads } from "~/server/domains/purchase-money/repo/payment-match";
import type { Input } from "~/server/domains/purchase-money/repo/purchase-event-input";
import {
  purchaseEventTargets,
  recordPurchaseValue,
  rejectedRecord,
  retainPurchaseValue,
} from "~/server/domains/purchase-money/repo/purchase-record";
import { lineIdentifiers } from "~/server/domains/purchase-money/repo/writer-decisions";
import {
  type ColumnRef,
  type Pure,
  recordSubject,
  effectiveBindings,
} from "~/server/kernel/declare";
import { canonicalJson } from "~/server/kernel/keys";

const keep = (c: Pure) => {
  for (const target of purchaseEventTargets)
    for (const key of c.existing(target)) retainPurchaseValue(c, target, key);
  return c.done();
};
const ownKeyFor = (c: Pure, target: ColumnRef, id: string) =>
  c.existing(target).find((key) => c.recordId(target, key) === id);

const captureSubject = (order: OrderHead) =>
  `orderObservation:${order.observation.id}`;

type OrderSeed = {
  target: ColumnRef;
  naturalKey: string;
  values: Parameters<Pure["record"]>[2];
  fact?: string;
  decision?: string;
  baseline?: boolean;
};

// Retain exact manual bindings for the accepted graph that still exists.
function keepAcceptedManualBindings(
  input: Input,
  c: Pure,
  manualSeeds: readonly OrderSeed[],
) {
  const purchases = new Set<string>();
  for (const key of c.existing(purchaseRecords)) {
    const id = c.recordId(purchaseRecords, key);
    const stored = c.stored(purchaseRecords, key);
    if (id && stored && !stored.deletedAt && c.reference("purchase", id) === id)
      purchases.add(id);
  }
  const expenses = new Set<string>(
    input.expenses
      .filter(
        (row) =>
          !row.deletedAt && row.purchaseId && purchases.has(row.purchaseId),
      )
      .map((row) => row.id),
  );
  for (const { target, naturalKey, fact } of manualSeeds) {
    if (!fact || !c.existing(target).includes(naturalKey)) continue;
    const eventKey = c.recordId(target, naturalKey);
    const stored = c.stored(target, naturalKey);
    if (!eventKey || !stored || stored.deletedAt) continue;

    const belongs =
      (target === purchaseRecords && purchases.has(eventKey)) ||
      (target === expenseRecords && expenses.has(eventKey)) ||
      (target === attributionRecords &&
        typeof stored.expenseId === "string" &&
        expenses.has(stored.expenseId)) ||
      (target === allocationRecords &&
        typeof stored.purchaseId === "string" &&
        purchases.has(stored.purchaseId) &&
        input.transactions.some(
          (transaction) =>
            transaction.id === stored.transactionId &&
            !transaction.deletedAt &&
            transaction.status !== "void",
        ));
    if (!belongs) continue;

    const snapshot = { kind: "manualEntry", id: fact };
    c.keepBaselineBinding(snapshot, eventKey);
    if (
      input.bindings.some(
        (binding) =>
          binding.basis === "proven" &&
          binding.fact.kind === snapshot.kind &&
          binding.fact.id === fact &&
          binding.eventKey === eventKey,
      )
    )
      c.bind(snapshot, eventKey);
  }
}

function keepAcceptedManualGraph(
  input: Input,
  c: Pure,
  manualSeeds: readonly OrderSeed[],
) {
  keepAcceptedManualBindings(input, c, manualSeeds);
  return keep(c);
}

/**
 * Keep the recorded graph while a member's own entries apply over it. The
 * contradicting source stays a review question instead of refusing the edit.
 */
function keepMemberCorrection(
  input: Input,
  c: Pure,
  manualSeeds: readonly OrderSeed[],
  write: (
    target: ColumnRef,
    naturalKey: string,
    values: Parameters<Pure["record"]>[2],
  ) => unknown,
) {
  const authored = manualSeeds.filter((seed) => !seed.baseline);
  for (const target of purchaseEventTargets)
    for (const key of c.existing(target))
      if (
        !authored.some(
          (seed) => seed.target === target && seed.naturalKey === key,
        )
      )
        retainPurchaseValue(c, target, key);
  for (const seed of authored) write(seed.target, seed.naturalKey, seed.values);
  keepUnchangedManualOrderBindings(input, c, manualSeeds);
  return c.done();
}

function keepUnchangedManualOrderBindings(
  input: Input,
  c: Pure,
  manualSeeds: readonly OrderSeed[],
) {
  const { records } = c.done();
  const unchanged = manualSeeds.filter(({ target, naturalKey }) => {
    const record = records.find(
      (row) => row.target === target && row.naturalKey === naturalKey,
    );
    const stored = c.stored(target, naturalKey);
    return (
      record &&
      c.recordId(target, naturalKey) === record.id &&
      stored &&
      !stored.deletedAt &&
      Object.entries(record.values).every(
        ([column, value]) =>
          !target.columns.includes(column) ||
          canonicalJson(value) === canonicalJson(stored[column]),
      )
    );
  });
  if (unchanged.length) keepAcceptedManualBindings(input, c, unchanged);
}

function keepsHistoricalAggregate(
  input: Input,
  c: Pure,
  {
    purchase,
    aggregate,
    charge,
    order,
    orders,
    seeds,
  }: {
    purchase: Input["purchases"][number];
    aggregate: Input["expenses"][number];
    charge: Input["transactions"][number];
    order: Input["orders"][number];
    orders: readonly Input["orders"][number][];
    seeds: readonly OrderSeed[];
  },
) {
  const vendor = input.vendors.find(
    (row) => row.id === purchase.vendorId && !row.deletedAt,
  );
  const expectation =
    charge.itemizationExpectation ??
    purchase.itemizationExpectation ??
    vendor?.itemizationExpectation;
  const printedOrderId = order.observation.extraction.candidate?.orderId;
  if (
    !vendor ||
    expectation !== "not_expected" ||
    charge.status !== "posted" ||
    charge.kind !== "purchase" ||
    order.policy.unpriced ||
    order.totalMinor !== charge.amount ||
    aggregate.cost !== charge.amount ||
    aggregate.productId !== null ||
    aggregate.productQuantity !== null ||
    order.date !== purchase.date ||
    (purchase.statedTotal !== null && purchase.statedTotal !== charge.amount) ||
    purchase.vendorId !== order.observation.vendorId ||
    (purchase.orderId &&
      printedOrderId &&
      normalizeOrderKey(purchase.orderId) !== normalizeOrderKey(printedOrderId))
  )
    return false;

  const snapshot = seeds.find(
    (seed) =>
      seed.target === expenseRecords &&
      seed.baseline &&
      seed.values.cost === aggregate.cost &&
      seed.values.lineBasis === "allocation" &&
      c.recordId(expenseRecords, seed.naturalKey) === aggregate.id,
  );
  const acceptedAt = input.manuals.find(
    (row) => row.id === snapshot?.fact,
  )?.createdAt;
  if (
    !acceptedAt ||
    orders.some(
      (row) =>
        row.refund ||
        row.observation.createdAt > acceptedAt ||
        orderEventKey(row.observation) !== orderEventKey(order.observation),
    ) ||
    input.expenses.some(
      (row) =>
        !row.deletedAt &&
        row.purchaseId === purchase.id &&
        row.id !== aggregate.id,
    )
  )
    return false;

  const allocations = input.allocations.filter(
    (row) =>
      !row.deletedAt &&
      (row.purchaseId === purchase.id || row.transactionId === charge.id),
  );
  return (
    allocations.length === 1 &&
    allocations[0]?.purchaseId === purchase.id &&
    allocations[0].transactionId === charge.id &&
    allocations[0].amountMinor === charge.amount
  );
}

type OrderHead = Input["orders"][number];

/**
 * Bind each capture this order scope would otherwise book itself to the scope
 * that owns its recorded Purchase: an unbound, payment-less capture with no
 * reviewed target whose Purchase (or that Purchase's merge survivor) is live
 * under another scope. Payment routing binds paid captures the same way. The
 * scope keeps re-declaring its own proven binding; any other binding wins.
 */
export function routeRecordedOrderCaptures(
  input: Pick<Input, "key" | "orderBindings">,
  c: Pure,
  heads: readonly OrderHead[],
  boundScope: (id: string) => string | undefined,
) {
  const routed = new Map<string, string>();
  if (!input.key.startsWith("order:")) return routed;
  for (const row of heads) {
    const owner = row.purchaseOwner;
    const event = orderEventKey(row.observation);
    if (
      row.cancelled ||
      !owner ||
      owner.scope === input.key ||
      event !== input.key ||
      row.observation.extraction.candidate?.payments.length ||
      c.decision("assignment", event, "purchaseId")?.kind === "set" ||
      c.decision("assignment", `purchaseEvent:${event}`, "purchaseId")?.kind ===
        "set" ||
      c.reference("purchase", owner.id) !== owner.id
    )
      continue;
    const ownBinding = (binding: Input["orderBindings"][number]) =>
      binding.basis === "proven" &&
      binding.scope.kind === "purchaseEvent" &&
      binding.scope.key === input.key &&
      binding.eventKey === owner.scope;
    const bindings = input.orderBindings.filter(
      (binding) =>
        binding.fact.kind === "orderObservation" &&
        binding.fact.id === row.observation.id,
    );
    const bound = boundScope(row.observation.id);
    if (
      bindings.some((binding) => !ownBinding(binding)) ||
      (bound && bound !== owner.scope)
    )
      continue;
    c.bind(
      { kind: "orderObservation", id: row.observation.id },
      owner.scope,
      "proven",
    );
    c.emit({ kind: "purchaseEvent", key: owner.scope }, { when: "changed" });
    routed.set(row.observation.id, owner.scope);
  }
  return routed;
}

type Belongs = ReturnType<typeof createOrderPaymentMatcher>;

const NON_MONEY_CANCELLATION_FIELDS = new Set([
  "spendingCategoryId",
  "projectId",
  "trade",
  "costType",
  "notes",
  "name",
  "url",
  "defaultProjectId",
  "defaultSpendingCategoryId",
  "defaultTrade",
]);

/**
 * A member's or agent's choice about the booking. The import's purchaser
 * account, Cubby's classification, and an existing-Product match (which
 * retained cancellations preserve on both original and offset lines) are not;
 * creating a new Product or any bare-event / record-level choice counts.
 * Once a booking is already cancelled, non-money metadata edits (category,
 * project, notes, name, etc.) do not un-cancel it.
 */
function holdsBookingDecision(
  c: Pure,
  subject: string,
  alreadyCancelled = false,
) {
  return [...c.assignments(subject)].some(([field, choice]) => {
    if (choice.system || field === "vendorAccountId") return false;
    if (alreadyCancelled && NON_MONEY_CANCELLATION_FIELDS.has(field))
      return false;
    if (!field.startsWith("line:")) return true;
    const value = choice.value;
    return (
      !!value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      value.kind === "new"
    );
  });
}

/** A cancellation retracts only a capture the import could book whole. */
const restatesCapture = (cancel: OrderHead, order: OrderHead) =>
  !order.refund &&
  order.policy.writesLines &&
  !order.policy.unpriced &&
  !!order.date &&
  order.totalMinor !== null &&
  restatesOrderCapture(
    cancel.observation.extraction.candidate,
    order.observation.extraction.candidate,
  );

/** A live bank movement this order's printed payments are bound to. */
function bankSettled(
  input: Input,
  orders: readonly OrderHead[],
  belongs: Belongs,
) {
  const bound = effectiveBindings(input.orderBindings);
  return input.payments.some(
    (payment) =>
      orders.some((order) => belongs(payment, order.observation)) &&
      bound.some(
        (binding) =>
          binding.fact.kind === "retainedPayment" &&
          binding.fact.id === payment.id &&
          binding.eventKey.startsWith("bank:") &&
          input.transactions.some(
            (row) =>
              row.id === binding.eventKey.slice(5) &&
              !row.deletedAt &&
              row.status !== "void",
          ),
      ),
  );
}

/**
 * Why a whole-order cancellation cannot retract the booking this scope
 * generated, as the question that keeps it; null when it can.
 */
function retractionHold(
  input: Input,
  c: Pure,
  {
    orders,
    subjects,
    events,
    manualSeeds,
    belongs,
  }: {
    orders: readonly OrderHead[];
    subjects: readonly string[];
    events: readonly string[];
    manualSeeds: readonly OrderSeed[];
    belongs: Belongs;
  },
): { kind: "decision" | "unsupported"; question: string } | null {
  const own = purchaseEventTargets.flatMap((target) =>
    c
      .existing(target)
      .map((key) => ({ target, key, id: c.recordId(target, key) })),
  );
  const ownIds = new Set(own.map((row) => row.id));
  const purchaseIds = new Set(
    own.flatMap((row) =>
      row.target === purchaseRecords && row.id ? [row.id] : [],
    ),
  );
  if (
    orders.some((row) => row.refund) ||
    bankSettled(input, orders, belongs) ||
    input.allocations.some(
      (row) => !row.deletedAt && purchaseIds.has(row.purchaseId),
    )
  )
    return {
      kind: "decision",
      question:
        "refund accounting for the cancelled order's recorded settlement",
    };
  if (orders.some((row) => row.observation.sourceKind !== "mail_message"))
    return {
      kind: "decision",
      question:
        "whether the merchant's cancellation retracts the independently captured order",
    };
  const alreadyCancelled =
    own.some(
      (row) => row.target === expenseRecords && row.key.startsWith("cancel:"),
    ) ||
    input.purchases.some(
      (row) =>
        !row.deletedAt &&
        purchaseIds.has(row.id) &&
        row.lifecycleDisposition === "cancelled",
    );
  if (
    manualSeeds.length ||
    // Spending a member entered joined this booking; it is not the import's.
    own.some(
      ({ key }) => key.startsWith("manual:") || key.startsWith("accepted:"),
    ) ||
    subjects.some((subject) =>
      holdsBookingDecision(c, subject, alreadyCancelled),
    ) ||
    events.some(
      (event) =>
        [...c.assignments(event)].some(
          ([field, choice]) =>
            !choice.system &&
            !(alreadyCancelled && NON_MONEY_CANCELLATION_FIELDS.has(field)) &&
            // An import routing its capture to this booking chooses nothing.
            !(
              field === "purchaseId" &&
              typeof choice.value === "string" &&
              purchaseIds.has(choice.value)
            ),
        ) || [...c.identityDecisions(event).values()].includes("same"),
    ) ||
    own.some(
      ({ target, id }) =>
        !!id &&
        holdsBookingDecision(
          c,
          recordSubject(target.entity ?? target.name, id),
          alreadyCancelled,
        ),
    )
  )
    return {
      kind: "unsupported",
      question:
        "the merchant cancelled this order, and its booking carries member decisions",
    };
  if (
    input.expenses.some(
      (row) =>
        !row.deletedAt &&
        !!row.purchaseId &&
        purchaseIds.has(row.purchaseId) &&
        !ownIds.has(row.id),
    ) ||
    (input.dependentBookingIds ?? []).some((id) => ownIds.has(id)) ||
    (input.shipmentPurchaseIds ?? []).some((id) => purchaseIds.has(id))
  )
    return {
      kind: "unsupported",
      question:
        "the merchant cancelled this order, and other records depend on its booking",
    };
  return null;
}

/**
 * A live bank movement the payment scope matched to every printed payment of
 * this capture, totalling it, settling no other Purchase and naming the
 * capture's merchant or Vendor unless a member joined them: the independent
 * evidence that makes a revised capture the order's head. An equal amount
 * alone is coincidence.
 */
function bankProvesCapture(
  input: Input,
  order: OrderHead,
  belongs: Belongs,
  ownPurchaseIds: ReadonlySet<string>,
) {
  const payments = input.payments.filter((payment) =>
    belongs(payment, order.observation),
  );
  if (!payments.length || order.totalMinor === null) return false;
  const bound = effectiveBindings(input.orderBindings);
  const vendor = input.vendors.find(
    (row) => row.id === order.observation.vendorId && !row.deletedAt,
  );
  const names = [
    order.observation.extraction.candidate?.merchant,
    vendor?.name,
    ...(vendor?.aliases ?? []),
  ].flatMap((name) => (name ? [statementMerchantKey(name)] : []));
  const charges = new Map<string, boolean>();
  for (const payment of payments) {
    const binding = bound.find(
      (row) =>
        row.fact.kind === "retainedPayment" &&
        row.fact.id === payment.id &&
        row.eventKey.startsWith("bank:"),
    );
    if (!binding) return false;
    const id = binding.eventKey.slice(5);
    charges.set(id, !!charges.get(id) || binding.basis === "decision");
  }
  let total = 0n;
  for (const [id, joined] of charges) {
    const charge = input.transactions.find((row) => row.id === id);
    const merchant = statementMerchantKey(
      charge?.merchant ?? charge?.rawDescription ?? "",
    );
    if (
      !charge ||
      (!joined &&
        !names.some((name) => {
          const tokens = (value: string) =>
            value.match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
          const vendorTokens = tokens(name);
          return (
            vendorTokens.replaceAll(" ", "").length >= 4 &&
            (" " + tokens(merchant) + " ").includes(" " + vendorTokens + " ")
          );
        })) ||
      charge.deletedAt ||
      charge.kind !== "purchase" ||
      ["void", "expected"].includes(charge.status) ||
      input.allocations.some(
        (row) =>
          !row.deletedAt &&
          row.transactionId === id &&
          !ownPurchaseIds.has(row.purchaseId),
      )
    )
      return false;
    total += charge.amount;
  }
  return total === order.totalMinor;
}

/** An invoice can explain recorded spending without taking over its item amounts. */
function keepsRecordedInvoiceBreakdown(
  input: Input,
  c: Pure,
  purchase: Input["purchases"][number],
  invoice: Input["orders"][number],
  originals: readonly Input["orders"][number][],
) {
  const [original, rival] = originals.filter((row) => row !== invoice);
  const gross = invoice.totalMinor;
  if (
    !original ||
    rival ||
    original.refund ||
    gross === null ||
    purchase.statedTotal !== gross ||
    invoice.observation.sourceKind !== "vendor_export" ||
    !invoice.observation.primaryDocumentImageId ||
    invoice.observation.extraction.status !== "ready" ||
    invoice.observation.extraction.candidate.payments.length ||
    original.observation.sourceKind !== "mail_message" ||
    !original.observation.emailId ||
    original.observation.extraction.candidate?.payments.length !== 0 ||
    original.policy.semanticPlan.writeBlockReason !== "sum_mismatch" ||
    original.totalMinor !== gross ||
    orderEventKey(original.observation) !==
      orderEventKey(invoice.observation) ||
    invoice.observation.vendorId !== purchase.vendorId ||
    !purchase.orderId ||
    !invoice.observation.extraction.candidate.orderId ||
    normalizeOrderKey(purchase.orderId) !==
      normalizeOrderKey(invoice.observation.extraction.candidate.orderId) ||
    invoice.date !== purchase.date ||
    original.date !== invoice.date
  )
    return false;

  const expenses = input.expenses.filter(
    (row) => row.purchaseId === purchase.id && !row.deletedAt,
  );
  if (
    expenses.some(
      (row) =>
        row.economicRole !== "vendor" ||
        row.lineBasis !== "item_line" ||
        row.date !== invoice.date ||
        !ownKeyFor(c, expenseRecords, row.id) ||
        [...c.assignments(recordSubject("expense", row.id))].some(
          ([field, choice]) =>
            expenseRecords.columns.includes(field) &&
            canonicalJson(
              restorePurchaseValues({
                [field]: choice.kind === "none" ? null : choice.value,
              })[field],
            ) !==
              canonicalJson(
                Object.entries(row).find(([name]) => name === field)?.[1],
              ),
        ),
    )
  )
    return false;

  const [settlement, other] = input.allocations.filter(
    (row) => row.purchaseId === purchase.id && !row.deletedAt,
  );
  if (!settlement || other || settlement.amountMinor !== gross) return false;
  if (
    input.allocations.some(
      (row) =>
        row.transactionId === settlement.transactionId &&
        row.id !== settlement.id &&
        !row.deletedAt,
    )
  )
    return false;
  const charge = input.transactions.find(
    (row) => row.id === settlement.transactionId,
  );
  if (
    !charge ||
    charge.deletedAt ||
    charge.status !== "posted" ||
    charge.kind !== "purchase" ||
    charge.ledgerTransferId !== null ||
    charge.amount !== gross
  )
    return false;

  const lines = invoice.lines.map((line) => ({
    ...line,
    productId:
      line.productId && !line.binding?.createProduct
        ? c.reference("product", line.productId)
        : null,
  }));
  const priorItems = original.lines.filter(
    (line) => line.lineKind === "principal",
  );
  const invoiceItems = lines.filter((line) => line.lineKind === "principal");
  if (
    priorItems.length !== invoiceItems.length ||
    invoiceItems.some(
      (line) =>
        priorItems.filter(
          (prior) =>
            prior.quantity === line.quantity &&
            prior.amountMinor === line.amountMinor &&
            lineIdentifiers(prior).some((seen) =>
              lineIdentifiers(line).some(
                (printed) => printed.externalId === seen.externalId,
              ),
            ),
        ).length !== 1,
    )
  )
    return false;
  return corroboratesRecordedInvoiceBreakdown(lines, expenses, gross);
}

/** Accepted order facts complete the same purchase event in either arrival order. */
// oxlint-disable-next-line complexity -- source identity, recorded decisions and exact conservation are one atomic money plan.
export function reconcileOrderPurchase(
  input: Input,
  c: Pure,
  seeds: readonly OrderSeed[],
  manualSeeds: readonly OrderSeed[],
) {
  const write = (
    target: ColumnRef,
    naturalKey: string,
    values: Parameters<Pure["record"]>[2],
    provenance: Record<string, string> = {},
  ) => {
    const seed = seeds.find(
      (seed) => seed.target === target && seed.naturalKey === naturalKey,
    );
    const proposed = seed?.baseline
      ? { ...seed.values, ...values }
      : { ...values, ...seed?.values };
    if (
      target === purchaseRecords &&
      seed &&
      !seed.baseline &&
      seed.values.defaultTrade == null &&
      seed.values.defaultProjectId == null &&
      c.stored(target, naturalKey)?.defaultProjectId == null &&
      values.defaultTrade != null &&
      !input.expenses.some(
        (row) =>
          row.purchaseId === c.identity(target, naturalKey).id &&
          !row.deletedAt &&
          (row.trade || row.projectId),
      )
    )
      proposed.defaultTrade = values.defaultTrade;
    return recordPurchaseValue(
      c,
      target,
      naturalKey,
      proposed,
      {
        ...provenance,
        ...(seed?.decision
          ? Object.fromEntries(
              Object.keys(seed.values).map((field) => [field, seed.decision!]),
            )
          : {}),
      },
      { authored: !!seed && !seed.baseline, clearUnlinkedQuantity: true },
    );
  };
  // A retired allocation's legacy seed is history, not a planned slice.
  const manualAllocations = seeds.filter(
    (seed) =>
      seed.target === allocationRecords &&
      !rejectedRecord(c, seed.target, seed.naturalKey),
  );

  const orderObservations = input.orders.map((row) => row.observation);
  const paymentBelongsToOrder = createOrderPaymentMatcher(
    orderObservations,
    input.payments,
  );
  const heads = acceptedOrderHeads(orderObservations, c);
  for (const row of heads)
    if (row.emailId) c.emit({ kind: "emailState", key: row.emailId });
  const sourceHeads = input.orders.filter((row) =>
    heads.some((head) => head.id === row.observation.id),
  );
  const bindings = input.orderBindings;
  const acceptedOrders = new Map(
    effectiveBindings(bindings)
      .filter(({ fact }) => fact.kind === "orderObservation")
      .map((binding) => [binding.fact.id, binding]),
  );
  // An unbound capture whose recorded Purchase another scope owns is already
  // booked there; this scope binds it to that booking rather than minting a
  // second Purchase for the same Vendor and printed order ID.
  const routed = routeRecordedOrderCaptures(input, c, sourceHeads, (id) =>
    orderBindingScope(acceptedOrders.get(id)),
  );
  const sourceScope = (id: string) =>
    routed.get(id) ?? orderBindingScope(acceptedOrders.get(id));
  if (
    resolveOrderOccurrence(input, c, sourceHeads, sourceScope, () =>
      c
        .existing(purchaseRecords)
        .map((key) => c.recordId(purchaseRecords, key)),
    )
  )
    return keep(c);
  const currentBank = input.transactions.find(
    (row) => row.id === input.key && !row.deletedAt,
  );
  const linkedOrders = sourceHeads.filter((row) =>
    input.payments.some(
      (payment) =>
        paymentBelongsToOrder(payment, row.observation) &&
        bindings.some(
          (binding) =>
            binding.fact.kind === "retainedPayment" &&
            binding.fact.id === payment.id &&
            binding.eventKey === paymentBankEventKey(input.key),
        ),
    ),
  );
  const hasTargetDecision = (row: OrderHead) => {
    const event = orderEventKey(row.observation);
    return (
      c.decision("assignment", event, "purchaseId")?.kind === "set" ||
      c.decision("assignment", `purchaseEvent:${event}`, "purchaseId")?.kind ===
        "set"
    );
  };
  const ownsCapture = (row: OrderHead) =>
    sourceScope(row.observation.id) === input.key ||
    (!sourceScope(row.observation.id) &&
      !row.observation.extraction.candidate?.payments.length &&
      !hasTargetDecision(row) &&
      orderEventKey(row.observation) === input.key);
  let ownOrders = sourceHeads.filter(
    (row) => !row.cancelled && ownsCapture(row),
  );
  // A merchant cancellation proves no payment. It joins the scope that books
  // its order's captures, or its order scope while no other scope books one.
  const cancelledEvents = new Set(
    ownOrders.map((row) => orderEventKey(row.observation)),
  );
  if (
    input.key.startsWith("order:") &&
    !sourceHeads.some(
      (row) =>
        !row.cancelled &&
        orderEventKey(row.observation) === input.key &&
        !!sourceScope(row.observation.id) &&
        sourceScope(row.observation.id) !== input.key,
    )
  )
    cancelledEvents.add(input.key);
  const cancellations = sourceHeads.filter(
    (row) =>
      row.cancelled && cancelledEvents.has(orderEventKey(row.observation)),
  );
  const ownHeads = [...ownOrders, ...cancellations];

  if (currentBank && linkedOrders.length && !ownHeads.length) {
    const destinations = [
      ...new Set(
        linkedOrders.map(
          (row) =>
            sourceScope(row.observation.id) ?? orderEventKey(row.observation),
        ),
      ),
    ];
    const ownId = c
      .existing(purchaseRecords)
      .map((key) => c.recordId(purchaseRecords, key))
      .find((id) => id !== null);
    const booked = destinations
      .flatMap((key) => {
        const owner = linkedOrders.find(
          (order) => order.purchaseOwner?.scope === key,
        )?.purchaseOwner;
        const id = owner && c.reference("purchase", owner.id);
        return id ? [{ key, id }] : [];
      })
      .sort((a, b) => a.key.localeCompare(b.key));
    const ownPurchase = input.purchases.find(
      (row) => row.id === ownId && !row.deletedAt,
    );
    const others = ownPurchase
      ? booked.flatMap(({ id }) => {
          const other = input.purchases.find(
            (row) =>
              row.id === id && row.id !== ownPurchase.id && !row.deletedAt,
          );
          return other ? [other] : [];
        })
      : [];
    const mergeViolations = others
      .map((other) =>
        checkPurchaseMergeSet([ownPurchase!, other], ownPurchase!),
      )
      .find((violations) => violations.length > 0);
    if (mergeViolations)
      c.gap.agent(
        mergeViolations.some((v) => v.kind === "cross-vendor")
          ? "the order and bank purchase belong to different vendors"
          : "the order and bank purchase carry different order identifiers",
        { cause: "purchaseEvent.order.merge-violation" },
      );
    else if (ownPurchase && others.length) {
      // A linked order proves the bank purchase is its booking; a member's
      // distinct keeps both records.
      const subject = recordSubject("purchase", ownPurchase.id);
      const pairs = c.resolvePairs(subject, others, {
        other: (row) => recordSubject("purchase", row.id),
        classify: () => ({ state: "open" }),
        prove: (open) =>
          open.length === 1 ? { row: open[0]!, proof: "linked-booking" } : null,
      });
      switch (pairs.kind) {
        case "same":
        case "proven":
          c.merge(
            purchaseRecords,
            ownPurchase.id,
            pairs.row.id,
            pairs.kind === "same" ? "decision" : "proof",
          );
          break;
        case "open":
          c.gap.hold("whether these order records are the same", {
            cause: "purchaseEvent.order.whether-order-records-same",
            roster: "candidates",
            holdKind: "duplicate",
            actions: purchasePairActions(subject, pairs.rows),
          });
          break;
        case "conflict":
          c.gap.hold("which order record this purchase is the same as", {
            cause: "purchaseEvent.order.which-order-record-purchase-same-as",
            holdKind: "identity_ambiguity",
            actions: purchasePairActions(subject, pairs.rows, "distinct"),
          });
          break;
        case "none":
          break;
        default: {
          const unreachable: never = pairs;
          return unreachable;
        }
      }
    }
    // A booked order already tracks its payments and bank row. Rediscovery
    // is needed to start a booking or follow a change this scope publishes.
    for (const key of destinations)
      c.emit(
        { kind: "purchaseEvent", key },
        booked.some((destination) => destination.key === key)
          ? { when: "changed" }
          : undefined,
      );
    return keep(c);
  }
  if (!ownHeads.length) {
    if (!input.key.startsWith("order:")) return null;
    const observed = sourceHeads.filter(
      (row) => !row.cancelled && orderEventKey(row.observation) === input.key,
    );
    if (observed.length) {
      let hasUnbound = false;
      for (const row of observed) {
        const scope = sourceScope(row.observation.id);
        if (scope && scope !== input.key)
          c.emit({ kind: "purchaseEvent", key: scope });
        else if (!scope) hasUnbound = true;
      }
      if (hasUnbound)
        c.gap.evidence("a resolved payment identity for the order", "agent", {
          cause: "purchaseEvent.order.resolved-payment-identity-order",
        });
    }
    return keep(c);
  }
  let fullCancellation: OrderHead | null = null;
  if (cancellations.length) {
    if (!ownOrders.some((row) => !row.refund)) {
      // A cancellation alone books nothing and retracts no recorded spending.
      if (purchaseEventTargets.some((target) => c.existing(target).length))
        c.gap.agent(
          "whether the merchant's cancellation retracts the recorded spending",
          {
            cause:
              "purchaseEvent.order.whether-merchant-s-cancellation-retracts-rec",
          },
        );
      return keepAcceptedManualGraph(input, c, manualSeeds);
    }
    const restated = new Set(
      ownOrders
        .filter((order) =>
          cancellations.some((cancel) => restatesCapture(cancel, order)),
        )
        .map((row) => row.observation.id),
    );
    const standing = ownOrders.filter(
      (row) => !row.refund && !restated.has(row.observation.id),
    );
    if (!restated.size)
      c.gap.agent("accounting for the merchant's partial cancellation", {
        cause: "purchaseEvent.order.accounting-merchant-s-partial-cancellation",
      });
    else if (standing.length)
      // Another capture of the order stands, a revision or reinstatement the
      // cancellation does not restate; the cancelled captures stop booking.
      ownOrders = ownOrders.filter((row) => !restated.has(row.observation.id));
    else {
      const hold = retractionHold(input, c, {
        orders: ownOrders,
        subjects: [
          ...new Set(
            [
              input.key,
              ...ownHeads.map((row) => orderEventKey(row.observation)),
            ].map((key) => `purchaseEvent:${key}`),
          ),
        ],
        events: [
          ...new Set(ownHeads.map((row) => orderEventKey(row.observation))),
        ],
        manualSeeds,
        belongs: paymentBelongsToOrder,
      });
      if (!hold) {
        // Retain the stable Purchase with explicit cancelled lifecycle
        // disposition and product-linked signed offsets netting to $0 and 0 qty.
        fullCancellation = [...cancellations].sort(
          (a, b) =>
            b.observation.createdAt.getTime() -
              a.observation.createdAt.getTime() ||
            b.observation.id.localeCompare(a.observation.id),
        )[0]!;
      } else {
        // The booking stands exactly as without the cancellation.
        if (hold.kind === "unsupported")
          c.gap.unsupported(hold.question, {
            cause: "purchaseEvent.order.cancellation",
          });
        else
          c.gap.agent(hold.question, {
            cause: "purchaseEvent.order.cancellation",
          });
      }
    }
  }
  const confirmations = ownOrders.filter((row) => !row.refund);
  // Arrival time cannot order two confirmations. When their totals disagree,
  // only the capture whose every printed payment the bank movement settles
  // in full is the corroborated revision.
  const ownPurchaseIds = new Set(
    c
      .existing(purchaseRecords)
      .flatMap((key) => c.recordId(purchaseRecords, key) ?? []),
  );
  const proven = (row: OrderHead) =>
    bindings.some(
      (binding) =>
        binding.fact.kind === "orderObservation" &&
        binding.fact.id === row.observation.id &&
        binding.basis === "proven" &&
        binding.scope.kind === "purchaseEvent" &&
        binding.scope.key.startsWith("payment:"),
    ) && bankProvesCapture(input, row, paymentBelongsToOrder, ownPurchaseIds);
  const complete = confirmations.filter(
    (row) =>
      row.policy.writesLines &&
      row.date &&
      (row.policy.unpriced || row.totalMinor !== null),
  );
  const provenComplete =
    new Set(complete.map((row) => row.observation.sourceKind)).size > 1
      ? []
      : complete.filter(proven);
  const totalsDisagree =
    new Set(complete.map((row) => row.totalMinor?.toString() ?? "")).size > 1;
  const authorityRank = (row: OrderHead) =>
    orderAuthorityRank(
      row.observation.sourceKind,
      row.observation.extraction.candidate,
    );
  const accepted =
    (totalsDisagree && provenComplete.length === 1
      ? provenComplete
      : complete.length
        ? complete
        : confirmations
    ).sort(
      (a, b) =>
        (complete.length ? authorityRank(b) - authorityRank(a) : 0) ||
        b.observation.createdAt.getTime() - a.observation.createdAt.getTime() ||
        b.observation.id.localeCompare(a.observation.id),
    )[0] ?? ownOrders[0]!;
  const candidate = accepted.observation.extraction.candidate;
  if (!candidate) {
    c.gap.evidence("readable order details", "agent", {
      cause: "purchaseEvent.order.readable-order-details",
    });
    return keepAcceptedManualGraph(input, c, manualSeeds);
  }
  const requestedKeys = [
    ...new Set(
      seeds
        .filter((seed) => seed.target === purchaseRecords && seed.decision)
        .map((seed) => seed.naturalKey),
    ),
  ];
  if (requestedKeys.length > 1) {
    c.gap.agent("which Purchase identity this source should use", {
      cause: "purchaseEvent.order.which-purchase-identity-source-should-use",
    });
    return keep(c);
  }
  const purchaseKey =
    requestedKeys[0] ??
    c.existing(purchaseRecords)[0] ??
    orderPurchaseNaturalKey(input.key);
  if (
    c.recordId(purchaseRecords, purchaseKey) &&
    !c.existing(purchaseRecords).includes(purchaseKey)
  ) {
    const request = c
      .assignments(`purchaseEvent:${input.key}`)
      .get("reimport")?.value;
    if (
      request &&
      typeof request === "object" &&
      !Array.isArray(request) &&
      request.priorPurchaseId === c.recordId(purchaseRecords, purchaseKey)
    )
      c.gap.agent(
        "the surviving spending to reuse when importing this deleted Purchase again",
        {
          cause:
            "purchaseEvent.order.surviving-spending-reuse-when-importing-dele",
        },
      );
    return keep(c);
  }
  const purchaseIdentity = c.identity(purchaseRecords, purchaseKey);
  const existingPurchase = input.purchases.find(
    (row) => row.id === purchaseIdentity.id && !row.deletedAt,
  );
  const ownsLivePurchase =
    existingPurchase &&
    c.existing(purchaseRecords).includes(purchaseKey) &&
    c.reference("purchase", existingPurchase.id) === existingPurchase.id;
  if (ownsLivePurchase) {
    // The payment scope already proved this order for our live Purchase.
    // Its proof can change independently, so keep our accepted authority.
    for (const { observation } of ownOrders) {
      const proof = bindings.find(
        (binding) =>
          binding.fact.kind === "orderObservation" &&
          binding.fact.id === observation.id &&
          binding.basis === "proven" &&
          binding.scope.kind === "purchaseEvent" &&
          binding.scope.key.startsWith("payment:") &&
          binding.eventKey === input.key,
      );
      if (proof) c.keepBaselineBinding(proof.fact, proof.eventKey);
    }
  }
  const scopeChoices = new Map(c.assignments(`purchaseEvent:${input.key}`));
  for (const key of new Set([
    input.key,
    ...ownOrders.map((row) => orderEventKey(row.observation)),
  ]))
    for (const [field, choice] of c.assignments(`purchaseEvent:${key}`)) {
      const previous = scopeChoices.get(field);
      if (
        !previous ||
        choice.at.getTime() > previous.at.getTime() ||
        (choice.at.getTime() === previous.at.getTime() &&
          choice.id > previous.id)
      )
        scopeChoices.set(field, choice);
    }
  const header = scopeChoices;
  // The replacement writer's exact split is authoritative for this capture.
  const hasReviewedAttributions = seeds.some(
    (seed) =>
      seed.target === attributionRecords &&
      seed.decision &&
      seed.naturalKey.startsWith(
        reviewedAttributionPrefix(accepted.observation.id),
      ),
  );
  const printedOrderId = canonicalOrderId(candidate.orderId);
  const storedOrderId = existingPurchase?.orderId;
  const orderId = !printedOrderId
    ? canonicalOrderId(storedOrderId ?? null)
    : storedOrderId &&
        normalizeOrderKey(storedOrderId) === normalizeOrderKey(printedOrderId)
      ? canonicalOrderId(storedOrderId)
      : printedOrderId;
  const receiptDateNote =
    "Order date uses email receipt time because the confirmation supplies no order date.";
  const headerValue = (field: string, fallback: unknown) => {
    const chosen = header.get(field);
    return chosen ? (chosen.kind === "none" ? null : chosen.value) : fallback;
  };
  const orderVendor =
    accepted.observation.orderVendorId ?? accepted.observation.vendorId;
  const publishHeader = (itemizationAccepted: boolean) =>
    write(
      purchaseRecords,
      purchaseKey,
      {
        vendorId: orderVendor,
        vendorAccountId:
          existingPurchase?.vendorAccountId ??
          (!existingPurchase || itemizationAccepted
            ? headerValue("vendorAccountId", null)
            : null),
        orderId,
        displayLabel:
          existingPurchase &&
          existingPurchase.vendorId === orderVendor &&
          (hasReviewedAttributions ||
            input.expenses.some(
              (row) =>
                row.purchaseId === existingPurchase.id &&
                !row.deletedAt &&
                row.lineBasis === "item_line",
            ))
            ? existingPurchase.displayLabel
            : candidate.merchant,
        date:
          hasReviewedAttributions && existingPurchase
            ? existingPurchase.date
            : (accepted.date ?? existingPurchase?.date ?? null),
        statedTotal: fullCancellation
          ? 0n
          : (accepted.totalMinor ?? existingPurchase?.statedTotal ?? null),
        // A foreign order states its total in its source currency; a USD
        // order leaves these to whatever else recorded them.
        ...(accepted.sourceCurrency !== null
          ? {
              sourceCurrency: accepted.sourceCurrency,
              sourceStatedTotalMinor: fullCancellation
                ? 0
                : accepted.sourceStatedTotalMinor,
            }
          : {}),
        lifecycleDisposition: fullCancellation
          ? "cancelled"
          : existingPurchase?.lifecycleDisposition === "cancelled"
            ? "active"
            : (existingPurchase?.lifecycleDisposition ?? "active"),
        defaultTrade:
          existingPurchase?.defaultTrade ??
          (existingPurchase?.defaultProjectId ||
          input.expenses.some(
            (row) =>
              row.purchaseId === purchaseIdentity.id &&
              !row.deletedAt &&
              (row.trade || row.projectId),
          )
            ? null
            : headerValue("defaultTrade", null)),
        defaultProjectId:
          existingPurchase?.defaultProjectId ??
          headerValue(
            "defaultProjectId",
            existingPurchase?.defaultProjectId ?? null,
          ),
        purchaserOverrideId: headerValue(
          "purchaserId",
          existingPurchase?.purchaserOverrideId ?? null,
        ),
        spendingCategoryId: headerValue(
          "spendingCategoryId",
          existingPurchase?.spendingCategoryId ?? null,
        ),
        spendingCategoryOrigin:
          existingPurchase?.spendingCategoryOrigin ?? "source",
        itemizationExpectation:
          existingPurchase?.itemizationExpectation ?? null,
        notes:
          accepted.dateFromReceipt &&
          !existingPurchase?.notes?.includes(receiptDateNote)
            ? [existingPurchase?.notes, receiptDateNote]
                .filter(Boolean)
                .join("\n\n")
            : (existingPurchase?.notes ?? null),
        ...(!existingPurchase ? { runId: accepted.observation.runId } : {}),
      },
      Object.fromEntries(
        [...header]
          .filter(
            ([field]) =>
              purchaseRecords.columns.includes(field) &&
              (field !== "vendorAccountId" ||
                !existingPurchase ||
                itemizationAccepted),
          )
          .map(([field, choice]) => [field, choice.id]),
      ),
    );
  if (
    !accepted.policy.writesLines ||
    !accepted.date ||
    (!accepted.policy.unpriced && accepted.totalMinor === null)
  ) {
    publishHeader(false);
    c.gap.evidence(
      `order details: ${accepted.policy.semanticPlan.writeBlockReason ?? "missing accepted order"}`,
      "agent",
      { cause: "purchaseEvent.order.order-details" },
    );
    return keepAcceptedManualGraph(input, c, manualSeeds);
  }
  const principal = accepted.lines.filter(
    (line) => line.lineKind === "principal",
  );
  const pricedTotal = accepted.lines.reduce(
    (sum, line) => sum + (line.amountMinor ?? 0n),
    0n,
  );
  if (
    !accepted.policy.unpriced &&
    (accepted.lines.some((line) => line.amountMinor === null) ||
      pricedTotal !== accepted.totalMinor)
  ) {
    c.gap.evidence(pricedOrderLinesWait, "agent", {
      cause: "purchaseEvent.order.priced-order-lines-wait",
    });
    return keepAcceptedManualGraph(input, c, manualSeeds);
  }
  const owner = resolvePurchaseOwner(
    {
      vendorId: orderVendor,
      orderId,
      date: accepted.date,
      explicit: existingPurchase?.id,
    },
    { purchases: input.purchases },
  );
  const orderOwners =
    orderId !== null
      ? input.purchases
          .filter(
            (row) =>
              row.id !== purchaseIdentity.id &&
              (owner.kind === "existing"
                ? row.id === owner.purchase.id
                : owner.kind === "review" &&
                  owner.candidates.includes(row.shortcode)) &&
              row.vendorId === orderVendor &&
              row.orderId !== null &&
              normalizeOrderKey(row.orderId) === normalizeOrderKey(orderId),
          )
          .sort((a, b) => a.id.localeCompare(b.id))
      : [];
  // A member who routed the capture away from every Purchase chose none.
  if (
    orderOwners.length &&
    c.decision("assignment", captureSubject(accepted), "purchaseId")?.kind !==
      "none"
  ) {
    if (!existingPurchase) {
      c.gap.agent("another Purchase already owns this vendor order reference", {
        cause:
          "purchaseEvent.order.another-purchase-already-owns-vendor-order-r",
      });
      return keep(c);
    }
    const mergeViolations = checkPurchaseMergeSet(
      [existingPurchase, ...orderOwners],
      existingPurchase,
    );
    if (mergeViolations.length > 0) {
      c.gap.agent(
        mergeViolations.some((v) => v.kind === "cross-vendor")
          ? "the order and existing purchase belong to different vendors"
          : "the order and existing purchase carry different order identifiers",
        { cause: "purchaseEvent.order.merge-violation" },
      );
      return keep(c);
    }
    const subject = recordSubject("purchase", purchaseIdentity.id);
    const pairs = c.resolvePairs(subject, orderOwners, {
      other: (row) => recordSubject("purchase", row.id),
      classify: () => ({ state: "open" }),
    });
    switch (pairs.kind) {
      case "same":
      case "proven":
        c.merge(purchaseRecords, purchaseIdentity.id, pairs.row.id, "decision");
        return keep(c);
      case "open":
        c.gap.hold("whether these order records are the same", {
          cause: "purchaseEvent.order.whether-order-records-same",
          roster: "candidates",
          holdKind: "duplicate",
          actions: purchasePairActions(subject, pairs.rows),
        });
        return keep(c);
      case "conflict":
        c.gap.hold("which order record this order is the same as", {
          cause: "purchaseEvent.order.which-order-record-order-same-as",
          holdKind: "identity_ambiguity",
          actions: purchasePairActions(subject, pairs.rows, "distinct"),
        });
        return keep(c);
      // The member keeps both records and the current owner of the printed key.
      case "none":
        return keep(c);
      default: {
        const unreachable: never = pairs;
        return unreachable;
      }
    }
  }
  const recordedLump = input.expenses.find(
    (row) =>
      !row.deletedAt &&
      row.purchaseId === purchaseIdentity.id &&
      row.lineBasis === "allocation" &&
      row.economicRole !== "reimbursement" &&
      !ownKeyFor(c, expenseRecords, row.id)?.startsWith("cancel:"),
  );
  // Itemization cannot add priced spending while another event still owns
  // the bank aggregate. A reviewed ownership change must retire it first.
  if (
    recordedLump &&
    !accepted.policy.unpriced &&
    !ownKeyFor(c, expenseRecords, recordedLump.id)
  ) {
    c.gap.agent(
      "how recorded aggregate spending transfers to the priced order lines",
      {
        cause:
          "purchaseEvent.order.how-recorded-aggregate-spending-transfers-pr",
      },
    );
    return keep(c);
  }
  const lumpDecisions = recordedLump
    ? c.assignments(recordSubject("expense", recordedLump.id))
    : new Map();
  const basis = lumpDecisions.get("lineBasis");
  const cost = lumpDecisions.get("cost");
  const reviewedItemization =
    recordedLump &&
    basis?.kind === "set" &&
    basis.value === "item_line" &&
    cost?.kind === "set" &&
    accepted.lines.every((line) => {
      const mapping = scopeChoices.get(
        `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
      );
      return (
        (mapping?.kind === "set" || mapping?.kind === "none") &&
        mapping.at >= accepted.observation.createdAt
      );
    }) &&
    accepted.lines.some((line) => {
      const mapping = scopeChoices.get(
        `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
      );
      return (
        mapping?.kind === "set" &&
        mapping.value === recordedLump.id &&
        cost.value === line.amountMinor?.toString()
      );
    });
  // Only the reviewed source's complete line mapping can turn the stored
  // aggregate into an item in this pass. An ordinary basis edit is insufficient.
  const oldLump = reviewedItemization ? undefined : recordedLump;
  // Keep a fully settled aggregate when older order details are optional.
  if (
    ownsLivePurchase &&
    oldLump &&
    currentBank &&
    sourceScope(accepted.observation.id) === input.key &&
    ![...scopeChoices.keys()].some(
      (field) =>
        field.startsWith("line:") ||
        field.startsWith("line-record:") ||
        field.startsWith("record:") ||
        [
          "vendorAccountId",
          "defaultTrade",
          "defaultProjectId",
          "purchaserId",
          "spendingCategoryId",
        ].includes(field),
    ) &&
    !input.payments.some((payment) =>
      ownOrders.some(({ observation }) =>
        paymentBelongsToOrder(payment, observation),
      ),
    ) &&
    !lumpDecisions.has("lineBasis") &&
    !lumpDecisions.has("cost") &&
    !lumpDecisions.has("productId") &&
    keepsHistoricalAggregate(input, c, {
      purchase: existingPurchase,
      aggregate: oldLump,
      charge: currentBank,
      order: accepted,
      orders: ownOrders,
      seeds: manualSeeds,
    })
  )
    return keepAcceptedManualGraph(input, c, manualSeeds);
  const lumpChoices = oldLump ? lumpDecisions : new Map();
  const acceptedLump = oldLump
    ? {
        ...oldLump,
        ...Object.fromEntries(
          [...lumpChoices].map(([field, held]) => [
            field,
            held.kind === "none" ? null : held.value,
          ]),
        ),
      }
    : null;
  if (oldLump) {
    if (
      lumpChoices.has("cost") ||
      (principal.length > 1 && lumpChoices.has("productId"))
    ) {
      c.gap.agent(
        "how the recorded lump cost or Product maps to the order lines",
        {
          cause:
            "purchaseEvent.order.how-recorded-lump-cost-product-maps-order-li",
        },
      );
      return keep(c);
    }
  }
  const unlinkedSpending = accepted.lines.some((line) => {
    const resolution = scopeChoices.get(
      `line:${line.binding?.stableLineId ?? line.lineIndex}`,
    );
    const value = resolution?.value;
    const productId =
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      value.kind === "existing" &&
      typeof value.productId === "string"
        ? c.reference("product", value.productId)
        : line.productId;
    return (
      productId &&
      input.expenses.some(
        (row) =>
          !row.deletedAt &&
          !row.purchaseId &&
          !(
            scopeChoices.get(
              `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
            )?.value === row.id && ownKeyFor(c, expenseRecords, row.id)
          ) &&
          row.productId === productId &&
          row.date === accepted.date &&
          row.cost !== null &&
          row.cost === line.amountMinor &&
          row.cost >= 0n &&
          (row.productQuantity ?? 1) > 0,
      )
    );
  });
  const currentLines = input.expenses
    .filter(
      (row) =>
        row.purchaseId === purchaseIdentity.id &&
        !row.deletedAt &&
        row.lineBasis === "item_line" &&
        !ownKeyFor(c, expenseRecords, row.id)?.startsWith("cancel:") &&
        !seeds.some(
          (seed) =>
            !seed.baseline &&
            seed.naturalKey.startsWith("supplemental:") &&
            seed.target === expenseRecords &&
            c.recordId(expenseRecords, seed.naturalKey) === row.id,
        ),
    )
    .map((row) => {
      const projected = { ...row };
      for (const [field, choice] of c.assignments(
        recordSubject("expense", row.id),
      ))
        if (expenseRecords.columns.includes(field))
          Object.assign(
            projected,
            restorePurchaseValues({
              [field]: choice.kind === "none" ? null : choice.value,
            }),
          );
      return projected;
    });
  const lineMatch = planLineMatch(
    candidate,
    currentLines.map((row) => ({
      id: row.id,
      title: row.name,
      amount: row.cost === null ? null : minorToMoney(row.cost),
      lineKind: row.lineKind,
      productId: row.productId,
      tradeId: row.trade,
      projectId: row.projectId,
      costType: row.costType,
      sourceClaimed: true,
      lineBasis: row.lineBasis,
      productQuantity: row.productQuantity,
    })),
    accepted.policy.unpriced,
    accepted.policy.valuation,
    {
      sources: input.orders.map(({ observation }) => ({
        id: observation.id,
        originalOrder: {
          checksum: observation.checksum,
          extraction: observation.extraction,
        },
      })),
      bindings: input.orders.flatMap(({ observation }) =>
        observation.productBindings.map((binding) => ({
          sourceOrderId: observation.id,
          lineIndex: binding.lineIndex,
          expenseId: (() => {
            const held = scopeChoices.get(
              `line-record:${binding.stableLineId ?? binding.lineIndex}`,
            );
            const id =
              held?.kind === "none"
                ? null
                : (binding.legacyExpenseId ??
                  c.recordId(
                    expenseRecords,
                    `line:${binding.stableLineId ?? binding.lineIndex}`,
                  ) ??
                  (held?.kind === "set" && typeof held.value === "string"
                    ? held.value
                    : null));
            return id ? parseEntityId("expense", id) : null;
          })(),
        })),
      ),
    },
  );
  const mapped = accepted.lines.every(
    (line) =>
      line.binding?.legacyExpenseId ||
      lineMatch.originalExpenses.has(line.lineIndex) ||
      scopeChoices.has(
        `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
      ),
  );
  // A merchant's revised capture that the bank proves replaces item lines this
  // scope generated. Re-extracting the same bytes, or any member line
  // decision, keeps the review.
  const ownLineIds = new Set(
    c.existing(expenseRecords).map((key) => c.recordId(expenseRecords, key)),
  );
  // A more precise source may replace this scope's own generated breakdown
  // when the existing lines still match the coarser source (including safe
  // null-to-known unit-price refinement on proven unpriced lines).
  const refinesBreakdown = complete.some(
    (row) =>
      authorityRank(row) < authorityRank(accepted) &&
      row.totalMinor === accepted.totalMinor &&
      // Replacing the adjustment or upgrading null unit prices must preserve
      // the goods or services purchased and never overwrite known prices.
      canRefineOrderPrincipals(row.lines, accepted.lines) &&
      row.lines.length === currentLines.length &&
      row.lines.every((line) =>
        currentLines.some(
          (recorded) =>
            recorded.id ===
              c.recordId(
                expenseRecords,
                `line:${line.binding?.stableLineId ?? line.lineIndex}`,
              ) &&
            recorded.cost === line.amountMinor &&
            recorded.lineKind === line.lineKind,
        ),
      ),
  );
  const provenRevision =
    ((provenComplete.length === 1 && provenComplete[0] === accepted) ||
      refinesBreakdown) &&
    !manualSeeds.length &&
    ![...scopeChoices.keys()].some((field) =>
      field.startsWith("line-record:"),
    ) &&
    currentLines.every(
      (row) =>
        ownLineIds.has(row.id) &&
        !holdsBookingDecision(c, recordSubject("expense", row.id)),
    ) &&
    !input.orders.some(
      ({ observation }) =>
        observation.id !== accepted.observation.id &&
        observation.checksum === accepted.observation.checksum,
    );
  let recordedItemization = false;
  if (lineMatch.decision.kind === "conflict" && !mapped && !provenRevision) {
    if (
      ownsLivePurchase &&
      !recordedLump &&
      !unlinkedSpending &&
      [...scopeChoices.keys()].every((field) =>
        accepted.lines.some(
          (line) =>
            field === `line:${line.binding?.stableLineId ?? line.lineIndex}`,
        ),
      ) &&
      accepted.lines.every((line) => {
        const choice = scopeChoices.get(
          `line:${line.binding?.stableLineId ?? line.lineIndex}`,
        );
        if (!choice) return true;
        const value = choice.value;
        return (
          choice.kind === "set" &&
          value &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          value.kind === "existing" &&
          typeof value.productId === "string" &&
          value.productId === line.productId
        );
      }) &&
      keepsRecordedInvoiceBreakdown(
        input,
        c,
        existingPurchase,
        accepted,
        ownOrders,
      )
    )
      return keepAcceptedManualGraph(input, c, manualSeeds);
    // Equal totals leave only which recorded line each source line is: an
    // agent maps them through the offered line-record decisions. Unequal
    // totals change what was spent, so the same mapping is a settlement
    // conflict held for a member.
    let recordedTotal: bigint | null = 0n;
    for (const row of currentLines)
      recordedTotal =
        recordedTotal === null || row.cost === null
          ? null
          : recordedTotal + row.cost;
    const sameTotal =
      accepted.totalMinor !== null &&
      recordedTotal !== null &&
      accepted.totalMinor === recordedTotal;
    // The only source restates the recorded priced items, so they stay as
    // recorded and settlement continues: it prints a total equal to their sum
    // and no item prices, or each of its priced lines is provably one recorded
    // line. A recorded aggregate, a second source or any line decision keeps
    // the mapping question.
    const product = (id: string | null) =>
      id ? c.reference("product", id) : null;
    recordedItemization =
      sameTotal &&
      ownOrders.length === 1 &&
      !!existingPurchase &&
      !recordedLump &&
      ![...scopeChoices.keys()].some(
        (field) =>
          field.startsWith("line:") || field.startsWith("line-record:"),
      ) &&
      (accepted.policy.unpricedItemization ||
        (!accepted.policy.unpriced &&
          restatesRecordedLines(
            accepted.lines.map((line) => ({
              ...line,
              productId: line.binding?.createProduct
                ? null
                : product(line.productId),
            })),
            currentLines.map((row) => ({
              ...row,
              productId: product(row.productId),
            })),
            accepted.date,
          )));
    // A missing tax line or a stale amount the member corrects is theirs to
    // answer; the source keeps its review question.
    const memberCorrection = memberCorrectsRecordedSpending(
      manualSeeds.map((seed) => ({ ...seed, table: seed.target.name })),
      currentLines.some((row) =>
        holdsBookingDecision(c, recordSubject("expense", row.id)),
      ),
    );
    if (!recordedItemization) {
      const question =
        "how the new source corresponds to recorded item spending";
      if (sameTotal)
        c.gap.evidence(question, "agent", {
          cause:
            "purchaseEvent.order.how-new-source-corresponds-recorded-item-spe",
        });
      else {
        const correspondence = lineRecordActions(
          `purchaseEvent:${input.key}`,
          accepted.lines.filter(
            (line) =>
              !line.binding?.legacyExpenseId &&
              !lineMatch.originalExpenses.has(line.lineIndex) &&
              !scopeChoices.has(
                `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
              ),
          ),
          currentLines,
        );
        if (correspondence.length > 0)
          c.gap.agent(question, {
            cause:
              "purchaseEvent.order.how-new-source-corresponds-recorded-item-spe",
            roster: "candidates",
            actions: correspondence,
          });
        else
          c.gap.evidence(question, "agent", {
            cause:
              "purchaseEvent.order.how-new-source-corresponds-recorded-item-spe",
          });
      }
      if (memberCorrection)
        return keepMemberCorrection(input, c, manualSeeds, write);
      c.disagree("new source itemization contradicts recorded spending", {
        asked: true,
      });
      return keepAcceptedManualGraph(input, c, manualSeeds);
    }
  }
  const usedLines = new Set<string>();
  const purchaseId = existingPurchase
    ? purchaseIdentity.id
    : publishHeader(true);
  if (unlinkedSpending) {
    c.gap.agent(
      "how this order corresponds to existing unlinked item spending",
      {
        cause:
          "purchaseEvent.order.how-order-corresponds-existing-unlinked-item",
      },
    );
    return keep(c);
  }
  const keptExpenses = new Set<string>();
  const keptAttributions = new Set<string>();
  const keptAllocations = new Set<string>();
  const allLines = [
    accepted,
    ...ownOrders.filter(
      (row) => row.refund && row.observation.id !== accepted.observation.id,
    ),
  ];
  const carriedAttributions =
    oldLump && !accepted.policy.unpriced && !hasReviewedAttributions
      ? replacementAttributions({
          allocations: input.lumpAttributions.filter(
            (row) => row.expenseId === oldLump.id && row.basis === "recorded",
          ),
          lines: accepted.lines,
        })
      : [];
  const retained: OrderSeed[] = [];
  if (recordedItemization)
    for (const [target, kept] of [
      [expenseRecords, keptExpenses],
      [attributionRecords, keptAttributions],
    ] as const)
      for (const key of c.existing(target)) {
        // A reviewed record decision still writes its own record below.
        if (
          seeds.some(
            (seed) =>
              seed.target === target &&
              seed.naturalKey === key &&
              !seed.baseline,
          )
        )
          continue;
        retainPurchaseValue(c, target, key);
        kept.add(key);
        retained.push(
          ...manualSeeds.filter(
            (seed) => seed.target === target && seed.naturalKey === key,
          ),
        );
      }
  if (
    accepted.policy.unpricedItemization &&
    accepted.totalMinor !== null &&
    !recordedItemization
  ) {
    const existingKey = oldLump
      ? ownKeyFor(c, expenseRecords, oldLump.id)
      : null;
    // Another event keeps its bank aggregate until a reviewed money change
    // transfers that responsibility; never create a second aggregate beside it.
    if (!oldLump || existingKey) {
      const key = existingKey ?? "order-total";
      const lumpName = oldLump?.name ?? candidate.merchant;
      write(expenseRecords, key, {
        purchaseId,
        name: lumpName,
        cost: accepted.totalMinor,
        date: accepted.date,
        lineKind: "principal",
        lineBasis: "allocation",
        economicRole: "vendor",
        costType: oldLump?.costType ?? "materials",
        future: oldLump?.future ?? false,
        productId: null,
        productQuantity: null,
        trade: oldLump?.trade ?? null,
        projectId: oldLump?.projectId ?? null,
        spendingCategoryId: oldLump?.spendingCategoryId ?? null,
        notes: oldLump?.notes ?? null,
        url: oldLump?.url ?? null,
        bookingTransactionCode:
          oldLump?.bookingTransactionCode ?? currentBank?.shortcode ?? null,
      });
      keptExpenses.add(key);
      if (fullCancellation && accepted.totalMinor !== 0n) {
        const cancelKey = `cancel:${key}`;
        write(expenseRecords, cancelKey, {
          purchaseId,
          name: `${lumpName} — cancelled`,
          cost: -accepted.totalMinor,
          date: fullCancellation.date ?? accepted.date,
          lineKind: "principal",
          lineBasis: "allocation",
          economicRole: "vendor",
          costType: oldLump?.costType ?? "materials",
          future: false,
          productId: null,
          productQuantity: null,
          trade: oldLump?.trade ?? null,
          projectId: oldLump?.projectId ?? null,
          spendingCategoryId: oldLump?.spendingCategoryId ?? null,
          notes: null,
          url: null,
          bookingTransactionCode: null,
        });
        keptExpenses.add(cancelKey);
      }
    }
  }
  if (fullCancellation && recordedItemization) {
    const owner = headerValue(
      "purchaserId",
      existingPurchase?.purchaserOverrideId ?? null,
    );
    for (const row of currentLines) {
      const ownKey = ownKeyFor(c, expenseRecords, row.id);
      if (!ownKey || ownKey.startsWith("cancel:")) continue;
      const offsetCost = row.cost !== null ? -row.cost : null;
      const offsetProductId =
        row.lineKind === "principal" ? (row.productId ?? null) : null;
      const offsetQuantity =
        offsetProductId &&
        row.productQuantity !== null &&
        row.productQuantity !== 0
          ? -row.productQuantity
          : null;
      if (
        (offsetCost !== null && offsetCost !== 0n) ||
        (offsetQuantity !== null && offsetQuantity !== 0)
      ) {
        const cancelKey = `cancel:${ownKey}`;
        const cancelExpenseId = write(expenseRecords, cancelKey, {
          name: `${row.name} — cancelled`,
          cost: offsetCost,
          date: fullCancellation.date ?? row.date ?? accepted.date,
          purchaseId,
          lineKind: row.lineKind,
          lineBasis: row.lineBasis,
          economicRole: "vendor",
          future: false,
          costType: row.costType,
          trade: row.trade,
          projectId: row.projectId,
          spendingCategoryId: row.spendingCategoryId,
          notes: null,
          productId: offsetProductId,
          productQuantity: offsetQuantity,
          url: null,
          bookingTransactionCode: null,
        });
        keptExpenses.add(cancelKey);
        if (typeof owner === "string" && !hasReviewedAttributions) {
          const cancelAttributionKey = `${cancelKey}:beneficiary`;
          write(attributionRecords, cancelAttributionKey, {
            expenseId: cancelExpenseId,
            role: "beneficiary",
            ledgerPartyId: owner,
            weight: 1,
          });
          keptAttributions.add(cancelAttributionKey);
        }
      }
    }
  }
  for (const order of recordedItemization ? [] : allLines)
    for (const line of order.lines) {
      const retainedLine = heldLineRecord(
        scopeChoices.get(
          `line-record:${line.binding?.stableLineId ?? line.lineIndex}`,
        ),
        line.amountMinor,
        (id) =>
          currentLines.find((row) => row.id === id) ??
          input.expenses.find((row) => row.id === id),
      );
      const exact =
        order.refund || retainedLine?.kind === "none"
          ? []
          : lineMatch
              .matchingExpenses(line, line.lineIndex)
              .filter((row) => !usedLines.has(row.id));
      // A revised line keeps the generated item it revises.
      const matches =
        exact.length || !provenRevision || order.refund
          ? exact
          : currentLines.filter(
              (row) =>
                !usedLines.has(row.id) &&
                row.lineKind === line.lineKind &&
                sameLineTitle(row.name, line.title),
            );
      const retainedId =
        retainedLine?.kind === "none"
          ? null
          : retainedLine?.kind === "set" &&
              typeof retainedLine.value === "string"
            ? retainedLine.value
            : (line.binding?.legacyExpenseId ?? null);
      if (
        !retainedId &&
        !lineMatch.originalExpenses.has(line.lineIndex) &&
        matches.length > 1
      ) {
        c.gap.agent("which recorded item is this order line", {
          cause: "purchaseEvent.order.which-recorded-item-order-line",
          roster: "candidates",
          actions: lineRecordActions(
            `purchaseEvent:${input.key}`,
            [line],
            matches.map((row) => ({
              id: row.id,
              name: "name" in row ? row.name : row.title,
              cost: "cost" in row ? row.cost : null,
            })),
          ),
        });
        c.disagree("multiple recorded items match this source line", {
          asked: true,
        });
        return keep(c);
      }
      const legacyExpenseId =
        retainedLine?.kind === "none"
          ? undefined
          : (retainedId ??
            lineMatch.originalExpenses.get(line.lineIndex) ??
            matches[0]?.id);
      if (legacyExpenseId && usedLines.has(legacyExpenseId)) {
        c.disagree("one recorded item cannot supply two source lines");
        return keep(c);
      }
      if (legacyExpenseId) usedLines.add(legacyExpenseId);
      const prior = input.expenses.find((row) => row.id === legacyExpenseId);
      const ownedExpenseKey = legacyExpenseId
        ? ownKeyFor(c, expenseRecords, legacyExpenseId)
        : undefined;
      const key = legacyExpenseId
        ? (ownedExpenseKey ?? `accepted:${legacyExpenseId}`)
        : `${order.refund ? `refund:${order.observation.id}:` : ""}line:${line.binding?.stableLineId ?? line.lineIndex}`;
      const resolution = scopeChoices.get(
        `line:${line.binding?.stableLineId ?? line.lineIndex}`,
      );
      const choice =
        resolution?.value &&
        typeof resolution.value === "object" &&
        !Array.isArray(resolution.value)
          ? resolution.value
          : null;
      const heldProduct = c
        .assignments(
          recordSubject(
            "expense",
            legacyExpenseId ?? c.identity(expenseRecords, key).id,
          ),
        )
        .get("productId");
      // A re-extracted capture renames its stable lines; the item this line
      // retains keeps the Product an `existing` answer for its earlier line
      // already reviewed, so a fresh request to create one is stale.
      const priorProductId = prior?.productId;
      const reviewedProduct =
        !!priorProductId &&
        [...scopeChoices].some(
          ([field, held]) =>
            field.startsWith("line:") &&
            !!held.value &&
            typeof held.value === "object" &&
            !Array.isArray(held.value) &&
            held.value.kind === "existing" &&
            typeof held.value.productId === "string" &&
            c.reference("product", held.value.productId) ===
              c.reference("product", priorProductId),
        );
      if (
        !reviewedProduct &&
        (choice?.kind === "new" || (!choice && line.binding?.createProduct))
      ) {
        // Only a visit that reaches this line asks; a held baseline must not
        // carry the question once an earlier branch answers for the order
        // (such as kept recorded lines after a re-extracted capture).
        c.gap.agent("the reviewed Product identity for this accepted item", {
          cause: "purchaseEvent.order.reviewed-product-identity-accepted-item",
          roster: "candidates",
        });
        return keep(c);
      }
      const productId = heldProduct
        ? heldProduct.kind === "set" && typeof heldProduct.value === "string"
          ? c.reference("product", heldProduct.value)
          : null
        : choice?.kind === "existing" && typeof choice.productId === "string"
          ? c.reference("product", choice.productId)
          : choice?.kind === "expense_only"
            ? null
            : (line.productId ?? prior?.productId ?? null);
      if (
        legacyExpenseId &&
        (!ownedExpenseKey || ownedExpenseKey.startsWith("accepted:"))
      ) {
        if (
          c.decision("rejection", recordSubject("expense", legacyExpenseId))
            ?.kind === "reject"
        ) {
          if (ownedExpenseKey) c.retire(expenseRecords, key, "keep");
          keptExpenses.add(key);
          continue;
        }
        if (
          !prior ||
          prior.purchaseId !== purchaseId ||
          (!order.policy.unpriced && prior.cost !== line.amountMinor) ||
          prior.productId !== productId
        ) {
          c.gap.agent(
            "the reviewed correspondence to the independently recorded item",
            {
              cause:
                "purchaseEvent.order.reviewed-correspondence-independently-record",
            },
          );
          c.disagree(
            "an independently owned item must be updated by its own reviewed decisions",
            { asked: true },
          );
          return keep(c);
        }
        // The original event remains the sole writer. This order retains a
        // reference, as bank occurrences do for accepted transactions.
        c.attach(expenseRecords, key, legacyExpenseId);
        if (ownedExpenseKey) c.retire(expenseRecords, key, "keep");
        keptExpenses.add(key);
        continue;
      }
      const carried = oldLump
        ? replacementLineFields({
            aggregate: acceptedLump!,
            title: line.title,
            seller: line.seller,
            costMinor: line.amountMinor,
            lineKind: line.lineKind,
          })
        : null;
      const previousDecisions = oldLump
        ? c.assignments(recordSubject("expense", oldLump.id))
        : new Map();
      const provenance: Record<string, string> = resolution
        ? { productId: resolution.id, productQuantity: resolution.id }
        : {};
      for (const field of [
        "spendingCategoryId",
        "projectId",
        "trade",
        "costType",
        "notes",
      ]) {
        const held = previousDecisions.get(field);
        if (held) provenance[field] = held.id;
      }
      const linkedProductId = lumpChoices.get("productId")?.value ?? productId;
      const quantityPrior =
        prior ??
        input.expenses.find(
          (row) => row.id === c.recordId(expenseRecords, key),
        );
      const sourceProduct =
        typeof linkedProductId === "string"
          ? c.reference("product", linkedProductId)
          : null;
      const storedProduct = quantityPrior?.productId
        ? c.reference("product", quantityPrior.productId)
        : null;
      // Old receipt quantities do not reopen a stock value accepted afterwards.
      const keepsAcceptedQuantity =
        quantityPrior?.productQuantity === null &&
        quantityPrior.lineBasis === "item_line" &&
        quantityPrior.cost === line.amountMinor &&
        quantityPrior.purchaseId === purchaseId &&
        c.recordId(expenseRecords, key) === quantityPrior.id &&
        sourceProduct &&
        sourceProduct === storedProduct &&
        !order.refund &&
        manualSeeds.some(
          (seed) =>
            seed.target === expenseRecords &&
            seed.naturalKey === key &&
            seed.baseline &&
            seed.values.productQuantity === null &&
            input.manuals.some(
              (row) =>
                row.id === seed.fact &&
                order.observation.createdAt <= row.createdAt,
            ),
        );
      const carriedQuantity =
        quantityPrior && sourceProduct && sourceProduct === storedProduct
          ? quantityPrior.productQuantity
          : (prior?.productQuantity ?? (order.policy.unpriced ? null : 1));
      const lineName =
        prior && sameLineTitle(prior.name, line.title)
          ? prior.name
          : line.title;
      const lineCost = order.policy.unpriced
        ? (prior?.cost ?? null)
        : line.amountMinor;
      const lineCostType =
        line.costType ??
        prior?.costType ??
        carried?.costType ??
        (line.lineKind === "principal" && choice?.kind !== "expense_only"
          ? "materials"
          : "services");
      const lineTrade = prior?.trade ?? carried?.trade ?? null;
      const lineProjectId =
        line.lineKind === "principal"
          ? (prior?.projectId ?? carried?.projectId ?? null)
          : null;
      const lineSpendingCategoryId =
        line.lineKind === "principal"
          ? (prior?.spendingCategoryId ??
            (previousDecisions.has("spendingCategoryId") || !linkedProductId
              ? carried?.spendingCategoryId
              : null) ??
            null)
          : null;
      const lineProductQuantity =
        !keepsAcceptedQuantity && (productId || lumpChoices.has("productId"))
          ? (line.quantity ?? carriedQuantity)
          : null;
      const expenseId = write(
        expenseRecords,
        key,
        {
          name: lineName,
          cost: lineCost,
          date: order.date,
          purchaseId,
          lineKind: line.lineKind,
          lineBasis: "item_line",
          economicRole: "vendor",
          future: false,
          costType: lineCostType,
          trade: lineTrade,
          projectId: lineProjectId,
          spendingCategoryId: lineSpendingCategoryId,
          notes: prior?.notes ?? carried?.notes ?? null,
          productId: linkedProductId,
          productQuantity: lineProductQuantity,
          ...(order.sourceCurrency !== null
            ? {
                sourceCurrency: order.sourceCurrency,
                sourceCostMinor: line.sourceCostMinor,
              }
            : {}),
          url: line.productUrl ?? prior?.url ?? null,
          bookingTransactionCode:
            prior?.bookingTransactionCode ??
            oldLump?.bookingTransactionCode ??
            null,
        },
        provenance,
      );
      keptExpenses.add(key);
      let cancelExpenseId: string | null = null;
      const cancelKey = `cancel:${key}`;
      if (fullCancellation && !order.refund) {
        const offsetCost = lineCost !== null ? -lineCost : null;
        const offsetProductId =
          line.lineKind === "principal" ? linkedProductId : null;
        const offsetQuantity =
          offsetProductId &&
          lineProductQuantity !== null &&
          lineProductQuantity !== 0
            ? -lineProductQuantity
            : null;
        if (
          (offsetCost !== null && offsetCost !== 0n) ||
          (offsetQuantity !== null && offsetQuantity !== 0)
        ) {
          cancelExpenseId = write(expenseRecords, cancelKey, {
            name: `${lineName} — cancelled`,
            cost: offsetCost,
            date: fullCancellation.date ?? order.date,
            purchaseId,
            lineKind: line.lineKind,
            lineBasis: "item_line",
            economicRole: "vendor",
            future: false,
            costType: lineCostType,
            trade: lineTrade,
            projectId: lineProjectId,
            spendingCategoryId: lineSpendingCategoryId,
            notes: null,
            productId: offsetProductId,
            productQuantity: offsetQuantity,
            ...(order.sourceCurrency !== null &&
            line.sourceCostMinor !== null &&
            line.sourceCostMinor !== 0
              ? {
                  sourceCurrency: order.sourceCurrency,
                  sourceCostMinor: -line.sourceCostMinor,
                }
              : {}),
            url: null,
            bookingTransactionCode: null,
          });
          keptExpenses.add(cancelKey);
        }
      }
      for (const share of input.attributions.filter(
        (row) => row.expenseId === prior?.id && !row.deletedAt,
      )) {
        const attributionKey = ownKeyFor(c, attributionRecords, share.id);
        if (attributionKey) {
          write(attributionRecords, attributionKey, {
            expenseId,
            role: share.role,
            ledgerPartyId: share.ledgerPartyId,
            weight: share.weight,
          });
          keptAttributions.add(attributionKey);
        }
      }
      for (const share of carriedAttributions.filter(
        (row) => !order.refund && row.lineIndex === line.lineIndex,
      )) {
        const attributionKey = `${key}:${share.role}:${share.partyCode}`;
        write(attributionRecords, attributionKey, {
          expenseId,
          role: share.role,
          ledgerPartyId: share.partyId,
          weight: Number(share.weightMinor),
        });
        keptAttributions.add(attributionKey);
      }
      const owner = headerValue(
        "purchaserId",
        existingPurchase?.purchaserOverrideId ?? null,
      );
      if (
        typeof owner === "string" &&
        (!hasReviewedAttributions || order.refund) &&
        !input.attributions.some(
          (share) =>
            share.expenseId === prior?.id &&
            !share.deletedAt &&
            share.role === "beneficiary",
        ) &&
        !carriedAttributions.some((row) => row.role === "beneficiary")
      ) {
        const attributionKey = `${key}:beneficiary`;
        write(attributionRecords, attributionKey, {
          expenseId,
          role: "beneficiary",
          ledgerPartyId: owner,
          weight: 1,
        });
        keptAttributions.add(attributionKey);
        if (cancelExpenseId) {
          const cancelAttributionKey = `${cancelKey}:beneficiary`;
          write(attributionRecords, cancelAttributionKey, {
            expenseId: cancelExpenseId,
            role: "beneficiary",
            ledgerPartyId: owner,
            weight: 1,
          });
          keptAttributions.add(cancelAttributionKey);
        }
      }
    }
  const payments = input.payments.filter((row) =>
    ownOrders.some((order) => paymentBelongsToOrder(row, order.observation)),
  );
  const claimsByBankEvent = new Map<string, Map<string, OrderHead>>();
  // Multiple captures of the same order can corroborate one bank movement.
  const ordersClaimingPayment = (eventKey: string) => {
    const known = claimsByBankEvent.get(eventKey);
    if (known) return known;
    const orders = new Map<string, OrderHead>();
    for (const order of sourceHeads) {
      if (
        input.payments.some(
          (row) =>
            paymentBelongsToOrder(row, order.observation) &&
            bindings.some(
              (link) =>
                link.fact.kind === "retainedPayment" &&
                link.fact.id === row.id &&
                link.eventKey === eventKey,
            ),
        )
      )
        orders.set(orderEventKey(order.observation), order);
    }
    claimsByBankEvent.set(eventKey, orders);
    return orders;
  };
  const matched = new Map<string, bigint>();
  for (const payment of payments) {
    const binding =
      bindings.find(
        (row) =>
          row.fact.kind === "retainedPayment" &&
          row.fact.id === payment.id &&
          row.basis === "decision",
      ) ??
      bindings.find(
        (row) =>
          row.fact.kind === "retainedPayment" && row.fact.id === payment.id,
      );
    if (!binding?.eventKey.startsWith("bank:")) continue;
    const transactionId = binding.eventKey.slice(5);
    const transaction = input.transactions.find(
      (row) => row.id === transactionId && !row.deletedAt,
    );
    if (!transaction) continue;
    const orders = ordersClaimingPayment(binding.eventKey);
    const combined = orders.size > 1;
    const amount = combined
      ? (ownOrders.find((row) =>
          paymentBelongsToOrder(payment, row.observation),
        )?.totalMinor ?? payment.amountMinor)
      : payment.amountMinor;
    if (
      combined &&
      [...orders.values()].reduce(
        (sum, row) => sum + (row.totalMinor ?? 0n),
        0n,
      ) !== transaction.amount
    ) {
      c.disagree(
        "the combined order payment no longer conserves its bank charge",
      );
      return c.done();
    }
    matched.set(transactionId, amount);
    // A separate payment scope proves the same whole movement and the
    // existing allocation still settles it to our live Purchase.
    if (
      ownsLivePurchase &&
      !combined &&
      amount === transaction.amount &&
      bindings.some(
        (proof) =>
          proof.fact.kind === "retainedPayment" &&
          proof.fact.id === payment.id &&
          proof.eventKey === binding.eventKey &&
          proof.basis === "proven" &&
          proof.scope.kind === "purchaseEvent" &&
          proof.scope.key.startsWith("payment:"),
      ) &&
      input.allocations.some(
        (row) =>
          !row.deletedAt &&
          row.purchaseId === purchaseId &&
          row.transactionId === transactionId &&
          row.amountMinor === amount,
      )
    )
      c.keepBaselineBinding(binding.fact, binding.eventKey);
  }
  for (const seed of manualAllocations) {
    const id = seed.values.transactionId;
    const transaction = input.transactions.find(
      (row) => row.id === id && !row.deletedAt,
    );
    const other = input.allocations.filter(
      (row) =>
        !row.deletedAt &&
        row.transactionId === id &&
        row.purchaseId !== purchaseId,
    );
    const own = manualAllocations
      .filter((row) => row.values.transactionId === id)
      .map((row) => ({
        purchaseId: String(row.values.purchaseId),
        amountMinor: BigInt(String(row.values.amountMinor)),
      }));
    if (
      !transaction ||
      allocationSetViolation({
        transactionAmountMinor: transaction.amount,
        kind: transaction.kind,
        next: [...other, ...own],
      })
    ) {
      c.disagree(
        "the recorded allocation split must conserve its bank movement",
      );
      return keep(c);
    }
  }
  const ownedHere = (id: string) => !!ownKeyFor(c, allocationRecords, id);
  const recordedAllocations = input.allocations.filter(
    (row) =>
      !row.deletedAt &&
      row.purchaseId === purchaseId &&
      !refundLegElsewhere(row, input.transactions, ownedHere(row.id)),
  );
  const [settlement] = recordedAllocations;
  const statementChargeKey =
    settlement &&
    recordedAllocations.length === 1 &&
    !matched.size &&
    !manualAllocations.length &&
    ownsLivePurchase &&
    !candidate.payments.length &&
    currentBank &&
    settlement.transactionId === currentBank.id &&
    currentBank.kind === "purchase" &&
    currentBank.status === "posted" &&
    currentBank.ledgerTransferId === null &&
    currentBank.amount === settlement.amountMinor &&
    accepted.totalMinor === settlement.amountMinor &&
    (!existingPurchase?.vendorId ||
      existingPurchase.vendorId === orderVendor) &&
    c.decision(
      "identity",
      orderEventKey(accepted.observation),
      recordSubject("financialTransaction", currentBank.id),
    )?.kind === "same"
      ? ownKeyFor(c, allocationRecords, settlement.id)
      : undefined;
  if (
    unexplainedSettlements({
      purchaseId,
      allocations: input.allocations,
      transactions: input.transactions,
      explained: new Set([
        ...matched.keys(),
        ...manualAllocations.map((seed) => String(seed.values.transactionId)),
      ]),
      adoptedId: statementChargeKey ? settlement?.id : undefined,
      ownedHere,
      orderTotalMinor: accepted.totalMinor,
    }).length
  ) {
    c.disagree("current payment evidence does not explain recorded settlement");
    return keep(c);
  }
  if (statementChargeKey && settlement) {
    write(allocationRecords, statementChargeKey, {
      transactionId: settlement.transactionId,
      purchaseId: settlement.purchaseId,
      amountMinor: settlement.amountMinor,
      confirmsMerchant: settlement.confirmsMerchant,
    });
    keptAllocations.add(statementChargeKey);
  }
  for (const [transactionId, amountMinor] of matched) {
    if (
      manualAllocations.some(
        (seed) => seed.values.transactionId === transactionId,
      )
    )
      continue;
    const transaction = input.transactions.find(
      (row) => row.id === transactionId,
    )!;
    const orders = ordersClaimingPayment(paymentBankEventKey(transactionId));
    const slices = [...orders].map(([orderKey, row]) => ({
      purchaseId: orderKey,
      amountMinor:
        orders.size > 1 ? (row.totalMinor ?? 0n) : transaction.amount,
    }));
    const violation = allocationSetViolation({
      transactionAmountMinor: transaction.amount,
      kind: transaction.kind,
      next: slices,
    });
    if (violation) {
      c.disagree(violation);
      return keep(c);
    }
    const saved = input.allocations.find(
      (row) =>
        !row.deletedAt &&
        row.purchaseId === purchaseId &&
        row.transactionId === transactionId,
    );
    const ownedKey = saved && ownKeyFor(c, allocationRecords, saved.id);
    // The charge's own scope may have booked it to this Purchase before the
    // order's payment matched it. That scope keeps its records while an
    // order claims the charge, so its row already settles the pair: a second
    // row for the same charge and Purchase would only collide with it.
    if (saved && !ownedKey) {
      if (saved.amountMinor !== amountMinor) {
        c.disagree(
          "another booking settles the matched charge at a different amount",
        );
        return keep(c);
      }
      continue;
    }
    const key = ownedKey ?? `allocation:${transactionId}`;
    write(allocationRecords, key, {
      transactionId,
      purchaseId,
      amountMinor,
      confirmsMerchant: true,
    });
    keptAllocations.add(key);
  }
  const isSupersededLumpSeed = (seed: OrderSeed) => {
    if (seed.target !== expenseRecords || keptExpenses.has(seed.naturalKey))
      return false;
    const id = c.recordId(expenseRecords, seed.naturalKey);
    if (oldLump && id === oldLump.id) return true;
    return (
      keptExpenses.size > 0 &&
      seed.values.lineBasis === "allocation" &&
      seed.values.economicRole !== "reimbursement"
    );
  };
  const supersededLumpIds = new Set<string>();
  const oldLumpKey = oldLump ? ownKeyFor(c, expenseRecords, oldLump.id) : null;
  if (oldLump && (!oldLumpKey || !keptExpenses.has(oldLumpKey)))
    supersededLumpIds.add(oldLump.id);
  for (const seed of seeds) {
    if (!isSupersededLumpSeed(seed)) continue;
    const id = c.recordId(expenseRecords, seed.naturalKey);
    if (id) supersededLumpIds.add(id);
    if (seed.baseline && seed.naturalKey.startsWith("legacy:"))
      supersededLumpIds.add(seed.naturalKey.slice("legacy:".length));
  }
  for (const seed of seeds) {
    const kept =
      seed.target === expenseRecords
        ? keptExpenses
        : seed.target === allocationRecords
          ? keptAllocations
          : seed.target === attributionRecords
            ? keptAttributions
            : null;
    if (!kept || kept.has(seed.naturalKey)) continue;
    if (isSupersededLumpSeed(seed)) continue;
    if (
      seed.target === attributionRecords &&
      typeof seed.values.expenseId === "string" &&
      supersededLumpIds.has(seed.values.expenseId)
    )
      continue;
    write(seed.target, seed.naturalKey, seed.values);
    kept.add(seed.naturalKey);
  }
  for (const [target, keys] of [
    [expenseRecords, keptExpenses],
    [allocationRecords, keptAllocations],
    [attributionRecords, keptAttributions],
  ] as const)
    for (const key of c.existing(target))
      if (!keys.has(key)) c.retire(target, key, "remove");
  for (const key of c.existing(bookingVendors))
    c.retire(bookingVendors, key, "keep");
  if (existingPurchase) publishHeader(true);
  const [plannedSettlement] = manualAllocations;
  const hasRecordedCharge =
    Boolean(statementChargeKey) ||
    (recordedAllocations.length === 1 &&
      manualAllocations.length === 1 &&
      plannedSettlement &&
      settlement?.amountMinor === accepted.totalMinor &&
      c.recordId(allocationRecords, plannedSettlement.naturalKey) ===
        settlement.id &&
      plannedSettlement.values.purchaseId === settlement.purchaseId &&
      plannedSettlement.values.transactionId === settlement.transactionId &&
      plannedSettlement.values.amountMinor === settlement.amountMinor &&
      input.transactions.some(
        (row) =>
          row.id === settlement.transactionId &&
          !row.deletedAt &&
          row.kind === "purchase" &&
          row.status === "posted" &&
          row.ledgerTransferId === null &&
          row.amount === settlement.amountMinor,
      ));
  if (!fullCancellation && !matched.size && !hasRecordedCharge)
    c.gap.evidence("the bank charge", sourceActor("the bank"), {
      cause: "purchaseEvent.order.bank-charge",
    });
  if (manualSeeds.length)
    keepUnchangedManualOrderBindings(input, c, manualSeeds);
  if (retained.length) keepAcceptedManualBindings(input, c, retained);
  return c.done();
}

/**
 * Same-or-distinct actions for Purchase pairs; one pair keeps the short
 * labels, several name each Purchase.
 */
function purchasePairActions(
  subject: string,
  rows: readonly { id: string; shortcode: string | null }[],
  only?: "distinct",
): [KernelGapAction, ...KernelGapAction[]] {
  const named = rows.length > 1;
  const [first, ...rest] = rows.flatMap((row) => {
    const field = recordSubject("purchase", row.id);
    const suffix = named ? `: ${row.shortcode ?? row.id}` : "";
    const distinct: KernelGapAction = {
      channel: "identity",
      kind: "distinct",
      subject,
      field,
      label: `Different purchases${suffix}`,
    };
    return only
      ? [distinct]
      : [
          {
            channel: "identity",
            kind: "same",
            subject,
            field,
            label: `Same purchase${suffix}`,
          } satisfies KernelGapAction,
          distinct,
        ];
  });
  return [first!, ...rest];
}

/** Source lines one line-record question offers, before the roster is trimmed. */
const LINE_RECORD_ACTION_LIMIT = 40;

type LineRecordSourceLine = {
  lineIndex: number;
  title: string;
  amountMinor: bigint | null;
  binding?: { stableLineId?: string | null } | null;
};

type LineRecordRecordedLine = {
  id: string;
  name: string;
  cost: bigint | null;
};

/**
 * The `line-record:` answers for unmapped source lines: each line is one of
 * the recorded items (equal amounts first) or new spending. The reconciler
 * reads these assignments on its own `purchaseEvent:` subject, so an answer
 * through `machinery.decide` reruns it with the mapping in force.
 */
export function lineRecordActions(
  subject: string,
  lines: readonly LineRecordSourceLine[],
  recorded: readonly LineRecordRecordedLine[],
): KernelGapAction[] {
  const actions: KernelGapAction[] = [];
  const named = recorded.length > 1;
  for (const line of lines) {
    const field = `line-record:${line.binding?.stableLineId ?? line.lineIndex}`;
    const title = line.title.trim() || `Line ${line.lineIndex + 1}`;
    const ranked = [...recorded].sort(
      (a, b) =>
        Number(b.cost !== null && b.cost === line.amountMinor) -
        Number(a.cost !== null && a.cost === line.amountMinor),
    );
    const room = Math.max(LINE_RECORD_ACTION_LIMIT - actions.length - 1, 0);
    for (const row of ranked.slice(0, room))
      actions.push({
        channel: "assignment",
        kind: "set",
        subject,
        field,
        value: row.id,
        label: `"${title}" is the recorded "${row.name}"${named ? ` (${recorded.indexOf(row) + 1})` : ""}`,
      });
    if (actions.length >= LINE_RECORD_ACTION_LIMIT) break;
    actions.push({
      channel: "assignment",
      kind: "none",
      subject,
      field,
      label: `"${title}" is new spending`,
    });
  }
  return actions;
}
