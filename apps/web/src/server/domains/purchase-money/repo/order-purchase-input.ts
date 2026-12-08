import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { isActiveRecordKey } from "~/server/db/helpers/record-key";
import { requestedRows } from "~/server/db/helpers/requested";
import { decision } from "~/server/db/kernel-schema";
import { recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
  purchasePaymentEvidence,
  entityAttachment,
  entityExternalId,
  entityLink,
  shipment,
  sourceOrderObservation,
  spendingCategory,
  vendor,
  email,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  accountCore,
  expenseAttributions,
  orderPayments,
  purchaseAllocations,
  purchaseExpenses,
  bookingAttachments,
  bookingExternalIds,
  bookingLinks,
  purchaseShipments,
  unlinkedProductExpenses,
  purchasePayments,
  vendorIdentityRows,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { parseMailSourceKey } from "~/server/domains/mail/repo/retained-mail";
import {
  orderBookingInput,
  orderDateFallsBackToReceipt,
} from "~/server/domains/purchase-money/policy/order-booking";
import {
  orderEventKey,
  sameOrderOriginal,
} from "~/server/domains/purchase-money/policy/payment-keys";
import { recordedAttributionMargins } from "~/server/domains/purchase-money/policy/replacement-attributions";
import { acceptedOrdersBoundTo } from "~/server/domains/purchase-money/repo/accepted-order-read";
import {
  orderClaimPurchaseKey,
  orderEvidence,
  withOrderVendors,
} from "~/server/domains/purchase-money/repo/order-evidence";
import type {
  Input,
  PurchaseEventBankInput,
} from "~/server/domains/purchase-money/repo/purchase-event-input";
import { unpricedForeignExpenseSql } from "~/server/domains/purchase-money/repo/writer-policy";
import type { Binding, ScopeReads } from "~/server/kernel/declare";
import { decisionKey, rowKey, scopeOwnerKey } from "~/server/kernel/keys";
import { effectiveBindings } from "~/server/kernel/reads";

const unique = <T extends { id: string }>(rows: readonly T[]): T[] => [
  ...new Map(rows.map((row) => [row.id, row])).values(),
];

/**
 * The live survivor of each merged Purchase among `ids`, following merge
 * redirects through Entity identities. Unmerged ids are left out.
 */
async function purchaseSurvivors(
  reads: ScopeReads,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const survivors = new Map<string, string>();
  if (!ids.length) return survivors;
  const identities = new Map<string, { mergedIntoId: string | null }>();
  let pending = [...new Set(ids)];
  while (pending.length) {
    const rows = await reads.rows(entityIdentity, pending);
    for (const [id, row] of rows) identities.set(id, row);
    pending = [...rows.values()].flatMap((row) =>
      row.mergedIntoId && !identities.has(row.mergedIntoId)
        ? [row.mergedIntoId]
        : [],
    );
  }
  for (const id of ids) {
    const visited = new Set<string>([id]);
    let current = identities.get(id)?.mergedIntoId ?? null;
    let survivor: string | null = null;
    while (current && !visited.has(current)) {
      visited.add(current);
      survivor = current;
      current = identities.get(current)?.mergedIntoId ?? null;
    }
    if (survivor) survivors.set(id, survivor);
  }
  return survivors;
}

async function bookingDependents(reads: ScopeReads, ids: string[]) {
  const [attachments, externalIds, links] = await Promise.all([
    reads.lookup(entityAttachment, bookingAttachments, ids),
    reads.lookup(entityExternalId, bookingExternalIds, ids),
    reads.lookup(entityLink, bookingLinks, ids),
  ]);
  return [
    ...new Set([
      ...attachments.filter((row) => !row.deletedAt).map((row) => row.entityId),
      ...externalIds.filter((row) => !row.deletedAt).map((row) => row.entityId),
      ...links
        .filter((row) => !row.deletedAt)
        .flatMap((row) => [row.fromEntityId, row.toEntityId]),
    ]),
  ];
}

/** Read the same source-backed pricing exemption used by booking preview. */
async function carriedExpenseIds(
  reads: ScopeReads,
  expenses: Input["expenses"],
) {
  const pending = expenses.filter(
    (row) => !row.deletedAt && row.cost === null && row.purchaseId,
  );
  if (!pending.length) return [];
  const purchaseIds = [...new Set(pending.map((row) => row.purchaseId!))];
  // Ownership and roster revisions precede the derived provenance read. A
  // binding move to this Purchase raises its record key, even if its fields stay equal.
  const owners = await reads.select(
    recordKey,
    purchaseIds.map((id) => `record:purchase:${id}`),
    sql`${recordKey.entity}=${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)} AND ${recordKey.scopeKind}='purchaseEvent'
      AND ${recordKey.entityId}=ANY(${textArrayParam(purchaseIds)}::uuid[])`,
  );
  const sources = await reads.prepare([], async (database) => {
    const orders = acceptedOrdersBoundTo(
      (id) => sql`${id}=ANY(${textArrayParam(purchaseIds)}::uuid[])`,
    );
    return repositoryQueries(database)
      .select({
        id: orders.id,
        ledgerPartyId: orders.ledgerPartyId,
        vendorId: orders.vendorId,
        orderKey: orders.orderKey,
        orderScopeKey: orders.orderScopeKey,
        extraction: sql<{
          candidate: { orderId: string | null };
        }>`jsonb_build_object('candidate', jsonb_build_object('orderId', ${orders.extraction}#>'{candidate,orderId}'))`,
        sourceKind: orders.sourceKind,
        sourceExternalKey: orders.sourceExternalKey,
        sourceClaimId: orders.sourceClaimId,
      })
      .from(orders);
  });
  await reads.rows(
    sourceOrderObservation,
    sources.map((row) => row.id),
  );
  await reads.bindings({
    facts: sources.map((row) => ({ kind: "orderObservation", id: row.id })),
  });
  const subjects = [
    ...new Set(
      [
        ...owners.map((row) => row.scopeKey),
        ...sources.map((row) => orderEventKey(row)),
      ].map((key) => `purchaseEvent:${key}`),
    ),
  ];
  await reads.selectIds(
    decision,
    subjects.map(decisionKey),
    sql`${decision.subject}=ANY(${textArrayParam(subjects)})`,
  );
  return (
    await reads.selectIds(
      expense,
      expenses.map((row) => rowKey("Expense", row.id)),
      sql`${expense.id}=ANY(${textArrayParam(pending.map((row) => row.id))}::uuid[])
      AND ${unpricedForeignExpenseSql({
        id: sql`${expense.id}`,
        purchaseId: sql`${expense.purchaseId}`,
        lineKind: sql`${expense.lineKind}`,
        cost: sql`${expense.cost}`,
      })}`,
    )
  ).map((row) => row.id);
}

/**
 * Accepted orders no other binding names and this computation could not read,
 * with the accepted payments whose evidence names one of them. The fact reads
 * wake the scope when another binding of either is added or withdrawn.
 */
async function unreadAcceptedBindings(
  reads: ScopeReads,
  accepted: readonly Binding[],
  observations: readonly { id: string }[],
): Promise<Input["unreadAccepted"]> {
  const orders = accepted.filter(
    (row) =>
      row.fact.kind === orderEvidence.kind &&
      !observations.some((observation) => observation.id === row.fact.id),
  );
  if (!orders.length) return [];
  const payments = accepted.filter(
    (row) => row.fact.kind === "retainedPayment",
  );
  const [named, evidence] = await Promise.all([
    reads.bindings({ facts: [...orders, ...payments].map((row) => row.fact) }),
    reads.rows(
      purchasePaymentEvidence,
      payments.map((row) => row.fact.id),
    ),
  ]);
  const sole = (row: Binding) =>
    !named.some(
      (other) =>
        other.basis !== "baseline" &&
        other.fact.kind === row.fact.kind &&
        other.fact.id === row.fact.id,
    );
  const kept = orders.filter(sole);
  const legacy = [...evidence.values()].flatMap((payment) =>
    !payment.orderObservationId && payment.sourceClaimId && payment.purchaseId
      ? [{ claim: payment.sourceClaimId, purchase: payment.purchaseId }]
      : [],
  );
  const links = requestedRows(
    legacy,
    { claim: "uuid", purchase: "uuid" },
    "accepted_payment_origins",
  );
  const origins =
    kept.length && legacy.length
      ? await reads.select(
          sourceOrderObservation,
          legacy.map(({ claim, purchase }) =>
            orderClaimPurchaseKey(claim, purchase),
          ),
          sql`EXISTS (SELECT 1 FROM ${links.from}
          WHERE ${sourceOrderObservation.sourceClaimId} = ${links.col("claim")}
            AND ${sourceOrderObservation.purchaseId} = ${links.col("purchase")})`,
        )
      : [];
  const namesKeptOrder = (row: Binding) => {
    const payment = evidence.get(row.fact.id);
    if (!payment) return false;
    const matches = payment.orderObservationId
      ? [payment.orderObservationId]
      : origins
          .filter(
            (o) =>
              o.sourceClaimId === payment.sourceClaimId &&
              o.purchaseId === payment.purchaseId,
          )
          .map((o) => o.id);
    return (
      matches.length === 1 && kept.some((order) => order.fact.id === matches[0])
    );
  };
  return [
    ...kept,
    ...payments.filter((row) => sole(row) && namesKeptOrder(row)),
  ].map(({ fact, eventKey }) => ({ fact, eventKey }));
}

/** Follow only this event's accepted facts, bindings and stored money graph. */
export async function loadOrderPurchaseInput(
  reads: ScopeReads,
  input: PurchaseEventBankInput,
  productReferences: readonly string[],
  {
    eventBindings,
    storedBindings,
  }: { eventBindings: Binding[]; storedBindings: Binding[] },
): Promise<Input> {
  const [facts, boundOrders, boundPayments] = await Promise.all([
    // Only an order scope key names order observations; a bank-keyed event
    // reaches its orders through its bindings.
    reads.facts(
      orderEvidence,
      input.key.startsWith("order:") ? [input.key] : [],
    ),
    reads.rows(
      sourceOrderObservation,
      eventBindings.flatMap((row) =>
        row.fact.kind === "orderObservation" ? [row.fact.id] : [],
      ),
    ),
    reads.rows(
      purchasePaymentEvidence,
      eventBindings.flatMap((row) =>
        row.fact.kind === "retainedPayment" ? [row.fact.id] : [],
      ),
    ),
  ]);
  const paymentOrders = await reads.rows(
    sourceOrderObservation,
    [...boundPayments.values()].flatMap((row) =>
      row.orderObservationId ? [row.orderObservationId] : [],
    ),
  );
  const captures = await withOrderVendors(
    reads,
    unique([
      ...(facts.get(input.key) ?? []),
      ...boundOrders.values(),
      ...paymentOrders.values(),
    ]),
  );
  // A merchant cancellation binds to no payment: the scope booking its order
  // reads it by the order's event key.
  const orderEvents = [...new Set(captures.map(orderEventKey))].filter(
    (key) => key !== input.key,
  );
  const related = orderEvents.length
    ? await reads.facts(orderEvidence, orderEvents)
    : new Map<string, (typeof sourceOrderObservation.$inferSelect)[]>();
  const observations = unique([
    ...captures,
    ...(await withOrderVendors(
      reads,
      [...related.values()]
        .flat()
        .filter(
          (row) =>
            row.extraction.candidate?.sourceEvent === "cancelled" ||
            captures.some((capture) => sameOrderOriginal(row, capture)),
        ),
    )),
  ]);
  const unreadAccepted = await unreadAcceptedBindings(
    reads,
    storedBindings.filter(
      (row) =>
        row.basis === "baseline" &&
        row.scope.kind === "purchaseEvent" &&
        row.scope.key === input.key,
    ),
    observations,
  );
  if (!observations.length)
    return {
      ...input,
      carriedExpenseIds: await carriedExpenseIds(reads, input.expenses),
      orders: [],
      orderBindings: [],
      unreadAccepted,
      lumpAttributions: recordedAttributionMargins({
        expenses: input.expenses.filter(
          (row) => row.lineBasis === "allocation",
        ),
        attributions: input.attributions,
        parties: input.parties,
      }),
    };
  // The bank-input phase already read the expense, allocation and payment
  // indexes of every loaded Purchase through this same scope reader.
  const loadedPurchases = new Set<string>(input.purchases.map((row) => row.id));
  const observedPurchaseIds = new Set<string>(
    observations.flatMap((row) => (row.purchaseId ? [row.purchaseId] : [])),
  );
  const [observedPayments, priorOrderPayments] = await Promise.all([
    reads.lookup(
      purchasePaymentEvidence,
      orderPayments,
      observations.map((row) => row.id),
    ),
    reads.lookup(
      purchasePaymentEvidence,
      purchasePayments,
      [...observedPurchaseIds].filter((id) => !loadedPurchases.has(id)),
    ),
  ]);
  const payments = unique([
    ...input.payments,
    ...boundPayments.values(),
    ...observedPayments,
    ...priorOrderPayments,
  ]);
  const orderBindings = await reads.bindings({
    facts: [
      ...observations.map((row) => ({ kind: orderEvidence.kind, id: row.id })),
      ...payments.map((row) => ({ kind: "retainedPayment", id: row.id })),
    ],
  });
  const effectiveOrderBindings = new Map(
    effectiveBindings(orderBindings)
      .filter((binding) => binding.fact.kind === "orderObservation")
      .map((binding) => [binding.fact.id, binding]),
  );
  const bankIds = [
    ...new Set(
      orderBindings.flatMap((row) =>
        row.eventKey.startsWith("bank:") ? [row.eventKey.slice(5)] : [],
      ),
    ),
  ];
  // Each named purchaseEvent scope's RecordKeys fence under its `owned:` key,
  // so this read fingerprints the scopes it names rather than every RecordKey
  // column, and a batch computes the same inputs as this scope alone.
  const ownerScopeKeys = [
    ...new Set([
      input.key,
      ...orderEvents,
      ...bankIds,
      ...orderBindings.flatMap((binding) =>
        binding.fact.kind === "orderObservation"
          ? [
              binding.basis === "baseline"
                ? binding.scope.key
                : binding.eventKey,
            ]
          : [],
      ),
    ]),
  ];
  const owners = await reads.select(
    recordKey,
    ownerScopeKeys.map((scopeKey) =>
      scopeOwnerKey({ kind: "purchaseEvent", key: scopeKey }),
    ),
    sql`
    ${recordKey.scopeKind} = 'purchaseEvent'
    AND ${recordKey.scopeKey} = ANY(${textArrayParam(ownerScopeKeys)})
  `,
  );
  const referencedPurchaseIds = [
    ...new Set([
      ...observations.flatMap((row) =>
        row.purchaseId ? [row.purchaseId] : [],
      ),
      ...owners.flatMap((row) =>
        row.entity === "purchase" ? [row.entityId] : [],
      ),
    ]),
  ];
  // A referenced Purchase merged away lives on in its survivor, which holds
  // the same Vendor and printed order ID: load it so owner resolution sees
  // the live Purchase instead of inserting a duplicate order identity.
  const survivorOf = await purchaseSurvivors(reads, referencedPurchaseIds);
  const purchaseIds = [
    ...new Set([
      ...input.purchases.map((row) => row.id),
      ...referencedPurchaseIds,
      ...survivorOf.values(),
    ]),
  ];
  const additionalPurchaseIds = purchaseIds.filter(
    (id) => !loadedPurchases.has(id),
  );
  const [
    purchases,
    expenses,
    allocations,
    legacyPayments,
    unlinkedExpenses,
    sourceMail,
    ownedExpenses,
  ] = await Promise.all([
    reads.rows(purchase, purchaseIds),
    reads.lookup(expense, purchaseExpenses, additionalPurchaseIds),
    reads.lookup(
      financialTransactionAllocation,
      purchaseAllocations,
      additionalPurchaseIds,
    ),
    reads.lookup(
      purchasePaymentEvidence,
      purchasePayments,
      additionalPurchaseIds.filter((id) => !observedPurchaseIds.has(id)),
    ),
    reads.lookup(expense, unlinkedProductExpenses, [
      ...new Set([
        ...productReferences,
        ...observations.flatMap((row) =>
          row.productBindings.flatMap((binding) =>
            binding.productId ? [binding.productId] : [],
          ),
        ),
      ]),
    ]),
    reads.rows(
      email,
      observations.flatMap((row) => {
        const candidate = row.extraction.candidate;
        return row.emailId &&
          (!candidate?.orderedAt
            ? orderDateFallsBackToReceipt(row.extraction)
            : (candidate.sourceEvent ?? "confirmation") === "confirmation" &&
              row.sourceKind === "mail_message" &&
              candidate.orderedAt.endsWith("Z"))
          ? [row.emailId]
          : [];
      }),
    ),
    reads.rows(
      expense,
      owners
        .filter((row) => row.entity === "expense" && isActiveRecordKey(row))
        .map((row) => row.entityId),
    ),
  ]);
  const allPurchases = unique([...input.purchases, ...purchases.values()]);
  // A capture whose recorded Purchase lives on under another scope (a legacy
  // booking, or the survivor of a merge) belongs to that scope's booking: read
  // the live owners so the order scope routes it there instead of minting a
  // second Purchase for the same Vendor and printed order ID.
  const recordedTargets = [
    ...new Set(
      observations.flatMap((row) => {
        const id = row.purchaseId
          ? (survivorOf.get(row.purchaseId) ?? row.purchaseId)
          : null;
        return id && allPurchases.some((p) => p.id === id && !p.deletedAt)
          ? [id]
          : [];
      }),
    ),
  ];
  const recordedOwners = recordedTargets.length
    ? (
        await reads.select(
          recordKey,
          recordedTargets.map((id) => `record:purchase:${id}`),
          sql`${recordKey.entity} = ${sqlEnumConstant(entitySchema, entitySchema.enum.purchase)}
            AND ${recordKey.scopeKind} = 'purchaseEvent'
            AND ${recordKey.entityId} = ANY(${textArrayParam(recordedTargets)}::uuid[])`,
        )
      ).filter(isActiveRecordKey)
    : [];
  const allExpenses = unique([
    ...input.expenses,
    ...expenses,
    ...unlinkedExpenses,
    ...ownedExpenses.values(),
  ]);
  const allAllocations = unique([...input.allocations, ...allocations]);
  const [transactions, attributions] = await Promise.all([
    reads.rows(financialTransaction, [
      ...new Set([
        ...bankIds,
        ...allAllocations.map((row) => row.transactionId),
      ]),
    ]),
    reads.lookup(
      expenseAttribution,
      expenseAttributions,
      allExpenses.map((row) => row.id),
    ),
  ]);
  const allTransactions = unique([
    ...input.transactions,
    ...transactions.values(),
  ]);
  const [accounts, vendors, categories] = await Promise.all([
    reads.lookup(financialAccount, accountCore, [
      ...new Set(allTransactions.map((row) => row.accountId)),
    ]),
    reads.lookup(vendor, vendorIdentityRows, [
      ...new Set([
        ...observations.map((row) => row.vendorId),
        ...allPurchases.flatMap((row) => (row.vendorId ? [row.vendorId] : [])),
      ]),
    ]),
    reads.rows(spendingCategory, [
      ...new Set([
        ...allPurchases.flatMap((row) =>
          row.spendingCategoryId ? [row.spendingCategoryId] : [],
        ),
        ...allExpenses.flatMap((row) =>
          row.spendingCategoryId ? [row.spendingCategoryId] : [],
        ),
      ]),
    ]),
  ]);
  const parties = await reads.rows(ledgerParty, [
    ...new Set([
      ...[...accounts.values()].flatMap((row) =>
        row.ledgerPartyId ? [row.ledgerPartyId] : [],
      ),
      // A Purchase's purchaser override can become the charge's purchaser.
      ...allPurchases.flatMap((row) =>
        row.purchaserOverrideId ? [row.purchaserOverrideId] : [],
      ),
    ]),
  ]);
  const allParties = unique([...input.parties, ...parties.values()]);
  const allAttributions = unique([...input.attributions, ...attributions]);
  return {
    ...input,
    orders: observations.map((observation) => {
      const binding = effectiveOrderBindings.get(observation.id);
      const event =
        binding?.basis === "baseline" && binding.scope.kind === "purchaseEvent"
          ? binding.scope.key
          : binding?.eventKey;
      const scope = event?.startsWith("bank:")
        ? event.slice(5)
        : (event ?? orderEventKey(observation));
      const owner = owners.find(
        (row) =>
          row.entity === "purchase" &&
          row.scopeKey === scope &&
          !row.mergedAt &&
          !row.rejectedAt,
      );
      const recordedId = owner?.entityId ?? observation.purchaseId;
      const targetId = recordedId
        ? (survivorOf.get(recordedId) ?? recordedId)
        : null;
      const target = allPurchases.find(
        (row) => row.id === targetId && !row.deletedAt,
      );
      // Without an owner under its own scope, the recorded Purchase's sole
      // live owner is where the capture is booked.
      const recordedScopes = [
        ...new Set(
          recordedOwners
            .filter((row) => row.entityId === target?.id)
            .map((row) => row.scopeKey),
        ),
      ];
      const ownerScope =
        owner?.scopeKey ??
        (recordedScopes.length === 1 ? recordedScopes[0] : undefined);
      const source = parseMailSourceKey(observation.sourceExternalKey);
      const original = observation.emailId
        ? sourceMail.get(observation.emailId)
        : undefined;
      const orderedAt = observation.extraction.candidate?.orderedAt;
      const sameOriginal =
        original &&
        original.mailboxId === source.mailboxId &&
        original.messageId === source.messageId &&
        (!orderedAt ||
          (observation.sourceKind === "mail_message" &&
            !source.attachmentId &&
            original.checksum === observation.checksum));
      return orderBookingInput(observation, {
        purchaseDate: target?.date ?? null,
        receivedAt: sameOriginal ? original.receivedAt : null,
        purchaseOwner:
          target && ownerScope
            ? { id: target.id, scope: ownerScope }
            : undefined,
      });
    }),
    orderBindings,
    unreadAccepted,
    lumpAttributions: recordedAttributionMargins({
      expenses: allExpenses.filter((row) => row.lineBasis === "allocation"),
      attributions: allAttributions,
      parties: allParties,
    }),
    transactions: allTransactions,
    accounts: unique([...input.accounts, ...accounts.values()]),
    parties: allParties,
    purchases: allPurchases,
    expenses: allExpenses,
    carriedExpenseIds: await carriedExpenseIds(reads, allExpenses),
    dependentBookingIds: observations.some(
      (row) => row.extraction.candidate?.sourceEvent === "cancelled",
    )
      ? await bookingDependents(
          reads,
          [...allPurchases, ...allExpenses].map((row) => row.id),
        )
      : [],
    shipmentPurchaseIds: observations.some(
      (row) => row.extraction.candidate?.sourceEvent === "cancelled",
    )
      ? [
          ...new Set(
            (
              await reads.lookup(
                shipment,
                purchaseShipments,
                allPurchases.map((row) => row.id),
              )
            ).flatMap((row) =>
              !row.deletedAt && row.purchaseId ? [row.purchaseId] : [],
            ),
          ),
        ]
      : [],
    allocations: allAllocations,
    attributions: allAttributions,
    vendors: unique([...input.vendors, ...vendors.values()]),
    categories: unique([...input.categories, ...categories.values()]),
    payments: unique([...payments, ...legacyPayments]),
  };
}
