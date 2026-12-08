import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import { financialAccountIdentityKind } from "@cubby/schemas/financial-account-fields";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction";
import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
} from "@cubby/schemas/kernel/stage";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import { statementMerchantKey } from "@cubby/schemas/statement-answers";
import { moneyToMinor } from "@cubby/shared";
import { inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { canonicalUuids, uuidArrayParam } from "~/server/db/helpers/query";
import { requestedRows } from "~/server/db/helpers/requested";
import { decision, manualEntry, recordKey } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import {
  email,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchasePaymentEvidence,
  orderMailEvent,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { originalEvents } from "~/server/domains/email/repo/email-read-indexes";
import {
  financialAccountPurchaser,
  soleCardAccess,
} from "~/server/domains/financial-account/policy/purchaser";
import { soleCardAccessSql } from "~/server/domains/financial-account/repo/purchaser";
import { allocationSetViolation } from "~/server/domains/financial-transaction/policy/allocation-set";
import { paymentAmountKey } from "~/server/domains/financial-transaction/policy/payment-amount-key";
import { opposesSettlementDirection } from "~/server/domains/financial-transaction/policy/settlement-direction";
import {
  POSTING_WINDOW_DAYS,
  withinPostingInstantWindow,
} from "~/server/domains/financial-transaction/policy/settlement-window";
import {
  amountPayments,
  orderPayments,
  purchasePayments,
  transactionAmounts,
  transactionAllocations,
  vendorMerchants,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { combinedChargeAllocations } from "~/server/domains/purchase-money/policy/combined-charge";
import { supersededByCancellation } from "~/server/domains/purchase-money/policy/order-cancellation";
import {
  normalizeOrderKey,
  ORDER_ID_REUSE_DAYS,
} from "~/server/domains/purchase-money/policy/order-identity";
import {
  paymentBankEventKey,
  createOrderPaymentMatcher,
  reviewedOrderHead,
  orderSourceHeadField,
} from "~/server/domains/purchase-money/policy/payment-keys";
import {
  completePaymentMatches,
  matchesPaymentCharge,
  orderProofGaps,
  type ChargeMatchRead,
  type OrderProofDependency,
} from "~/server/domains/purchase-money/policy/payment-match";
import {
  anchorPayments,
  normalizePaymentSet,
} from "~/server/domains/purchase-money/policy/retained-payments";
import {
  orderEvidence,
  orderClaimPurchaseKey,
  orderEventKey,
  orderPaymentKeys,
  retainedPaymentEvidence,
  withOrderVendors,
} from "~/server/domains/purchase-money/repo/order-evidence";
import {
  decisionKey,
  defineReadIndex,
  ownerKey,
  effectiveBindings,
  recordSubject,
  rowKey,
  scopeOwnerKey,
  source,
  type Binding,
  type Pure,
  type Reconciler,
  type ScopeReads,
} from "~/server/kernel/declare";
import { entityShortcodes } from "~/server/kernel/identity-keys";

export const PAYMENT_REVIEW_QUESTIONS = {
  chargeChoice: "which bank charge pays this order",
  ownerChoice: "which order owns this payment",
  evidenceConflict:
    "how the conflicting source payment evidence corresponds to recorded money",
} as const;

type Order = typeof sourceOrderObservation.$inferSelect & {
  orderVendorId?: string;
};
type Payment = typeof purchasePaymentEvidence.$inferSelect;
type Movement = typeof financialTransaction.$inferSelect;
export type PaymentMatchInput = {
  key: string;
  records: (typeof recordKey.$inferSelect)[];
  orders: Order[];
  payments: Payment[];
  transactions: Movement[];
  accounts: (typeof financialAccount.$inferSelect)[];
  parties: (typeof ledgerParty.$inferSelect)[];
  vendors: (typeof vendor.$inferSelect)[];
  manuals: (typeof manualEntry.$inferSelect)[];
  recordDecisions: (typeof decision.$inferSelect)[];
  recordedAllocations: (typeof financialTransactionAllocation.$inferSelect)[];
  bindings: Binding[];
  emailPurchaseChoices: ReadonlyMap<string, string>;
  totals: Map<string, bigint | null>;
  /** Each Order's payment set, in `payments` order. */
  paymentsByOrder: ReadonlyMap<string, Payment[]>;
  /** Live Vendor ids by normalized name or alias. */
  vendorsByMerchant: ReadonlyMap<string, ReadonlySet<string>>;
  /** Each fact's effective binding, by fact kind and id. */
  effectiveBindings: ReadonlyMap<string, Binding>;
  /**
   * The purchaser of each order event whose import bound a live Vendor
   * Account: that account's member. Other events' purchaser is the source's
   * own party.
   */
  purchasers: ReadonlyMap<string, string>;
};

/** One payment scope's connected Orders and payments, followed through its own reads. */
type PaymentClosure = {
  key: string;
  scoped: ScopeReads;
  visited: Set<string>;
  pending: string[];
  orders: Order[];
  payments: Payment[];
};

const newerOrder = (candidate: Order, existing: Order) =>
  candidate.createdAt > existing.createdAt ||
  (candidate.createdAt.getTime() === existing.createdAt.getTime() &&
    candidate.id > existing.id);

/** One accepted head per original; later raw retrievals cannot change these facts. */
export function acceptedOrderHeads(orders: readonly Order[], c: Pure) {
  const heads = new Map<string, Order>();
  for (const row of orders) {
    const identity = `${orderEventKey(row)}\0${row.ledgerPartyId}\0${row.sourceKind}\0${row.sourceExternalKey || row.sourceClaimId}`;
    const current = heads.get(identity);
    if (!current || newerOrder(row, current)) heads.set(identity, row);
  }
  const selected = [...heads.values()];
  const byId = new Map(selected.map((row) => [row.id, row]));
  return selected.filter((row) => {
    const choice = c.decision(
      "assignment",
      orderEventKey(row),
      orderSourceHeadField(row),
    );
    if (choice?.kind !== "set") return true;
    const parsed = reviewedOrderHead.safeParse(choice.value);
    if (!parsed.success || !parsed.data.supersedes.includes(row.id))
      return true;
    const replacement = byId.get(parsed.data.observationId);
    return (
      !replacement ||
      orderEventKey(replacement) !== orderEventKey(row) ||
      replacement.sourceKind !== row.sourceKind ||
      !(row.sourceClaimId
        ? replacement.sourceClaimId === row.sourceClaimId
        : replacement.sourceExternalKey === row.sourceExternalKey)
    );
  });
}

/**
 * A merchant cancellation may reprint the original payment; it proves no
 * charge and never revises one. The order scope reads it by event key. A
 * capture it restates stops planning while another capture stands.
 */
function plannedHeads(
  orders: readonly Order[],
  c: Pure,
  identity: (order: Order) => string,
) {
  const accepted = acceptedOrderHeads(orders, c);
  const cancelled = (head: Order) =>
    head.extraction.candidate?.sourceEvent === "cancelled";
  const superseded = new Set<Order>();
  for (const event of new Set(accepted.map(identity))) {
    const same = accepted.filter((head) => identity(head) === event);
    for (const head of supersededByCancellation(
      same.filter((head) => !cancelled(head)),
      same.filter(cancelled),
    ))
      superseded.add(head);
  }
  return accepted.filter((head) => !cancelled(head) && !superseded.has(head));
}

type PaymentsFor = (order: Order) => Payment[];
const paymentAmount = (key: string) =>
  /^payment:amount:USD:(-?\d+)$/u.exec(key)?.[1];

function orderPaymentRoutes(
  heads: readonly Order[],
  bindings: readonly Binding[],
) {
  const keysByEvent = new Map<string, Set<string>>();
  for (const head of heads) {
    const event = orderEventKey(head);
    const keys = keysByEvent.get(event) ?? new Set<string>();
    for (const key of orderPaymentKeys(head)) keys.add(key);
    keysByEvent.set(event, keys);
  }
  const provenOwners = new Map(
    bindings
      .filter(
        (binding) =>
          binding.fact.kind === orderEvidence.kind &&
          binding.basis === "proven" &&
          binding.scope.kind === "purchaseEvent",
      )
      .map((binding) => [binding.fact.id, binding.scope.key]),
  );
  return { keysByEvent, provenOwners };
}

function planPaymentRoutes(
  key: string,
  heads: readonly Order[],
  paymentsFor: PaymentsFor,
  eventKeys: ReadonlySet<string> | undefined,
  provenOwners: ReadonlyMap<string, string>,
  c: Pure,
) {
  const retainedKeys = new Set(
    heads.flatMap((head) =>
      paymentsFor(head).map((row) => paymentAmountKey(row.amountMinor)),
    ),
  );
  if (!eventKeys?.has(key) && !retainedKeys.has(key)) return;
  const paymentKeys = [...new Set(heads.flatMap(orderPaymentKeys))].sort();
  const amountKeys = paymentKeys.filter((route) =>
    route.startsWith("payment:amount:"),
  );
  const amountScope = key.startsWith("payment:amount:");
  if (!amountScope) {
    for (const route of new Set([...amountKeys, ...retainedKeys]))
      c.emit({ kind: "purchaseEvent", key: route });
    if (
      amountKeys.length &&
      !heads.some((head) => provenOwners.get(head.id) === key)
    )
      return;
  }
  return {
    paymentKeys,
    amountKeys,
    publishesReview:
      amountScope || (amountKeys.length === 0 && retainedKeys.size === 0),
  };
}

function orderBindingFallback(
  paymentKeys: readonly string[],
  amountKeys: readonly string[],
  retainedPayments: readonly { amountMinor: bigint }[],
) {
  const retainedAmount = retainedPayments[0]?.amountMinor;
  const retainedKey =
    retainedAmount === undefined ? undefined : paymentAmountKey(retainedAmount);
  return retainedKey && paymentKeys.includes(retainedKey)
    ? retainedKey
    : (amountKeys[0] ?? paymentKeys[0]);
}

function chosenOrderScope(input: PaymentMatchInput, order: Order, c: Pure) {
  const event = orderEventKey(order);
  const linked = c.decision("assignment", event, "purchaseId");
  const choice = linked
    ? linked.kind === "set" && typeof linked.value === "string"
      ? linked.value
      : undefined
    : input.emailPurchaseChoices.get(order.id);
  const chosenId = choice ? c.reference("purchase", choice) : order.purchaseId;
  // A cross-scope merge leaves the absorbed scope's key pointing at the
  // survivor's id: the live owner wins, independent of row order.
  const owners = input.records.filter(
    (record) =>
      record.entity === "purchase" &&
      record.entityId === chosenId &&
      record.scopeKind === "purchaseEvent",
  );
  const live = owners.filter(
    (record) => !record.mergedAt && !record.rejectedAt,
  );
  return (live.length ? live : owners)
    .map((record) => record.scopeKey)
    .sort()[0];
}

const emailEventLink = z.object({
  eventId: z.string(),
  decision: z.enum(["linked", "dismissed"]),
  active: z.boolean().optional(),
});

const allocationTransaction = z.object({
  table: z.literal("FinancialTransactionAllocation"),
  values: z.object({ transactionId: z.string() }),
});
const allocationTransactionOf = (value: unknown) => {
  const parsed = allocationTransaction.safeParse(value);
  return parsed.success ? [parsed.data.values.transactionId] : [];
};
/**
 * Member allocations naming a transaction. Both tables are insert-only, so a
 * row never moves between memberships. Match
 * `ManualEntry_allocation_transaction_idx` and
 * `Decision_allocation_transaction_idx`.
 */
const manualAllocations = defineReadIndex(manualEntry, {
  name: "manualAllocation.transaction",
  values: (row) => allocationTransactionOf(row.payload),
  where: (values) =>
    sql`${manualEntry.payload}#>>'{table}' = 'FinancialTransactionAllocation'
      AND ${manualEntry.payload}->'values'->>'transactionId' = ANY(${textArrayParam(values)})`,
});
const decidedAllocations = defineReadIndex(decision, {
  name: "decisionAllocation.transaction",
  values: (row) =>
    row.channel === decisionChannel.enum.assignment
      ? allocationTransactionOf(row.value)
      : [],
  where: (values) =>
    sql`${decision.value}#>>'{table}' = 'FinancialTransactionAllocation'
      AND ${decision.channel} = ${decisionChannel.enum.assignment}
      AND ${decision.value}->'values'->>'transactionId' = ANY(${textArrayParam(values)})`,
});

const factIndexKey = (kind: string, id: string) => `${kind}\u0000${id}`;
const bindingFor = (input: PaymentMatchInput, kind: string, id: string) =>
  input.effectiveBindings.get(factIndexKey(kind, id));

/** A contested printed ID leaves payment routing to the reviewed occurrence. */
function routedOrderHeads(input: PaymentMatchInput, c: Pure) {
  const orderGroups = new Map<string, Order[]>();
  for (const order of input.orders) {
    const key = orderEventKey(order);
    const group = orderGroups.get(key);
    if (group) group.push(order);
    else orderGroups.set(key, [order]);
  }
  const boundEvent = (order: Order) => {
    const binding = bindingFor(input, orderEvidence.kind, order.id);
    return binding?.basis === "baseline"
      ? binding.scope.key
      : binding?.eventKey;
  };
  const disputed = new Set(
    [...orderGroups].flatMap(([key, group]) => {
      if (!key.startsWith("order:vendor:")) return [];
      const days = group.flatMap((row) => {
        const day = Date.parse(row.extraction.candidate?.orderedAt ?? "");
        return Number.isNaN(day) ? [] : [day];
      });
      return new Set(group.map((row) => row.ledgerPartyId)).size > 1 ||
        new Set(group.flatMap((row) => boundEvent(row) ?? [])).size > 1 ||
        Math.max(...days) - Math.min(...days) > ORDER_ID_REUSE_DAYS * 86_400_000
        ? [key]
        : [];
    }),
  );
  const identity = (order: Order) => {
    const key = orderEventKey(order);
    return disputed.has(key) ? (boundEvent(order) ?? order.id) : key;
  };
  const paymentSetKey = (order: Order) =>
    `${identity(order)}:${order.extraction.candidate?.sourceEvent === "refunded" ? "refund" : "charge"}`;
  const heads = plannedHeads(input.orders, c, identity).filter((order) => {
    const key = orderEventKey(order);
    if (!disputed.has(key) || boundEvent(order)) return true;
    c.emit({ kind: "purchaseEvent", key });
    return false;
  });
  return { heads, paymentSetKey };
}

const allocationInput = z.object({
  table: z.literal("FinancialTransactionAllocation"),
  values: z.object({
    transactionId: z.string(),
    purchaseId: z.string(),
    amountMinor: z
      .union([z.bigint(), z.string().regex(/^-?\d+$/u)])
      .transform((value) => BigInt(value)),
  }),
});
function allocationRows(input: PaymentMatchInput, c: Pure) {
  const values = [
    ...input.manuals.map((row) => row.payload),
    ...input.recordDecisions.flatMap((row) => {
      if (!row.field) return [];
      const current = c.decision("assignment", row.subject, row.field);
      return current?.kind === "set" ? [current.value] : [];
    }),
  ];
  const byTransaction = new Map<
    string,
    z.infer<typeof allocationInput>["values"][]
  >();
  for (const value of values) {
    const parsed = allocationInput.safeParse(value);
    if (!parsed.success) continue;
    const row = parsed.data.values;
    const rows = byTransaction.get(row.transactionId) ?? [];
    rows.push(row);
    byTransaction.set(row.transactionId, rows);
  }
  return byTransaction;
}

function paymentChoices(
  input: PaymentMatchInput,
  c: Pure,
  paymentsFor: PaymentsFor,
) {
  const accounts = new Map(input.accounts.map((row) => [row.id, row]));
  const parties = new Map(input.parties.map((row) => [row.id, row]));
  const bindings = new Map<string, Binding[]>();
  for (const binding of input.bindings) {
    if (binding.fact.kind !== "retainedPayment") continue;
    const rows = bindings.get(binding.eventKey) ?? [];
    rows.push(binding);
    bindings.set(binding.eventKey, rows);
  }
  const movements = input.transactions.flatMap((transaction, position) => {
    const account = accounts.get(transaction.accountId);
    const date = transaction.transactionDate ?? transaction.postedDate;
    if (
      !account ||
      account.deletedAt ||
      transaction.deletedAt ||
      !date ||
      !["observed", "pending", "posted"].includes(transaction.status) ||
      !["purchase", "fee", "refund"].includes(transaction.kind) ||
      (transaction.kind === "refund"
        ? transaction.amount >= 0n
        : transaction.amount <= 0n)
    )
      return [];
    const ownerParty = account.ledgerPartyId
      ? (parties.get(account.ledgerPartyId) ?? null)
      : null;
    const primaryCardholder = account.primaryCardholderId
      ? (parties.get(account.primaryCardholderId) ?? null)
      : null;
    const resolvedPurchaser = financialAccountPurchaser(
      { ...account, ledgerParty: ownerParty },
      {
        soleAccess: soleCardAccess(account.authorizedUsers, date),
        primaryCardholder,
      },
    );
    return [
      {
        transaction,
        position,
        party: resolvedPurchaser?.id ?? account.ledgerPartyId,
        subject: recordSubject("financialTransaction", transaction.id),
        vendors:
          input.vendorsByMerchant.get(
            statementMerchantKey(transaction.merchant ?? ""),
          ) ?? new Set<string>(),
        bindings: bindings.get(paymentBankEventKey(transaction.id)) ?? [],
        choice: {
          id: transaction.id,
          amountMinor: transaction.amount,
          occurredAt: new Date(`${date}T12:00:00.000Z`),
          cardLastFours: cardLastFoursOn(account.cardNumbers, date),
          storedValue: account.identity.kind === "stored_value",
        } satisfies ChargeMatchRead,
      },
    ];
  });
  const byAmount = new Map<bigint, typeof movements>();
  const bySubject = new Map<string, (typeof movements)[number]>();
  for (const movement of movements) {
    const amount = movement.transaction.amount;
    const roster = byAmount.get(amount) ?? [];
    roster.push(movement);
    byAmount.set(amount, roster);
    bySubject.set(movement.subject, movement);
  }
  let recordedRows: ReturnType<typeof allocationRows> | undefined;
  const allocations = new Map<
    string,
    { owners: Set<string>; invalid: boolean }
  >();
  return (order: Order, amounts: ReadonlySet<bigint>) => {
    const event = orderEventKey(order);
    let purchaseId: string | null | undefined;
    // Only the purchaser's own card pays; funding by another member is a
    // separate settlement decision. A purchaser other than the source's own
    // member pays only through an explicit same-charge decision, never by
    // amount and date.
    const purchaser =
      input.purchasers.get(orderEventKey(order)) ?? order.ledgerPartyId;
    // Member allocations and settlements on other Purchases reserve the movement.
    // The bank scope's own provisional Purchase can still be itemized by its order.
    const reserved = (movement: (typeof movements)[number]) => {
      const { transaction } = movement;
      let allocation = allocations.get(transaction.id);
      if (!allocation) {
        recordedRows ??= allocationRows(input, c);
        const byOwner = new Map<
          string,
          z.infer<typeof allocationInput>["values"]
        >();
        for (const row of recordedRows.get(transaction.id) ?? []) {
          const purchaseId = c.reference("purchase", row.purchaseId);
          if (purchaseId) byOwner.set(purchaseId, { ...row, purchaseId });
        }
        for (const row of input.recordedAllocations)
          if (!row.deletedAt && row.transactionId === transaction.id)
            byOwner.set(row.purchaseId, row);
        const recorded = [...byOwner.values()];
        allocation = {
          owners: new Set(recorded.map((row) => row.purchaseId)),
          invalid:
            recorded.length > 0 &&
            Boolean(
              allocationSetViolation({
                transactionAmountMinor: transaction.amount,
                kind: transaction.kind,
                next: recorded,
              }),
            ),
        };
        allocations.set(transaction.id, allocation);
      }
      if (purchaseId === undefined) {
        const target = c.decision("assignment", event, "purchaseId");
        purchaseId =
          target?.kind === "set" && typeof target.value === "string"
            ? (c.reference("purchase", target.value) ?? null)
            : order.purchaseId;
      }
      return (
        allocation.owners.size > 0 &&
        (!purchaseId ||
          !allocation.owners.has(purchaseId) ||
          allocation.invalid)
      );
    };
    const occupied = (movement: (typeof movements)[number]) =>
      movement.bindings.some(
        (binding) =>
          !paymentsFor(order).some(
            (payment) => payment.id === binding.fact.id,
          ) &&
          !input.orders.some(
            (other) =>
              other.id !== order.id &&
              orderEventKey(other) === event &&
              paymentsFor(other).some(
                (payment) => payment.id === binding.fact.id,
              ),
          ),
      ) &&
      !input.orders.some(
        (other) =>
          other.id !== order.id &&
          paymentsFor(other).some(
            (payment) =>
              bindingFor(input, "retainedPayment", payment.id)?.eventKey ===
              paymentBankEventKey(movement.transaction.id),
          ) &&
          other.extraction.candidate?.payments.length === 1 &&
          order.extraction.candidate?.payments.length === 1,
      );
    // A sale's proceeds arrive as payouts; a buying charge never settles it.
    const total = input.totals.get(order.id);
    const sale =
      order.extraction.candidate?.sourceEvent !== "refunded" &&
      total !== null &&
      total !== undefined &&
      total < 0n;
    // An order may be paid by several movements, so every same pair stands.
    // An explicit selection at another amount joins the roster; an
    // automatic one needs the payment's amount.
    const pairs = c.classifyPairs(
      event,
      [...bySubject.values()]
        .filter((movement) => movement.party === purchaser)
        .sort((a, b) => a.position - b.position),
      {
        other: (movement) => movement.subject,
        classify: (movement) =>
          !amounts.has(movement.transaction.amount)
            ? { state: "excluded", basis: "other-amount" }
            : purchaser !== order.ledgerPartyId
              ? { state: "excluded", basis: "other-member" }
              : movement.vendors.size &&
                  !movement.vendors.has(order.orderVendorId ?? order.vendorId)
                ? { state: "excluded", basis: "other-vendor" }
                : sale &&
                    opposesSettlementDirection("sale", {
                      amountMinor: movement.transaction.amount,
                      kind: movement.transaction.kind,
                    })
                  ? { state: "excluded", basis: "opposite-direction" }
                  : occupied(movement)
                    ? { state: "excluded", basis: "occupied" }
                    : { state: "open" },
      },
    );
    const same = new Set(pairs.same.map(({ row }) => row));
    const open = new Set(pairs.open);
    const eligible: ChargeMatchRead[] = [];
    const explicit: ChargeMatchRead[] = [];
    for (const movement of [...bySubject.values()].sort(
      (a, b) => a.position - b.position,
    )) {
      if (!same.has(movement) && !open.has(movement)) continue;
      if (reserved(movement)) continue;
      eligible.push(movement.choice);
      if (same.has(movement)) explicit.push(movement.choice);
    }
    return { eligible, explicit };
  };
}

function planOrder(
  input: PaymentMatchInput,
  order: Order,
  paymentsFor: PaymentsFor,
  heads: readonly Order[],
  choicesFor: ReturnType<typeof paymentChoices>,
) {
  const rows = heads.flatMap((row) => paymentsFor(row));
  const normalized = normalizePaymentSet(rows);
  if (normalized === "conflicting_sources")
    return { kind: "conflicting" as const };
  const payments = anchorPayments(
    normalized,
    order.extraction.candidate?.orderedAt?.slice(0, 10) ?? null,
  );
  const total = input.totals.get(order.id);
  const paid = payments.reduce((sum, row) => sum + row.amountMinor, 0n);
  const abs = (value: bigint) => (value < 0n ? -value : value);
  const { eligible, explicit } = choicesFor(
    order,
    new Set(payments.map((payment) => payment.amountMinor)),
  );
  // An existing movement a member explicitly reviewed can remain a partial
  // settlement of a corrected total. New automatic matches still require the
  // complete order payment set and every ordinary movement eligibility check.
  const partial =
    total !== null && total !== undefined && abs(paid) < abs(total);
  const candidates = partial ? explicit : eligible;
  const matches = completePaymentMatches(
    payments,
    explicit.length ? explicit : candidates,
  );
  return {
    kind: "planned" as const,
    rows,
    payments,
    candidates,
    explicit,
    matches,
    partial,
  };
}

function chargeChoiceHoldKind(
  plan: Extract<ReturnType<typeof planOrder>, { kind: "planned" }>,
  choices: readonly ChargeMatchRead[],
  posted: ReadonlySet<string>,
) {
  if (
    plan.payments.length === 1 &&
    choices.filter(
      (candidate) =>
        posted.has(candidate.id) &&
        completePaymentMatches(plan.payments, [candidate]),
    ).length > 1
  )
    return "settlement_conflict";
  return "identity_ambiguity";
}

/** An incomplete proof needs new evidence or research before anyone chooses a charge. */
function singleChargeGap(
  plan: Extract<ReturnType<typeof planOrder>, { kind: "planned" }>,
  event: string,
  c: Pure,
) {
  const [charge] = plan.candidates;
  if (!charge || plan.candidates.length !== 1) return false;
  const chargeSubject = recordSubject("financialTransaction", charge.id);
  const options = {
    relatedSubjects: [chargeSubject],
    actions: [
      {
        channel: "identity" as const,
        kind: "distinct" as const,
        subject: event,
        field: chargeSubject,
        label: "Different payments",
      },
    ],
  };
  const [payment] = plan.payments;
  if (!payment || plan.payments.length !== 1) {
    c.gap.evidence(
      "Find the other bank charges for the retained order payment set.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-other-bank-charges-retained-order-pay",
        ...options,
      },
    );
  } else if (payment.amountMinor !== charge.amountMinor) {
    c.gap.evidence(
      "Compare the retained payment amount with the bank charge.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.compare-retained-payment-amount-bank-charg",
        ...options,
      },
    );
  } else if (
    (payment.tender === "stored_value" && !charge.storedValue) ||
    (payment.tender === "card" && charge.storedValue)
  ) {
    c.gap.evidence(
      "Check the retained payment tender against the charge account.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.check-retained-payment-tender-against-char",
        ...options,
      },
    );
  } else if (
    payment.cardLastFour &&
    !charge.cardLastFours.includes(payment.cardLastFour)
  ) {
    c.gap.evidence(
      "Find the card digits valid on the charge account on the posting date, or a corrected order payment.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-card-digits-valid-charge-account-post",
        ...options,
      },
    );
  } else if (
    payment.chargedAt &&
    !withinPostingInstantWindow(charge.occurredAt, payment.chargedAt)
  ) {
    c.gap.evidence(
      "Find the bank charge in the retained order payment's posting window.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-bank-charge-retained-order-payment-s",
        ...options,
      },
    );
  } else {
    c.gap.evidence(
      "Find a complete payment identity for the retained order.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-complete-payment-identity-retained-or",
        ...options,
      },
    );
  }
  return true;
}

function needsChargeReview(
  plan: Extract<ReturnType<typeof planOrder>, { kind: "planned" }>,
) {
  return (
    plan.payments.length > 0 &&
    !plan.matches &&
    (plan.explicit.length > 0 ||
      plan.candidates.some((candidate) =>
        plan.payments.some(
          (payment) => payment.amountMinor === candidate.amountMinor,
        ),
      ))
  );
}

/**
 * Only charges that actually satisfy a retained payment's amount, tender, card,
 * and posting window belong in a member charge choice. When none match — such
 * as repeating same-amount charges from other billing cycles — emit the
 * missing-evidence agent gap instead of asking the member to pick among them.
 */
function ambiguousChargeChoices(
  plan: Extract<ReturnType<typeof planOrder>, { kind: "planned" }>,
  event: string,
  c: Pure,
): {
  compatible: readonly ChargeMatchRead[];
  staleExplicit: readonly ChargeMatchRead[];
} | null {
  if (singleChargeGap(plan, event, c)) return null;
  const matchedPerPayment = plan.payments.map((payment) =>
    plan.candidates.filter((candidate) =>
      matchesPaymentCharge(payment, candidate),
    ),
  );
  if (matchedPerPayment.every((matches) => matches.length > 0)) {
    const matched = new Map<string, ChargeMatchRead>();
    for (const matches of matchedPerPayment)
      for (const candidate of matches) matched.set(candidate.id, candidate);
    if (matched.size >= plan.payments.length) {
      // Incompatible explicit selections stay rejectable ("Different payment")
      // without receiving a "Same payment" action.
      const staleExplicit = plan.explicit.filter(
        (candidate) => !matched.has(candidate.id),
      );
      if (matched.size + staleExplicit.length > 1)
        return { compatible: [...matched.values()], staleExplicit };
    }
  }
  const explicitOptions = plan.explicit.length
    ? {
        relatedSubjects: plan.explicit.map((charge) =>
          recordSubject("financialTransaction", charge.id),
        ),
        actions: plan.explicit.map((charge) => ({
          channel: "identity" as const,
          kind: "distinct" as const,
          subject: event,
          field: recordSubject("financialTransaction", charge.id),
          label: "Different payment",
        })),
      }
    : undefined;
  const [payment] = plan.payments;
  if (!payment || plan.payments.length !== 1) {
    c.gap.evidence(
      "Find the other bank charges for the retained order payment set.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-other-bank-charges-retained-order-pay",
        ...explicitOptions,
      },
    );
    return null;
  }
  const sameAmount = plan.candidates.filter(
    (candidate) => candidate.amountMinor === payment.amountMinor,
  );
  const matchingTender = sameAmount.filter((candidate) =>
    payment.tender === "stored_value"
      ? candidate.storedValue
      : payment.tender === "card"
        ? !candidate.storedValue
        : true,
  );
  const matchingCard = matchingTender.filter(
    (candidate) =>
      payment.cardLastFour === null ||
      candidate.cardLastFours.includes(payment.cardLastFour),
  );
  if (!sameAmount.length) {
    c.gap.evidence(
      "Compare the retained payment amount with the bank charge.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.compare-retained-payment-amount-bank-charg",
        ...explicitOptions,
      },
    );
  } else if (!matchingTender.length) {
    c.gap.evidence(
      "Check the retained payment tender against the charge account.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.check-retained-payment-tender-against-char",
        ...explicitOptions,
      },
    );
  } else if (payment.cardLastFour && !matchingCard.length) {
    c.gap.evidence(
      "Find the card digits valid on the charge account on the posting date, or a corrected order payment.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-card-digits-valid-charge-account-post",
        ...explicitOptions,
      },
    );
  } else if (payment.chargedAt) {
    c.gap.evidence(
      "Find the bank charge in the retained order payment's posting window.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-bank-charge-retained-order-payment-s",
        ...explicitOptions,
      },
    );
  } else {
    c.gap.evidence(
      "Find a complete payment identity for the retained order.",
      "agent",
      {
        cause:
          "purchaseEvent.payment.find-complete-payment-identity-retained-or",
        ...explicitOptions,
      },
    );
  }
  return null;
}

function contenderReview(input: PaymentMatchInput, c: Pure) {
  const selectedByTransaction = new Map<string, Order[]>();
  const combinedByTransaction = new Map<string, boolean>();
  return (
    transactionId: string,
    order: Order,
    contenders: readonly Order[],
  ) => {
    let selected = selectedByTransaction.get(transactionId);
    if (!selected) {
      selected = contenders.filter(
        (other) =>
          c.decision(
            "identity",
            orderEventKey(other),
            recordSubject("financialTransaction", transactionId),
          )?.kind === "same",
      );
      selectedByTransaction.set(transactionId, selected);
    }
    if (selected.length === 1 && selected[0]?.id === order.id) return false;
    let combined = combinedByTransaction.get(transactionId);
    if (combined === undefined) {
      const transaction = input.transactions.find(
        (row) => row.id === transactionId,
      )!;
      const members = contenders.map((other) => {
        const binding = bindingFor(input, orderEvidence.kind, other.id);
        const scope =
          binding?.basis === "baseline" &&
          binding.scope.kind === "purchaseEvent"
            ? binding.scope.key
            : (binding?.eventKey ?? orderEventKey(other));
        const existing = liveOrderPurchase(input, scope);
        return {
          // Unbooked captures have a local comparison key until publication.
          id: existing?.entityId ?? `capture:${other.id}`,
          statedTotalMinor: input.totals.get(other.id) ?? null,
          namesThisCharge: other.extraction.candidate?.payments.length === 1,
        };
      });
      combined = Boolean(
        combinedChargeAllocations({
          amountMinor: transaction.amount,
          memberIds: members.map((row) => row.id),
          hasAllocation: false,
          purchases: members,
        }),
      );
      combinedByTransaction.set(transactionId, combined);
    }
    return !combined;
  };
}

function liveOrderPurchase(input: PaymentMatchInput, scope: string) {
  const key = scope.startsWith("bank:") ? scope.slice(5) : scope;
  return input.records.find(
    (row) =>
      row.entity === "purchase" &&
      row.scopeKey === key &&
      !row.mergedAt &&
      !row.rejectedAt,
  );
}

export const paymentMatching: Pick<
  Reconciler<PaymentMatchInput>,
  "reads" | "load" | "reconcile"
> = {
  reads: [
    source.evidence(orderEvidence),
    source.evidence(retainedPaymentEvidence),
    source.bindings,
    source.table(email, ["orderMailId", "deletedAt"]),
    source.table(
      orderMailEvent,
      ["orderMailId", "event", "orderId", "supersededAt"],
      [originalEvents],
    ),
    source.table(sourceOrderObservation, [
      "orderKey",
      "ledgerPartyId",
      "vendorId",
      "extraction",
      "sourceKind",
      "sourceExternalKey",
      "sourceClaimId",
      "purchaseId",
      "createdAt",
    ]),
    source.table(
      purchasePaymentEvidence,
      [
        "orderObservationId",
        "sourceClaimId",
        "purchaseId",
        "amountMinor",
        "chargedAt",
        "cardLastFour",
        "tender",
        "evidenceIndex",
      ],
      [amountPayments, orderPayments, purchasePayments],
    ),
    source.table(
      financialTransaction,
      [
        "accountId",
        "amount",
        "kind",
        "status",
        "transactionDate",
        "postedDate",
        "merchant",
        "deletedAt",
      ],
      [transactionAmounts],
    ),
    source.table(financialAccount, [
      "ledgerPartyId",
      "primaryCardholderId",
      "authorizedUsers",
      "identity",
      "cardNumbers",
      "deletedAt",
    ]),
    source.table(ledgerParty, ["kind", "deletedAt"]),
    source.table(vendor, ["name", "aliases", "deletedAt"], [vendorMerchants]),
    source.table(
      financialTransactionAllocation,
      ["transactionId", "purchaseId", "amountMinor", "deletedAt"],
      [transactionAllocations],
    ),
    source.table(vendorAccount, ["ledgerPartyId", "deletedAt"]),
    source.table(recordKey, ["scopeKind", "scopeKey", "entity", "entityId"]),
    source.table(
      entityIdentity,
      ["kind", "shortcode", "deletedAt", "mergedIntoId"],
      [entityShortcodes],
    ),
    source.table(manualEntry, ["entity", "payload"], [manualAllocations]),
    source.table(
      decision,
      ["channel", "subject", "field", "kind", "value", "at"],
      [decidedAllocations],
    ),
  ],
  async load(reads, keys) {
    const unique = <T extends { id: string }>(rows: readonly T[]): T[] => [
      ...new Map(rows.map((row) => [row.id, row])).values(),
    ];
    // Each scope follows its own payment amounts to all contenders and
    // completes each source's payment set through its own scope, so a
    // batchmate's Order, charge or decision never wakes it. An exact-key read
    // also fences an empty matching set. Each phase issues every open scope's
    // reads in one tick: they coalesce into one statement per source.
    const closures = keys.map((key): PaymentClosure => ({
      key,
      scoped: reads.for(key),
      visited: new Set(),
      pending: [key],
      orders: [],
      payments: [],
    }));
    for (
      let open = closures;
      open.length;
      open = closures.filter((closure) => closure.pending.length)
    ) {
      for (const closure of open)
        for (const key of closure.pending) closure.visited.add(key);
      const found = await Promise.all(
        open.map((closure) =>
          Promise.all([
            closure.scoped.facts(orderEvidence, closure.pending),
            closure.scoped.lookup(
              purchasePaymentEvidence,
              amountPayments,
              closure.pending
                .map(paymentAmount)
                .filter((value) => value !== undefined),
            ),
          ]),
        ),
      );
      // Legacy payments may lead to an Order whose extraction omitted their
      // amount. Use both link shapes to find event keys, then read their facts.
      const legacy = found.map(([, byAmount]) =>
        byAmount.flatMap((row) =>
          !row.orderObservationId && row.sourceClaimId && row.purchaseId
            ? [{ claim: row.sourceClaimId, purchase: row.purchaseId }]
            : [],
        ),
      );
      const legacyOf = new Map(
        open.map((closure, index) => [
          closure.key,
          new Set(
            legacy[index]!.map(({ claim, purchase }) =>
              orderClaimPurchaseKey(claim, purchase),
            ),
          ),
        ]),
      );
      const legacyLinks = requestedRows(
        legacy.flat(),
        { claim: "uuid", purchase: "uuid" },
        "payment_order_links",
      );
      const [directOrders, legacyOrders] = await Promise.all([
        Promise.all(
          open.map((closure, index) =>
            closure.scoped.rows(
              sourceOrderObservation,
              found[index]![1].flatMap((row) =>
                row.orderObservationId ? [row.orderObservationId] : [],
              ),
            ),
          ),
        ),
        reads.selectEach(
          sourceOrderObservation,
          new Map(
            open.map((closure, index) => [
              closure.key,
              legacy[index]!.map(({ claim, purchase }) =>
                orderClaimPurchaseKey(claim, purchase),
              ),
            ]),
          ),
          sql`EXISTS (
            SELECT 1 FROM ${legacyLinks.from}
            WHERE ${sourceOrderObservation.sourceClaimId} = ${legacyLinks.col("claim")}
              AND ${sourceOrderObservation.purchaseId} = ${legacyLinks.col("purchase")}
          )`,
          (scope, row) =>
            row.sourceClaimId !== null &&
            row.purchaseId !== null &&
            legacyOf
              .get(scope)!
              .has(orderClaimPurchaseKey(row.sourceClaimId, row.purchaseId)),
        ),
      ]);
      const linked = await Promise.all(
        open.map(async (closure, index) => {
          const own = new Set(
            legacy[index]!.map(({ claim, purchase }) =>
              orderClaimPurchaseKey(claim, purchase),
            ),
          );
          const latestLegacyOrders = new Map<string, Order>();
          for (const row of legacyOrders) {
            if (!row.sourceClaimId || !row.purchaseId) continue;
            const link = orderClaimPurchaseKey(
              row.sourceClaimId,
              row.purchaseId,
            );
            if (!own.has(link)) continue;
            const current = latestLegacyOrders.get(link);
            if (!current || newerOrder(row, current))
              latestLegacyOrders.set(link, row);
          }
          closure.orders = unique([
            ...closure.orders,
            ...(await withOrderVendors(
              closure.scoped,
              [...found[index]![0].values()].flat(),
            )),
          ]);
          return withOrderVendors(closure.scoped, [
            ...directOrders[index]!.values(),
            ...latestLegacyOrders.values(),
          ]);
        }),
      );
      const completed = await Promise.all(
        open.map((closure) =>
          Promise.all([
            closure.scoped.lookup(
              purchasePaymentEvidence,
              orderPayments,
              closure.orders.map((row) => row.id),
            ),
            closure.scoped.lookup(
              purchasePaymentEvidence,
              purchasePayments,
              closure.orders.flatMap((row) =>
                row.purchaseId ? [row.purchaseId] : [],
              ),
            ),
          ]),
        ),
      );
      open.forEach((closure, index) => {
        const [observed, retained] = completed[index]!;
        closure.payments = unique([
          ...closure.payments,
          ...observed,
          ...retained,
        ]);
        closure.pending = [
          ...new Set([
            ...linked[index]!.map(orderEventKey),
            ...closure.orders.flatMap((row) => [
              orderEventKey(row),
              ...orderPaymentKeys(row),
            ]),
            ...closure.payments.map((row) => paymentAmountKey(row.amountMinor)),
          ]),
        ].filter((key) => !closure.visited.has(key));
      });
    }
    // Sibling Orders may be outside this scope's payment amounts. Fence the
    // full roster before treating an Email-wide assignment as order authority.
    const emailRostersOf = await Promise.all(
      closures.map(async ({ scoped, orders }) => {
        const ids = [
          ...new Set(
            orders.flatMap(({ emailId }) => (emailId ? [emailId] : [])),
          ),
        ];
        const [captures, emails] = await Promise.all([
          scoped.facts(
            orderEvidence,
            ids.map((id) => rowKey("Email", id)),
          ),
          scoped.rows(email, ids),
        ]);
        const events = await scoped.lookup(orderMailEvent, originalEvents, [
          ...new Set(
            [...emails.values()].flatMap((mail) =>
              mail.orderMailId && !mail.deletedAt ? [mail.orderMailId] : [],
            ),
          ),
        ]);
        return new Map(
          ids.flatMap((id) => {
            const mail = emails.get(id);
            return mail && !mail.deletedAt
              ? [
                  [
                    id,
                    {
                      captures: captures.get(rowKey("Email", id)) ?? [],
                      events: events.filter(
                        (event) =>
                          event.orderMailId === mail.orderMailId &&
                          !event.supersededAt &&
                          mailEvent.safeParse(event.event).success,
                      ),
                    },
                  ] as const,
                ]
              : [];
          }),
        );
      }),
    );
    // A scope's Orders name their charges and Purchases through in-force
    // decisions on their events and Emails. An identity `same` can select a
    // charge at an amount outside the closure; a `purchaseId` assignment
    // chooses the Purchase whose owner the proof follows; a `vendorAccountId`
    // assignment names the purchaser whose cards may pay.
    const subjectsOf = closures.map(
      (closure, index) =>
        new Set(
          closure.orders.flatMap((row) => [
            orderEventKey(row),
            `purchaseEvent:${orderEventKey(row)}`,
            ...(row.emailId && emailRostersOf[index]!.has(row.emailId)
              ? [recordSubject("email", row.emailId)]
              : []),
          ]),
        ),
    );
    const eventsOf = closures.map(
      (closure) => new Set(closure.orders.map(orderEventKey)),
    );
    const allSubjects = [...new Set(subjectsOf.flatMap((set) => [...set]))];
    const allEvents = [...new Set(eventsOf.flatMap((set) => [...set]))];
    const choices = await reads.selectEach(
      decision,
      new Map(
        closures.map((closure, index) => [
          closure.key,
          [...subjectsOf[index]!].map(decisionKey),
        ]),
      ),
      sql`${decision.id} = ANY(ARRAY(
        SELECT DISTINCT ON (d.subject, d.channel, d.slot) d.id FROM "Decision" d
        WHERE (d.channel = ${decisionChannel.enum.assignment} AND (d.slot IN ('purchaseId', 'vendorAccountId') OR d.field LIKE 'link:%')
            AND d.subject = ANY(${textArrayParam(allSubjects)}))
          OR (d.channel = ${decisionChannel.enum.identity}
            AND (d.subject = ANY(${textArrayParam(allEvents)}) OR d.other = ANY(${textArrayParam(allEvents)})))
        ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC))`,
    );
    const transactionSubject = recordSubject("financialTransaction", "");
    const selectedOf = eventsOf.map((events) =>
      choices.flatMap((row) => {
        if (
          row.channel !== decisionChannel.enum.identity ||
          row.kind !== "same"
        )
          return [];
        const other = events.has(row.subject)
          ? row.other
          : row.other && events.has(row.other)
            ? row.subject
            : null;
        return other?.startsWith(transactionSubject)
          ? canonicalUuids([other.slice(transactionSubject.length)])
          : [];
      }),
    );
    const emailPurchaseChoicesOf = closures.map(({ orders }, index) => {
      const chosen = new Map<string, string>();
      for (const order of orders) {
        if (!order.emailId) continue;
        const roster = emailRostersOf[index]!.get(order.emailId);
        if (!roster) continue;
        const root = recordSubject("email", order.emailId);
        const printed = order.extraction.candidate?.orderId;
        const orderId = printed ? normalizeOrderKey(printed) : null;
        const eventKey = orderEventKey(order);
        const samePrintedOrder = (id: string | null | undefined) =>
          id && orderId && normalizeOrderKey(id) === orderId;
        if (
          roster.captures.some(
            (capture) =>
              orderEventKey(capture) !== eventKey &&
              samePrintedOrder(capture.extraction.candidate?.orderId),
          )
        )
          continue;
        const singleCaptureOrder =
          roster.captures.length > 0 &&
          roster.captures.every(
            (capture) => orderEventKey(capture) === eventKey,
          );
        const matched = roster.events.filter((event) =>
          event.orderId
            ? samePrintedOrder(event.orderId)
            : roster.events.length === 1 && singleCaptureOrder,
        );
        const ids = new Set(matched.map((event) => event.id));
        const targets = new Set<string>();
        for (const choice of choices) {
          if (
            choice.subject !== root ||
            choice.kind !== "set" ||
            !choice.field?.startsWith("link:")
          )
            continue;
          const evidence = emailEventLink.safeParse(choice.value);
          if (
            evidence.success &&
            evidence.data.decision === "linked" &&
            evidence.data.active !== false &&
            ids.has(evidence.data.eventId)
          ) {
            const target = choice.field.split(":")[1];
            if (target) targets.add(target);
          }
        }
        const [only] = targets;
        if (only && targets.size === 1) chosen.set(order.id, only);
      }
      return chosen;
    });
    const purchaseChoicesOf = subjectsOf.map((subjects) =>
      choices.flatMap((row) =>
        row.channel === decisionChannel.enum.assignment &&
        row.field === "purchaseId" &&
        row.kind === "set" &&
        !row.subject.startsWith("email:") &&
        subjects.has(row.subject) &&
        typeof row.value === "string"
          ? [row.value]
          : [],
      ),
    );
    const accountChoicesOf = subjectsOf.map(
      (subjects) =>
        new Map(
          choices.flatMap((row) =>
            row.channel === decisionChannel.enum.assignment &&
            row.field === "vendorAccountId" &&
            row.kind === "set" &&
            subjects.has(row.subject) &&
            typeof row.value === "string"
              ? [
                  [
                    row.subject.slice("purchaseEvent:".length),
                    row.value.toLowerCase(),
                  ] as const,
                ]
              : [],
          ),
        ),
    );
    // `c.reference` reads an id in any letter case and a shortcode in upper case.
    const uuidLike =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
    const choiceIdsOf = purchaseChoicesOf.map((values, index) =>
      canonicalUuids([
        ...values.filter((value) => uuidLike.test(value)),
        ...emailPurchaseChoicesOf[index]!.values(),
      ]),
    );
    const choiceCodesOf = purchaseChoicesOf.map((values) =>
      values
        .filter((value) => !uuidLike.test(value))
        .map((v) => v.toUpperCase()),
    );
    const [transactionsOf, namedById, namedByCode] = await Promise.all([
      Promise.all(
        closures.map(async (closure, index) => {
          const [byAmount, selected] = await Promise.all([
            closure.scoped.lookup(financialTransaction, transactionAmounts, [
              ...new Set([
                ...closure.payments.map((row) => String(row.amountMinor)),
                ...[paymentAmount(closure.key)].filter(
                  (value) => value !== undefined,
                ),
              ]),
            ]),
            closure.scoped.rows(financialTransaction, selectedOf[index]!),
          ]);
          return unique([...byAmount, ...selected.values()]);
        }),
      ),
      Promise.all(
        closures.map((closure, index) =>
          closure.scoped.rows(entityIdentity, choiceIdsOf[index]!),
        ),
      ),
      // A shortcode read records its key even when no identity holds it.
      Promise.all(
        closures.map((closure, index) =>
          closure.scoped.lookup(
            entityIdentity,
            entityShortcodes,
            choiceCodesOf[index]!,
          ),
        ),
      ),
    ]);
    // Follow merge redirects to the survivor `c.reference` returns. Each
    // identity row and shortcode read here is fenced by the key a Purchase
    // identity's insert, redirect or tombstone raises, so an identity change
    // between this load and the reconcile's own reference read refuses the
    // apply. Each id on a chain is also fenced by its owner key.
    const chainsOf = closures.map((_, index) => [
      ...namedById[index]!.values(),
      ...namedByCode[index]!,
    ]);
    let pending = chainsOf.map((rows) => [...rows]);
    while (pending.some((rows) => rows.some((row) => row.mergedIntoId))) {
      const next = await Promise.all(
        closures.map((closure, index) => {
          const known = new Set(chainsOf[index]!.map((row) => row.id));
          return closure.scoped.rows(
            entityIdentity,
            pending[index]!.flatMap((row) =>
              row.mergedIntoId && !known.has(row.mergedIntoId)
                ? [row.mergedIntoId]
                : [],
            ),
          );
        }),
      );
      pending = next.map((rows) => [...rows.values()]);
      next.forEach((rows, index) => chainsOf[index]!.push(...rows.values()));
    }
    const purchasesOf = closures.map((closure, index) => {
      const byId = new Map(chainsOf[index]!.map((row) => [row.id, row]));
      const canonical = chainsOf[index]!.flatMap((start) => {
        let row: typeof start | undefined = start;
        const visited = new Set<string>();
        while (row?.mergedIntoId && !visited.has(row.id)) {
          visited.add(row.id);
          row = byId.get(row.mergedIntoId);
        }
        return row && row.kind === "purchase" && !row.deletedAt ? [row.id] : [];
      });
      return {
        owned: [
          ...new Set([
            ...closure.orders.flatMap((row) =>
              row.purchaseId ? [row.purchaseId] : [],
            ),
            ...canonical,
          ]),
        ],
        fenced: [...byId.keys()],
      };
    });
    const scopedReads = await Promise.all(
      closures.map((closure, index) => {
        const transactions = transactionsOf[index]!;
        const ids = transactions.map((row) => row.id);
        return Promise.all([
          closure.scoped.rows(
            financialAccount,
            transactions.map((row) => row.accountId),
          ),
          closure.scoped.rows(
            vendor,
            closure.orders.map((row) => row.orderVendorId ?? row.vendorId),
          ),
          // Merchant aliases participate in refusing a match at another Vendor.
          closure.scoped.lookup(vendor, vendorMerchants, [
            ...new Set(
              transactions
                .map((row) => statementMerchantKey(row.merchant ?? ""))
                .filter(Boolean),
            ),
          ]),
          closure.scoped.lookup(manualEntry, manualAllocations, ids),
          closure.scoped.lookup(decision, decidedAllocations, ids),
          closure.scoped.lookup(
            financialTransactionAllocation,
            transactionAllocations,
            ids,
          ),
          closure.scoped.rows(vendorAccount, [
            ...new Set(accountChoicesOf[index]!.values()),
          ]),
          closure.scoped.bindings({
            facts: [
              ...closure.orders.map((row) => ({
                kind: orderEvidence.kind,
                id: row.id,
              })),
              ...closure.payments.map((row) => ({
                kind: retainedPaymentEvidence.kind,
                id: row.id,
              })),
            ],
            events: ids.map(paymentBankEventKey),
          }),
        ]);
      }),
    );
    const partiesByClosure = await Promise.all(
      closures.map((closure, index) => {
        const accounts = scopedReads[index]![0];
        return closure.scoped.rows(
          ledgerParty,
          [...accounts.values()].flatMap((row) =>
            [row.ledgerPartyId, row.primaryCardholderId].filter(
              (id): id is NonNullable<typeof id> => Boolean(id),
            ),
          ),
        );
      }),
    );
    const ownerScopesOf = closures.map(
      (closure, index) =>
        new Set([
          ...closure.visited,
          ...transactionsOf[index]!.map(({ id }) => id),
          ...scopedReads[index]![7].flatMap((binding) =>
            binding.fact.kind === orderEvidence.kind
              ? [
                  binding.basis === "baseline"
                    ? binding.scope.key
                    : binding.eventKey.replace(/^bank:/u, ""),
                ]
              : [],
          ),
        ]),
    );
    // The owner read covers both old accepted order and provisional bank slots.
    const owners = await reads.selectEach(
      recordKey,
      new Map(
        closures.map((closure, index) => {
          const { owned, fenced } = purchasesOf[index]!;
          return [
            closure.key,
            [
              ...[...new Set([...owned, ...fenced])].map((id) =>
                ownerKey("purchase", id),
              ),
              ...Array.from(ownerScopesOf[index]!, (key) =>
                scopeOwnerKey({ kind: "purchaseEvent", key }),
              ),
            ],
          ];
        }),
      ),
      sql`${recordKey.scopeKind} = 'purchaseEvent' AND ${recordKey.entity} = ${"purchase"}
        AND (${recordKey.entityId} = ANY(${uuidArrayParam(purchasesOf.flatMap((row) => row.owned))})
          OR ${recordKey.scopeKey} = ANY(${textArrayParam(ownerScopesOf.flatMap((scopes) => [...scopes]))}))`,
    );
    const provisionalPurchases = new Set(
      owners
        .filter((row) => !row.rejectedAt && !row.mergedAt)
        .map((row) => `${row.scopeKey}:${row.entityId}`),
    );
    return new Map(
      closures.map(({ key, orders, payments }, index) => {
        const transactions = transactionsOf[index]!;
        const [
          accounts,
          orderVendors,
          merchants,
          manuals,
          recorded,
          recordedAllocations,
          vendorAccounts,
          bindings,
        ] = scopedReads[index]!;
        const purchasers = new Map(
          [...accountChoicesOf[index]!].flatMap(([event, accountId]) => {
            const account = vendorAccounts.get(accountId);
            return account && !account.deletedAt
              ? [[event, account.ledgerPartyId] as const]
              : [];
          }),
        );
        const owned = new Set(purchasesOf[index]!.owned);
        const records = owners.filter(
          (row) =>
            owned.has(row.entityId) || ownerScopesOf[index]!.has(row.scopeKey),
        );
        const vendors = unique([...orderVendors.values(), ...merchants]);
        const totals = new Map(
          orders.map((row) => [
            row.id,
            row.extraction.candidate?.printedGrandTotal == null
              ? null
              : moneyToMinor(row.extraction.candidate.printedGrandTotal),
          ]),
        );
        // Every round of this scope's reconcile reads the same input: derive
        // the input-only indexes here rather than in each reconcile.
        const belongs = createOrderPaymentMatcher(orders, payments);
        const paymentsByOrder = new Map(
          orders.map((order) => [
            order.id,
            payments.filter((payment) => belongs(payment, order)),
          ]),
        );
        const vendorsByMerchant = new Map<string, Set<string>>();
        for (const row of vendors) {
          if (row.deletedAt) continue;
          for (const name of [row.name, ...row.aliases]) {
            const merchant = statementMerchantKey(name);
            if (!merchant) continue;
            const ids = vendorsByMerchant.get(merchant) ?? new Set<string>();
            ids.add(row.id);
            vendorsByMerchant.set(merchant, ids);
          }
        }
        const effective = new Map(
          effectiveBindings(bindings).map((binding) => [
            factIndexKey(binding.fact.kind, binding.fact.id),
            binding,
          ]),
        );
        return [
          key,
          {
            key,
            orders,
            records,
            payments,
            transactions,
            accounts: [...accounts.values()],
            parties: [...partiesByClosure[index]!.values()],
            vendors,
            manuals,
            recordDecisions: recorded,
            recordedAllocations: recordedAllocations.filter(
              (row) =>
                !provisionalPurchases.has(
                  `${row.transactionId}:${row.purchaseId}`,
                ),
            ),
            bindings,
            emailPurchaseChoices: emailPurchaseChoicesOf[index]!,
            totals,
            paymentsByOrder,
            vendorsByMerchant,
            effectiveBindings: effective,
            purchasers,
          },
        ];
      }),
    );
  },

  reconcile(input, c) {
    const paymentsFor: PaymentsFor = (order) =>
      input.paymentsByOrder.get(order.id) ?? [];
    const { heads, paymentSetKey } = routedOrderHeads(input, c);
    const headsByPaymentSet = new Map<string, Order[]>();
    const events = new Map<string, Order>();
    const { keysByEvent, provenOwners } = orderPaymentRoutes(
      heads,
      input.bindings,
    );
    for (const head of heads) {
      const key = paymentSetKey(head);
      const group = headsByPaymentSet.get(key) ?? [];
      group.push(head);
      headsByPaymentSet.set(key, group);
      events.set(key, head);
    }
    // Decisions and references are fixed within this scope's reconcile round.
    // Reuse plans only within that round so later evidence still re-plans.
    const choicesFor = paymentChoices(input, c, paymentsFor);
    // Captures of one order from one source kind that disagree on its
    // payments are the merchant's revisions. The one capture a bank movement
    // completely matches is the corroborated head in either arrival order.
    // Otherwise, and across source kinds, the disagreement stays review.
    for (const [key, group] of headsByPaymentSet) {
      if (
        group.length < 2 ||
        key.endsWith(":refund") ||
        new Set(group.map((head) => head.sourceKind)).size > 1
      )
        continue;
      if (
        planOrder(input, group[0]!, paymentsFor, group, choicesFor).kind !==
        "conflicting"
      )
        continue;
      const corroborated = group.filter((head) => {
        const plan = planOrder(input, head, paymentsFor, [head], choicesFor);
        return (
          plan.kind === "planned" && !plan.partial && !!plan.matches?.length
        );
      });
      if (corroborated.length !== 1) continue;
      headsByPaymentSet.set(key, corroborated);
      events.set(key, corroborated[0]!);
    }
    const plans = new Map<string, ReturnType<typeof planOrder>>();
    const planFor = (order: Order) => {
      const existing = plans.get(order.id);
      if (existing) return existing;
      const plan = planOrder(
        input,
        order,
        paymentsFor,
        headsByPaymentSet.get(paymentSetKey(order)) ?? [],
        choicesFor,
      );
      plans.set(order.id, plan);
      return plan;
    };
    let contendersByTransaction: Map<string, Order[]> | undefined;
    const contendersFor = (transactionId: string) => {
      if (!contendersByTransaction) {
        contendersByTransaction = new Map();
        for (const order of events.values()) {
          const plan = planFor(order);
          if (plan.kind !== "planned") continue;
          for (const id of new Set([
            ...(plan.matches?.map((match) => match.transactionId) ?? []),
            ...(!plan.matches && !plan.partial && plan.payments.length === 1
              ? plan.candidates
                  .filter(
                    (candidate) =>
                      completePaymentMatches(plan.payments, [candidate]) !==
                      null,
                  )
                  .map((candidate) => candidate.id)
              : []),
          ])) {
            const contenders = contendersByTransaction.get(id) ?? [];
            contenders.push(order);
            contendersByTransaction.set(id, contenders);
          }
        }
      }
      return contendersByTransaction.get(transactionId) ?? [];
    };
    const requiresContenderReview = contenderReview(input, c);
    const posted = new Set<string>(
      input.transactions
        .filter((row) => row.status === "posted")
        .map((row) => row.id),
    );
    for (const order of events.values()) {
      const event = orderEventKey(order);
      const eventKeys = keysByEvent.get(event);
      const paymentHeads = headsByPaymentSet.get(paymentSetKey(order)) ?? [];
      const routes = planPaymentRoutes(
        input.key,
        paymentHeads,
        paymentsFor,
        eventKeys,
        provenOwners,
        c,
      );
      if (!routes) continue;
      // The older Order proof owner can still plan without duplicating the
      // review published by the amount scopes it just emitted.
      const publishPaymentReview = (publish: () => void) => {
        if (routes.publishesReview) publish();
      };
      const plan = planFor(order);
      if (plan.kind === "conflicting") {
        publishPaymentReview(() =>
          c.gap.agent(PAYMENT_REVIEW_QUESTIONS.evidenceConflict, {
            cause: "purchaseEvent.payment.evidence-conflict",
          }),
        );
        continue;
      }
      if (needsChargeReview(plan)) {
        publishPaymentReview(() => {
          const choices = ambiguousChargeChoices(plan, event, c);
          if (!choices) return;
          // The unsuffixed legacy question is normalized as identity ambiguity.
          const question = `${PAYMENT_REVIEW_QUESTIONS.chargeChoice}: more than one charge could match the retained payment`;
          c.gap.choose(question, {
            cause: "purchaseEvent.payment.charge-choice",
            roster: "candidates",
            holdKind: chargeChoiceHoldKind(plan, choices.compatible, posted),
            actions: [
              ...choices.compatible.flatMap((candidate) => [
                {
                  channel: "identity" as const,
                  kind: "same" as const,
                  subject: event,
                  field: recordSubject("financialTransaction", candidate.id),
                  label: "Same payment",
                },
                {
                  channel: "identity" as const,
                  kind: "distinct" as const,
                  subject: event,
                  field: recordSubject("financialTransaction", candidate.id),
                  label: "Different payment",
                },
              ]),
              ...choices.staleExplicit.map((candidate) => ({
                channel: "identity" as const,
                kind: "distinct" as const,
                subject: event,
                field: recordSubject("financialTransaction", candidate.id),
                label: "Different payment",
              })),
            ],
          });
        });
        continue;
      }
      let competing: "amount" | "identity" | null = null;
      for (const match of plan.matches ?? []) {
        const contenders = contendersFor(match.transactionId);
        if (contenders.length <= 1) {
          const total = input.totals.get(order.id);
          if (
            plan.payments.length === 1 &&
            total !== null &&
            total !== undefined &&
            total !== match.amountMinor &&
            c.decision(
              "identity",
              event,
              recordSubject("financialTransaction", match.transactionId),
            )?.kind !== "same"
          )
            competing = "amount";
          continue;
        }
        if (requiresContenderReview(match.transactionId, order, contenders))
          competing = "identity";
      }
      if (competing) {
        publishPaymentReview(() =>
          c.gap.choose(
            competing === "amount"
              ? "the accepted payment and the printed order total disagree"
              : `${PAYMENT_REVIEW_QUESTIONS.ownerChoice}: the charge also matches another order`,
            {
              cause:
                "purchaseEvent.payment.owner-choice-charge-also-matches-another-o",
              roster: "candidates",
              holdKind:
                competing === "amount"
                  ? "settlement_conflict"
                  : "identity_ambiguity",
              actions: (plan.matches ?? []).flatMap((match) => [
                {
                  channel: "identity" as const,
                  kind: "same" as const,
                  subject: event,
                  field: recordSubject(
                    "financialTransaction",
                    match.transactionId,
                  ),
                  label: "Same payment",
                },
                {
                  channel: "identity" as const,
                  kind: "distinct" as const,
                  subject: event,
                  field: recordSubject(
                    "financialTransaction",
                    match.transactionId,
                  ),
                  label: "Different payment",
                },
              ]),
            },
          ),
        );
        continue;
      }
      const accepted =
        bindingFor(input, orderEvidence.kind, order.id) ??
        input.orders
          .filter((row) => orderEventKey(row) === event)
          .map((row) => bindingFor(input, orderEvidence.kind, row.id))
          .find((row) => row !== undefined);
      const existingBankEvent = (plan.matches ?? []).find((match) => {
        const owner = liveOrderPurchase(input, match.transactionId);
        return owner && c.reference("purchase", owner.entityId);
      });
      const firstOrderForBank =
        existingBankEvent &&
        contendersFor(existingBankEvent.transactionId)
          .map(orderEventKey)
          .sort()[0] === event;
      const chosenScope = chosenOrderScope(input, order, c);
      const resolvedEvent =
        chosenScope ??
        accepted?.eventKey ??
        (firstOrderForBank ? existingBankEvent?.transactionId : null) ??
        event;
      const resolvedScope =
        accepted?.basis === "baseline" &&
        accepted.scope.kind === "purchaseEvent"
          ? accepted.scope.key
          : resolvedEvent;
      const matchedFacts = new Map(
        (plan.matches ?? []).flatMap((match) =>
          plan.payments[match.paymentIndex]!.facts.map(
            (fact) => [fact.id, match.transactionId] as const,
          ),
        ),
      );
      const changedBaseline = plan.rows.some((payment) => {
        const baseline = bindingFor(
          input,
          retainedPaymentEvidence.kind,
          payment.id,
        );
        if (baseline?.basis !== "baseline") return false;
        const transactionId = matchedFacts.get(payment.id);
        return (
          (transactionId ? paymentBankEventKey(transactionId) : null) !==
            baseline.eventKey &&
          c.decision(
            "identity",
            event,
            recordSubject(
              "financialTransaction",
              transactionId ?? baseline.eventKey.replace(/^bank:/u, ""),
            ),
          )?.kind !== "same"
        );
      });
      if (changedBaseline) {
        // Disagreement holds existing output on this scope, including an older
        // Order proof. It is independent of which scope publishes review actions.
        c.disagree(
          "the accepted baseline payment binding disagrees with the current movement",
        );
        continue;
      }
      // An Order observation has one binding per basis. Extracted amounts can
      // route a legacy observation even when it has no retained payment rows.
      const fallbackOwner = orderBindingFallback(
        routes.paymentKeys,
        routes.amountKeys,
        plan.payments,
      );
      for (const head of paymentHeads) {
        const existingOwner = provenOwners.get(head.id);
        const owner = eventKeys?.has(existingOwner ?? "")
          ? existingOwner
          : fallbackOwner;
        if (input.key === owner)
          c.bind(
            { kind: orderEvidence.kind, id: head.id },
            resolvedEvent,
            "proven",
          );
      }
      for (const payment of plan.rows) {
        const transactionId = matchedFacts.get(payment.id);
        if (
          !transactionId ||
          paymentAmountKey(payment.amountMinor) !== input.key
        )
          continue;
        const decision = c.decision(
          "identity",
          event,
          recordSubject("financialTransaction", transactionId),
        );
        c.bind(
          { kind: retainedPaymentEvidence.kind, id: payment.id },
          paymentBankEventKey(transactionId),
          decision?.kind === "same" ? "decision" : "proven",
        );
      }
      c.emit(
        { kind: "purchaseEvent", key: resolvedScope },
        { when: "changed" },
      );
    }
    return c.done();
  },
};

const orderProofRow = z.object({
  id: z.string(),
  head: z.boolean(),
  purchaser: z.string().nullable(),
  purchases: z.array(z.object({ orderId: z.string(), event: z.string() })),
  posting: z
    .object({
      amountMinor: z.string().transform((value) => BigInt(value)),
      posted: z.boolean(),
      date: z.string().nullable(),
      purchaser: z.string().nullable(),
      merchantVendors: z.array(z.string()),
      allocatedElsewhere: z.boolean(),
      rivalPostings: z.number(),
      rivalOrders: z.number(),
    })
    .nullable(),
  overridden: z.boolean(),
});

/**
 * What each corrected proof still needs before current evidence proves its
 * destination, by fact id; an empty list is proven. Only an Order
 * observation moving to a bank event can be proven here. The accepted
 * binding and the stored allocation prove nothing: each fact is read against
 * the vendor order reference its destination Purchase retains and the bank's
 * own posting, on the caller's transaction.
 */
export async function orderProofDependencies(
  q: Pick<RepositoryQueryClient, "execute" | "select">,
  corrections: readonly { fact: { kind: string; id: string }; to: string }[],
): Promise<Map<string, OrderProofDependency[]>> {
  const result = new Map<string, OrderProofDependency[]>(
    corrections.map(({ fact }) => [fact.id, ["source"]]),
  );
  const destinations = new Map(
    corrections.flatMap(({ fact, to }) =>
      fact.kind === orderEvidence.kind ? [[fact.id, to] as const] : [],
    ),
  );
  const orders = destinations.size
    ? await q
        .select()
        .from(sourceOrderObservation)
        .where(
          inArray(
            sourceOrderObservation.id,
            canonicalUuids([...destinations.keys()]),
          ),
        )
    : [];
  if (!orders.length) return result;
  const facts = orders.map((order) => {
    const candidate = order.extraction.candidate;
    return {
      id: order.id,
      destination: destinations.get(order.id)!,
      event: orderEventKey(order),
      printed: candidate?.orderId ?? "",
      ordered: candidate?.orderedAt?.slice(0, 10) ?? null,
    };
  });
  const day = sql.raw(String(POSTING_WINDOW_DAYS));
  const purchaseEntity = "purchase" satisfies ShortcodeEntity;
  const kinds = financialTransactionKind.enum;
  const statuses = financialTransactionStatus.enum;
  const charge = sql.join([sql`${kinds.purchase}`, sql`${kinds.fee}`], sql`, `);
  const recorded = sql.join(
    [statuses.observed, statuses.pending, statuses.posted].map(
      (status) => sql`${status}`,
    ),
    sql`, `,
  );
  const date = (value: ReturnType<typeof sql>) =>
    sql`CASE WHEN ${value} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(${value}, 10)::date END`;
  const destinationPurchase = (purchaseId: ReturnType<typeof sql>) =>
    sql`EXISTS (SELECT 1 FROM "RecordKey" k
      WHERE k.entity = ${purchaseEntity} AND k."entityId" = ${purchaseId}
        AND k."scopeKind" = 'purchaseEvent' AND k."scopeKey" = c.destination
        AND k."rejectedAt" IS NULL AND k."mergedAt" IS NULL)`;
  const namesAnotherPurchase = sql`d.kind = ${decisionKind.enum.set} AND NOT EXISTS (
    SELECT 1 FROM "Purchase" p
    WHERE (p.id::text = lower(coalesce(d.value->>'purchaseId', d.value #>> '{}'))
      OR p.shortcode = upper(d.value #>> '{}'))
      AND ${notDeleted("p")} AND ${destinationPurchase(sql`p.id`)})`;
  const rows = await q.execute<z.input<typeof orderProofRow>>(sql`
    SELECT c.id,
      NOT EXISTS (SELECT 1 FROM "SourceOrderObservation" r
        WHERE r."ledgerPartyId" IS NOT DISTINCT FROM o."ledgerPartyId" AND r."orderKey" = o."orderKey"
          AND (r."createdAt", r.id) > (o."createdAt", o.id))
      AND NOT EXISTS (SELECT 1 FROM "Decision" d
        WHERE d.channel = ${decisionChannel.enum.assignment} AND d.subject = c.event
          AND d.kind = ${decisionKind.enum.set} AND d.field LIKE 'source-head:%'
          AND d.value->'supersedes' ? c.id) AS head,
      coalesce((SELECT account."ledgerPartyId"
        FROM (SELECT d.kind, d.value FROM "Decision" d
          WHERE d.channel = ${decisionChannel.enum.assignment}
            AND d.subject = 'purchaseEvent:' || c.event AND d.slot = 'vendorAccountId'
          ORDER BY d.at DESC, d.id DESC LIMIT 1) choice
        JOIN "VendorAccount" account ON account.id::text = lower(choice.value #>> '{}')
          AND ${notDeleted("account")}
        WHERE choice.kind = ${decisionKind.enum.set}), o."ledgerPartyId") AS purchaser,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('orderId', p."orderId", 'event', k."scopeKey")), '[]'::jsonb)
        FROM "Purchase" p
        JOIN "RecordKey" k ON k.entity = ${purchaseEntity} AND k."entityId" = p.id
          AND k."scopeKind" = 'purchaseEvent' AND k."rejectedAt" IS NULL AND k."mergedAt" IS NULL
        WHERE ${notDeleted("p")} AND p."vendorId" = o."vendorId"
          AND strpos(upper(c.printed), upper(btrim(p."orderId", ' #'))) > 0) AS purchases,
      CASE WHEN t.id IS NOT NULL THEN jsonb_build_object(
        'amountMinor', t."amountMinor"::text,
        'posted', t.status = ${financialTransactionStatus.enum.posted},
        'date', t.date::text,
        'purchaser', CASE
          WHEN t.owner_kind = ${ledgerPartyKind.enum.member} THEN t.owner
          WHEN t.owner_kind = ${ledgerPartyKind.enum.household} AND t.account_kind = ${financialAccountIdentityKind.enum.credit_card}
            AND ${soleCardAccessSql(sql`t."authorizedUsers"`, sql`c.ordered`)}
            AND ${soleCardAccessSql(sql`t."authorizedUsers"`, sql`t.date`)}
            THEN t.holder END,
        'merchantVendors', (SELECT coalesce(jsonb_agg(v.id), '[]'::jsonb) FROM "Vendor" v
          WHERE ${notDeleted("v")} AND btrim(coalesce(t.merchant, '')) <> ''
            AND EXISTS (SELECT 1 FROM unnest(array_prepend(v.name, v.aliases)) alias
              WHERE lower(regexp_replace(btrim(alias), '\\s+', ' ', 'g'))
                = lower(regexp_replace(btrim(t.merchant), '\\s+', ' ', 'g')))),
        'allocatedElsewhere', EXISTS (SELECT 1 FROM "FinancialTransactionAllocation" allocation
          WHERE allocation."transactionId" = t.id AND ${notDeleted("allocation")}
            AND NOT ${destinationPurchase(sql`allocation."purchaseId"`)}),
        'rivalPostings', (SELECT count(*)::int FROM "FinancialTransaction" r
          WHERE r."amountMinor" = t."amountMinor" AND r.id <> t.id AND ${notDeleted("r")}
            AND r.kind IN (${charge}) AND r.status IN (${recorded})
            AND coalesce(r."transactionDate", r."postedDate")
              BETWEEN least(c.ordered, t.date) - ${day} AND greatest(c.ordered, t.date) + ${day}),
        'rivalOrders', (SELECT count(DISTINCT (r."ledgerPartyId", r."orderKey"))::int
          FROM "SourceOrderObservation" r
          CROSS JOIN LATERAL (SELECT ${date(sql`r.extraction->'candidate'->>'orderedAt'`)} AS ordered) placed
          WHERE (r."ledgerPartyId", r."orderKey") <> (o."ledgerPartyId", o."orderKey")
            AND round((r.extraction->'candidate'->>'printedGrandTotal')::numeric * 100) = t."amountMinor"
            AND (placed.ordered IS NULL OR placed.ordered
              BETWEEN least(c.ordered, t.date) - ${day} AND greatest(c.ordered, t.date) + ${day}))
      ) END AS posting,
      EXISTS (SELECT 1 FROM (
          SELECT DISTINCT ON (d.subject, d.channel, d.slot) d.*
          FROM "Decision" d
          WHERE (d.channel = ${decisionChannel.enum.identity}
              AND (d.subject = c.event OR d.other = c.event))
            OR (d.channel = ${decisionChannel.enum.assignment} AND d.slot = 'purchaseId'
              AND d.subject IN (c.event, 'purchaseEvent:' || c.event))
          ORDER BY d.subject, d.channel, d.slot, d.at DESC, d.id DESC) d
        WHERE CASE
          WHEN d.channel = ${decisionChannel.enum.assignment} THEN ${namesAnotherPurchase}
          WHEN c.posting IN (d.subject, d.other) THEN d.kind = ${decisionKind.enum.distinct}
          ELSE d.kind = ${decisionKind.enum.same} AND (d.subject LIKE ${recordSubject("financialTransaction", "%")}
            OR d.other LIKE ${recordSubject("financialTransaction", "%")}) END)
      OR EXISTS (SELECT 1 FROM "Decision" d
        WHERE d.channel = ${decisionChannel.enum.assignment} AND d.field LIKE 'link:%'
          AND d.subject = 'email:' || o."emailId"
          AND d."actorKind" <> ${decisionActorKind.enum.system}
          AND d.kind=${"set"} AND d.value->>'decision'=${"linked"}
          AND ${namesAnotherPurchase}
          AND NOT EXISTS (SELECT 1 FROM "Decision" newer WHERE newer.subject=d.subject
            AND newer.channel=d.channel AND newer.slot=d.slot AND (newer.at,newer.id)>(d.at,d.id))) AS overridden
    FROM (SELECT f.id, f.destination, f.event, f.printed, f.ordered::date AS ordered,
        ${recordSubject("financialTransaction", "")} || f.destination AS posting
      FROM jsonb_to_recordset(${JSON.stringify(facts)}::jsonb)
        AS f(id text, destination text, event text, printed text, ordered text)) c
    JOIN "SourceOrderObservation" o ON o.id = c.id::uuid
    LEFT JOIN LATERAL (
      SELECT t.id, t."amountMinor", t.status, t.merchant,
        coalesce(t."transactionDate", t."postedDate") AS date,
        account."authorizedUsers", account.identity->>'kind' AS account_kind,
        owner.id AS owner, owner.kind AS owner_kind, holder.id AS holder
      FROM "FinancialTransaction" t
      JOIN "FinancialAccount" account ON account.id = t."accountId" AND ${notDeleted("account")}
      LEFT JOIN "LedgerParty" owner ON owner.id = account."ledgerPartyId" AND ${notDeleted("owner")}
      LEFT JOIN "LedgerParty" holder
        ON holder.id = ${effectiveFieldSql("financialAccount", "primaryCardholderId", "account")}
        AND ${notDeleted("holder")} AND holder.kind = ${ledgerPartyKind.enum.member}
      WHERE t.id = CASE WHEN c.destination ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN c.destination::uuid END
        AND ${notDeleted("t")} AND t.kind IN (${charge}) AND t."amountMinor" > 0
    ) t ON true`);
  const reads = new Map(
    z
      .array(orderProofRow)
      .parse(rows.rows)
      .map((row) => [row.id, row]),
  );
  for (const order of orders) {
    const read = reads.get(order.id);
    if (!read) continue;
    const candidate = order.extraction.candidate;
    const orderRef = candidate?.orderId
      ? normalizeOrderKey(candidate.orderId)
      : null;
    result.set(
      order.id,
      orderProofGaps(
        {
          ...read,
          orderRef,
          totalMinor:
            candidate?.printedGrandTotal == null
              ? null
              : moneyToMinor(candidate.printedGrandTotal),
          usd: candidate?.currency === "USD",
          refund: candidate?.sourceEvent === "refunded",
          orderedOn: candidate?.orderedAt?.slice(0, 10) ?? null,
          vendorId: order.vendorId,
          refEvents: read.purchases.flatMap((purchase) =>
            orderRef && normalizeOrderKey(purchase.orderId) === orderRef
              ? [purchase.event]
              : [],
          ),
        },
        destinations.get(order.id)!,
      ),
    );
  }
  return result;
}
