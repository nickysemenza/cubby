/** Web-only first-screen facts. Other columns follow their declared order. */
const priorities: Readonly<Record<string, readonly string[]>> = {
  financialTransaction: ["amount", "transactionDate", "accountId", "status"],
  sourceTransactionRecord: [
    "source",
    "statementDate",
    "rawDescription",
    "amount",
    "transactionId",
    "matchState",
  ],
  vendor: ["spendingProfile", "latestPurchaseDate", "purchaseCount"],
  project: ["status", "taskProgress", "startDate"],
  purchase: [
    "vendorId",
    "date",
    "statedTotal",
    "reconciliation",
    "financialReconciliation",
  ],
  imageJob: ["imageId", "state", "attempts", "lastError"],
  "usda-food": [
    "foodInfo-data_type",
    "nutritionInfo",
    "brandOwner",
    "linkedProducts",
    "fdc_id",
  ],
  shipment: [
    "purchaserId",
    "vendorId",
    "deliveryStatus",
    "expectedDeliveryWindow",
    "purchaseId",
  ],
  shopOrder: [
    "vendorId",
    "deliveryStatus",
    "placedAt",
    "total",
    "linkedPurchaseId",
  ],
  financialAccount: ["sourceAliases", "transactionCount"],
  image: ["images", "status", "capturedAt", "capturedByPartyId"],
  task: ["status", "dueDate", "assigneeId", "projectId"],
  planting: ["status", "locationId", "sowedOn", "expectedHarvestStart"],
  product: [
    "paidPrices",
    "unitPrice",
    "primaryPlacement",
    "categoryId",
    "owners",
  ],
  expense: ["date", "cost", "purchaseId"],
  inventory: ["amount", "location", "ownerLedgerPartyId"],
  gardenEntry: ["observedOn", "kind", "locationId", "notes"],
  run: ["displayStatus", "whyLine", "activityAt", "progressMeter"],
};

export function adaptiveColumnPriority(entity: string): readonly string[] {
  return priorities[entity] ?? [];
}
