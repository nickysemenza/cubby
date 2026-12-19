import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import { describe, expect, it } from "vite-plus/test";

import { purchaseUpdateMoneyScopes } from "./purchase";

const PURCHASE_ID = parseEntityId(
  "purchase",
  "00000000-0000-4000-8000-000000000101",
);

describe("purchaseUpdateMoneyScopes", () => {
  it("returns record-scoped purchase lock for Purchase-local fields", () => {
    const safePayloads: PurchaseUpdateData[] = [
      {},
      { notes: "Synthetic note" },
      { displayLabel: "Synthetic label" },
      { defaultOutingId: parseShortcodeFor("outing", "OUT-AAAAA") },
      { defaultOutingId: null },
      { itemizationExpectation: "required" },
      { itemizationExpectation: null },
      {
        notes: "Combined safe edit",
        displayLabel: "Combined label",
        defaultOutingId: null,
        itemizationExpectation: "not_expected",
        vendorId: undefined,
        orderId: undefined,
      },
    ];

    for (const payload of safePayloads) {
      expect(purchaseUpdateMoneyScopes(PURCHASE_ID, payload)).toEqual([
        `purchase:${PURCHASE_ID}`,
      ]);
    }
  });

  it("retains exclusive cubby:money for identity, financial, FX, account, purchaser, inherited-policy, lifecycle, and document edits", () => {
    const exclusivePayloads: PurchaseUpdateData[] = [
      { vendorId: parseShortcodeFor("vendor", "VEN-AAAAA") },
      { orderId: "ORD-1001" },
      { orderId: null },
      { vendorAccountId: parseShortcodeFor("vendorAccount", "VACCT-AAAAA") },
      { vendorAccountId: null },
      { purchaserOverrideId: parseShortcodeFor("ledgerParty", "LPY-AAAAA") },
      { purchaserOverrideId: null },
      {
        spendingCategoryId: parseShortcodeFor("spendingCategory", "SPC-AAAAA"),
      },
      { spendingCategoryId: null },
      { defaultProjectId: parseShortcodeFor("project", "PRJ-AAAAA") },
      { defaultProjectId: null },
      { defaultTrade: "building" },
      { defaultTrade: null },
      { date: "2026-04-01" },
      { statedTotal: 42.5 },
      { statedTotal: null },
      { sourceCurrency: "EUR" },
      { sourceStatedTotalMinor: 4250 },
      { fxStatus: "manual" },
      { fxRate: 1.1 },
      { fxRateDate: "2026-04-01" },
      { lifecycleDisposition: "cancelled" },
      {
        cancellationOffsets: [
          {
            originalId: parseShortcodeFor("expense", "EXP-AAAAA"),
            reversalId: parseShortcodeFor("expense", "EXP-BBBBB"),
          },
        ],
      },
      { undoCancellation: "synthetic-entry-key" },
      { pendingImageIds: [parseShortcodeFor("image", "IMG-AAAAA")] },
      { removeImageIds: [parseShortcodeFor("image", "IMG-AAAAA")] },
      { imageOrder: [parseShortcodeFor("image", "IMG-AAAAA")] },
      // Mixing a safe field with an exclusive field still requires exclusive lock.
      { notes: "Safe note", orderId: "ORD-2002" },
      { notes: "Safe note", statedTotal: 19.99 },
      {
        notes: "Safe note",
        spendingCategoryId: parseShortcodeFor("spendingCategory", "SPC-AAAAA"),
      },
      {
        notes: "Safe note",
        defaultProjectId: parseShortcodeFor("project", "PRJ-AAAAA"),
      },
      { notes: "Safe note", defaultTrade: "electrical" },
    ];

    for (const payload of exclusivePayloads) {
      expect(purchaseUpdateMoneyScopes(PURCHASE_ID, payload)).toBeUndefined();
    }
  });
});
