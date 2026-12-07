import {
  allocationRecords,
  attributionRecords,
  bookingVendors,
  expenseRecords,
  purchaseRecords,
  restorePurchaseValues,
} from "~/server/domains/financial-transaction/repo/purchase-event-records";
import {
  recordSubject,
  type ColumnRef,
  type Pure,
} from "~/server/kernel/declare";

export const purchaseEventTargets = [
  purchaseRecords,
  expenseRecords,
  allocationRecords,
  attributionRecords,
  bookingVendors,
];

/**
 * A record this scope owns but no longer lists was rejected or merged away:
 * its seed never writes again, so it plans no spending or settlement.
 */
export function rejectedRecord(c: Pure, target: ColumnRef, naturalKey: string) {
  return (
    c.recordId(target, naturalKey) !== null &&
    !c.existing(target).includes(naturalKey)
  );
}

function purchaseValuesWithDecisions(
  c: Pure,
  target: ColumnRef,
  id: string,
  values: Parameters<Pure["record"]>[2],
  provenance: Record<string, string>,
) {
  const desired = { ...values };
  for (const [field, decision] of c.assignments(
    recordSubject(target.entity ?? target.name, id),
  )) {
    if (!target.columns.includes(field)) continue;
    Object.assign(
      desired,
      restorePurchaseValues({
        [field]: decision.kind === "none" ? null : decision.value,
      }),
    );
    provenance[field] = decision.id;
  }
  const references = {
    vendorId: "vendor",
    vendorAccountId: "vendorAccount",
    purchaserOverrideId: "ledgerParty",
    defaultProjectId: "project",
    projectId: "project",
    spendingCategoryId: "spendingCategory",
    productId: "product",
    purchaseId: "purchase",
    transactionId: "financialTransaction",
    expenseId: "expense",
    ledgerPartyId: "ledgerParty",
  } as const;
  for (const [field, entity] of Object.entries(references)) {
    const reference = desired[field];
    if (typeof reference === "string")
      desired[field] = c.reference(entity, reference);
  }
  return desired;
}

export function recordPurchaseValue(
  c: Pure,
  target: ColumnRef,
  naturalKey: string,
  values: Parameters<Pure["record"]>[2],
  provenance: Record<string, string> = {},
  options: { authored?: boolean; clearUnlinkedQuantity?: boolean } = {},
) {
  const identity = c.identity(target, naturalKey);
  const desired = purchaseValuesWithDecisions(
    c,
    target,
    identity.id,
    values,
    provenance,
  );
  if (
    options.clearUnlinkedQuantity &&
    "productId" in desired &&
    !desired.productId
  )
    desired.productQuantity = null;
  return c.record(target, naturalKey, desired, {
    provenance,
    authored: options.authored,
  });
}

/** A source refusal retains records while still applying explicit member field decisions. */
export function retainPurchaseValue(
  c: Pure,
  target: ColumnRef,
  naturalKey: string,
) {
  const identity = c.identity(target, naturalKey);
  if (c.existing(target).includes(naturalKey)) {
    const provenance: Record<string, string> = {};
    const values = purchaseValuesWithDecisions(
      c,
      target,
      identity.id,
      {},
      provenance,
    );
    if ("productId" in values && !values.productId)
      values.productQuantity = null;
    if (Object.keys(values).length)
      c.patch(target, identity.id, values, { provenance });
  }
  c.retire(target, naturalKey, "keep");
}
