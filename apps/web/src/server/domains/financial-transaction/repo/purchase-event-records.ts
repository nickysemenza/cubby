import { systemActor } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { withTransaction } from "~/server/db/helpers/core";
import {
  expense,
  expenseAttribution,
  financialTransactionAllocation,
  purchase,
  vendor,
} from "~/server/db/schema";
import { policyRemoval, writes, type Pure } from "~/server/kernel/declare";

export const purchaseRecords = writes(
  purchase,
  [
    "vendorId",
    "vendorAccountId",
    "purchaserOverrideId",
    "defaultProjectId",
    "defaultTrade",
    "spendingCategoryId",
    "spendingCategoryOrigin",
    "lifecycleDisposition",
    "itemizationExpectation",
    "orderId",
    "displayLabel",
    "date",
    "statedTotal",
    "sourceCurrency",
    "sourceStatedTotalMinor",
    "fxStatus",
    "fxRate",
    "fxRateDate",
    "notes",
  ],
  {
    entity: "purchase",
    createOnly: ["runId"],
    review: {
      money: ["statedTotal"],
      ownership: [
        "vendorId",
        "vendorAccountId",
        "purchaserOverrideId",
        "orderId",
      ],
      moneyRecord: true,
    },
    remove: async (tx, ids) =>
      void (await (
        await import("~/server/domains/purchase/repo/purchase")
      ).removePurchases(
        tx,
        ids.map((id) => parseEntityId("purchase", id)),
        systemActor(),
      )),
    merge: async (db, { keepId, loserIds, actor }) => {
      const { foldChargeContents } =
        await import("~/server/domains/purchase/repo/purchase");
      await withTransaction(db, async (tx) => {
        for (const id of loserIds)
          await foldChargeContents(
            tx,
            parseEntityId("purchase", id),
            parseEntityId("purchase", keepId),
            actor,
          );
      });
    },
  },
);

export const expenseRecords = writes(
  expense,
  [
    "name",
    "cost",
    "sourceCurrency",
    "sourceCostMinor",
    "date",
    "lineKind",
    "lineBasis",
    "costType",
    "trade",
    "url",
    "notes",
    "future",
    "projectId",
    "productId",
    "productQuantity",
    "purchaseId",
    "spendingCategoryId",
    "economicRole",
    "bookingTransactionCode",
  ],
  {
    entity: "expense",
    review: {
      money: ["cost", "costType", "lineKind", "lineBasis", "economicRole"],
      ownership: ["productId", "purchaseId"],
      moneyRecord: true,
    },
    remove: async (tx, ids) =>
      void (await (
        await import("~/server/domains/expense/repo/crud")
      ).removeExpensesWithPurchaseEffects(
        tx,
        ids.map((id) => parseEntityId("expense", id)),
        systemActor(),
      )),
  },
);

export const allocationRecords = writes(
  financialTransactionAllocation,
  ["transactionId", "purchaseId", "amountMinor", "confirmsMerchant"],
  {
    review: {
      money: ["amountMinor"],
      ownership: ["transactionId", "purchaseId"],
      moneyRecord: true,
    },
  },
);
export const attributionRecords = writes(
  expenseAttribution,
  ["expenseId", "role", "ledgerPartyId", "weight"],
  { review: { money: [], ownership: ["expenseId", "ledgerPartyId"] } },
);
const vendorCreation = z.object({
  name: z.string(),
  aliases: z.array(z.string()),
});

export const bookingVendors = writes(vendor, [], {
  entity: "vendor",
  review: { money: [], ownership: [] },
  remove: policyRemoval("vendor"),
  createOnly: ["name", "aliases"],
  coalesceUpdate: (column, values) =>
    column === "aliases"
      ? [
          ...new Set(
            values.flatMap((value) => z.array(z.string()).parse(value)),
          ),
        ].sort()
      : undefined,
  coalesceCreation(values) {
    const proposed = values.map((value) => vendorCreation.parse(value));
    const name = proposed[0]!.name;
    return {
      name,
      aliases: [
        ...new Set(
          proposed.flatMap((value) => [
            ...value.aliases,
            ...(value.name === name ? [] : [value.name]),
          ]),
        ),
      ].sort(),
    };
  },
});

export const purchaseEventTables = {
  purchase: { table: purchase, target: purchaseRecords },
  expense: { table: expense, target: expenseRecords },
  FinancialTransactionAllocation: {
    table: financialTransactionAllocation,
    target: allocationRecords,
  },
  ExpenseAttribution: { table: expenseAttribution, target: attributionRecords },
} as const;
export type PurchaseEventTable = keyof typeof purchaseEventTables;

/** Exact minor units enter retained JSON as decimal strings. */
export function restorePurchaseValues(values: Parameters<Pure["record"]>[2]) {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      ["cost", "statedTotal", "amountMinor"].includes(key) &&
      typeof value === "string"
        ? BigInt(value)
        : value,
    ]),
  );
}
