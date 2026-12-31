import type { FinancialReconciliationSummary } from "@cubby/schemas/financial-reconciliation";
import { needsYouQuestionWireSchema } from "@cubby/schemas/needs-you";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFinancialTransactionCompareRows,
  buildProductCompareRows,
  buildPurchaseCompareRows,
  buildVendorCompareRows,
  type FinancialTransactionCompareRecord,
  type LinkedExpenseRecord,
  type ProductCompareRecord,
  type PurchaseCompareRecord,
  type PurchaseLinkedEvidence,
  sameCompareEntity,
  type VendorCompareRecord,
} from "./duplicate-compare-rows";

function envelope<T>(value: T) {
  return {
    current: {
      assignment: null,
      controls: { kind: "readonly" as const, reason: "computed" as const },
    },
    result: {
      kind: "live" as const,
      decision: {
        outcome:
          value === null || value === undefined
            ? { kind: "empty" as const, reason: "unset" as const }
            : { kind: "value" as const, value },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

function makePurchase(
  overrides: Partial<{
    id: string;
    date: string | null;
    displayLabel: string | null;
    orderId: string | null;
    vendorName: string | null;
    vendorId: string | null;
    purchaserId: string | null;
    purchaserOverrideId: string | null;
    statedTotal: number | null;
    expenseTotal: number | null;
    expenseCount: number | null;
    notes: string | null;
    reconciliationLabel: string | null;
    reconciliationStatus: FinancialReconciliationSummary["status"];
    reconciliationTxCount: number;
    reconciliationPostedTotal: number;
    categoryName: string | null;
    projectId: string | null;
  }> = {},
): PurchaseCompareRecord {
  const id = overrides.id ?? "PUR-AAA2";
  const categoryName =
    "categoryName" in overrides ? overrides.categoryName : "Housing";
  return {
    id,
    date: "date" in overrides ? overrides.date : "2026-06-02",
    displayLabel:
      "displayLabel" in overrides ? overrides.displayLabel : "North Unit",
    orderId: "orderId" in overrides ? overrides.orderId : null,
    vendorName:
      "vendorName" in overrides
        ? overrides.vendorName
        : "Synthetic Property Co",
    purchaserId:
      "purchaserId" in overrides ? overrides.purchaserId : "LPY-AAA2",
    purchaserOverrideId:
      "purchaserOverrideId" in overrides
        ? overrides.purchaserOverrideId
        : "LPY-AAA2",
    statedTotal: "statedTotal" in overrides ? overrides.statedTotal : null,
    notes: "notes" in overrides ? overrides.notes : null,
    fields: {
      vendorId: envelope(
        "vendorId" in overrides ? overrides.vendorId : "VEN-AAA2",
      ),
      expenseTotal: envelope(
        "expenseTotal" in overrides ? overrides.expenseTotal : 1500,
      ),
      expenseCount: envelope(
        "expenseCount" in overrides ? overrides.expenseCount : 1,
      ),
      financialReconciliationLabel: envelope(
        "reconciliationLabel" in overrides
          ? overrides.reconciliationLabel
          : "Settled · 1",
      ),
      financialReconciliation: envelope({
        status: overrides.reconciliationStatus ?? "match",
        transactionCount: overrides.reconciliationTxCount ?? 1,
        postedTransactionCount: overrides.reconciliationTxCount ?? 1,
        outstandingTransactionCount: 0,
        postedTotal: overrides.reconciliationPostedTotal ?? 1500,
        projectedTotal: overrides.reconciliationPostedTotal ?? 1500,
        expectedRemainder: 0,
        postedRefundTotal: 0,
        delta: 0,
      }),
      spendingCategorySummary: envelope(
        categoryName
          ? {
              state: "single",
              categories: [
                { id: "SPC-AAA1", name: categoryName, amount: 1500 },
              ],
              lineCount: 1,
              categorizedLineCount: 1,
              uncategorizedLineCount: 0,
              complete: true,
              amountsKnown: true,
            }
          : null,
      ),
      defaultProjectId: envelope(
        "projectId" in overrides ? overrides.projectId : "PRJ-AAA1",
      ),
    },
  } as unknown as PurchaseCompareRecord;
}

describe("sameCompareEntity", () => {
  const baseQuestion = {
    id: "00000000-0000-4000-8000-000000000001",
    clusterKey: "purchaseDuplicate",
    clusterCount: 1,
    prompt: "Are these the same order?",
    createdAt: "2026-06-05T00:00:00.000Z",
    urgency: "alert" as const,
    actions: [
      { id: "distinct", kind: "keep_distinct" as const, label: "Separate" },
    ],
  };

  it("returns the shared entity for same-entity duplicate questions", () => {
    const item = needsYouQuestionWireSchema.parse({
      ...baseQuestion,
      kind: "duplicate_or_conflict",
      primaryRef: { entity: "purchase", id: "PUR-AAA2" },
      secondaryRef: { entity: "purchase", id: "PUR-AAA3" },
    });
    expect(sameCompareEntity(item)).toBe("purchase");
  });

  it("returns null for heterogeneous entity comparisons and non-duplicates", () => {
    const heterogeneous = needsYouQuestionWireSchema.parse({
      ...baseQuestion,
      kind: "duplicate_or_conflict",
      primaryRef: { entity: "vendor", id: "VEN-AAA2" },
      secondaryRef: { entity: "purchase", id: "PUR-AAA3" },
    });
    expect(sameCompareEntity(heterogeneous)).toBeNull();

    const nonDuplicate = needsYouQuestionWireSchema.parse({
      ...baseQuestion,
      kind: "triage_decision",
      primaryRef: { entity: "purchase", id: "PUR-AAA2" },
      secondaryRef: null,
    });
    expect(sameCompareEntity(nonDuplicate)).toBeNull();
  });
});

describe("buildPurchaseCompareRows", () => {
  it("floats purchaser override conflicts first, then ordinary diffs, then matching fields", () => {
    const left = makePurchase({
      id: "PUR-AAA1",
      date: "2026-06-02",
      displayLabel: "North Unit",
      purchaserId: "LPY-AAA1",
      purchaserOverrideId: "LPY-AAA1",
      reconciliationLabel: "Settled · 1",
      reconciliationStatus: "match",
      reconciliationTxCount: 1,
      notes: null,
    });
    const right = makePurchase({
      id: "PUR-AAA2",
      date: "2026-06-01",
      displayLabel: "South Unit · 2026-06 · Member B",
      purchaserId: "LPY-BBB2",
      purchaserOverrideId: "LPY-BBB2",
      reconciliationLabel: "Pending · 0",
      reconciliationStatus: "pending",
      reconciliationTxCount: 0,
      reconciliationPostedTotal: 0,
      notes: "Confirmed separate monthly share.",
    });

    const linked: PurchaseLinkedEvidence = {
      loaded: true,
      expensesTruncated: false,
      transactionsTruncated: false,
      expensesByPurchaseId: new Map<string, LinkedExpenseRecord[]>([
        [
          "PUR-AAA1",
          [
            {
              id: "EXP-AAA1",
              name: "Synthetic Unit · Member A",
              cost: 1500,
              fields: { purchaseId: envelope("PUR-AAA1") },
            } as unknown as LinkedExpenseRecord,
          ],
        ],
        [
          "PUR-AAA2",
          [
            {
              id: "EXP-AAA2",
              name: "Synthetic Unit · Member B",
              cost: 1500,
              fields: { purchaseId: envelope("PUR-AAA2") },
            } as unknown as LinkedExpenseRecord,
          ],
        ],
      ]),
      transactionsByPurchaseId: new Map<
        string,
        FinancialTransactionCompareRecord[]
      >([
        [
          "PUR-AAA1",
          [
            {
              id: "FTX-AAA1",
              amount: 3000,
              rawDescription: "SYNTHETIC PROPERTY",
              allocations: [
                { purchaseId: "PUR-AAA1", amount: 1500 },
                { purchaseId: "PUR-ZZZ9", amount: 1500 },
              ],
              fields: { merchant: envelope("Synthetic Property Co") },
            } as unknown as FinancialTransactionCompareRecord,
          ],
        ],
      ]),
    };

    const rows = buildPurchaseCompareRows([left, right], linked);
    const ids = rows.map((row) => row.id);

    // Purchaser override conflict comes first.
    expect(ids[0]).toBe("purchaser");
    expect(rows[0]?.conflict).toBe(true);
    expect(rows[0]?.differs).toBe(true);

    // Empty-everywhere fields (orderId, statedTotal) are omitted.
    expect(ids).not.toContain("orderId");
    expect(ids).not.toContain("statedTotal");

    // Date row includes day delta note.
    const dateRow = rows.find((row) => row.id === "date");
    expect(dateRow?.differs).toBe(true);
    expect(dateRow?.cells[1]).toEqual({
      kind: "date",
      iso: "2026-06-01",
      note: "1d earlier",
    });

    // Split transaction formats allocated slice "$1,500 of $3,000" and surfaces distinct raw description.
    const txRow = rows.find((row) => row.id === "transactions");
    expect(txRow?.differs).toBe(true);
    expect(txRow?.cells[0]).toEqual({
      kind: "list",
      truncated: false,
      items: [
        {
          kind: "ref",
          entity: "financialTransaction",
          id: "FTX-AAA1",
          label: "Synthetic Property Co",
          trailing: "$1,500 of $3,000",
          detail: "SYNTHETIC PROPERTY",
        },
      ],
    });

    // Identical rows sort after differences.
    const firstMatchIdx = rows.findIndex((row) => !row.differs);
    const lastDiffIdx = rows.findLastIndex((row) => row.differs);
    expect(firstMatchIdx).toBeGreaterThan(lastDiffIdx);
    expect(rows.slice(firstMatchIdx).map((row) => row.id)).toEqual([
      "vendor",
      "expenseTotal",
      "category",
      "project",
    ]);
  });

  it("treats unavailable records as differing rather than equal", () => {
    const left = makePurchase({ id: "PUR-AAA1" });
    const rows = buildPurchaseCompareRows([left, null]);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.differs)).toBe(true);
    expect(rows.every((row) => row.cells[1]?.kind === "unavailable")).toBe(
      true,
    );
  });

  it("marks unequal split allocations, differing expense line counts, and truncated linked rows as differing without dropping partial evidence", () => {
    const left = makePurchase({
      id: "PUR-AAA2",
      expenseTotal: 1500,
      expenseCount: 1,
    });
    const right = makePurchase({
      id: "PUR-AAA3",
      expenseTotal: 1500,
      expenseCount: 3,
    });
    const sharedTx = {
      id: "FTX-AAA2",
      amount: 1500,
      rawDescription: "SYNTHETIC SPLIT",
      allocations: [
        { purchaseId: "PUR-AAA2", amount: 1000 },
        { purchaseId: "PUR-AAA3", amount: 500 },
      ],
      fields: { merchant: envelope("Synthetic Merchant") },
    } as unknown as FinancialTransactionCompareRecord;

    const sharedLinkedBase = {
      loaded: true,
      expensesByPurchaseId: new Map(),
      transactionsByPurchaseId: new Map([
        ["PUR-AAA2", [sharedTx]],
        ["PUR-AAA3", [sharedTx]],
      ]),
    };

    const rows = buildPurchaseCompareRows([left, right], {
      ...sharedLinkedBase,
      expensesTruncated: true,
      transactionsTruncated: true,
    });

    // Differing expense line count marks expenseTotal as differing.
    const expenseTotalRow = rows.find((row) => row.id === "expenseTotal");
    expect(expenseTotalRow?.differs).toBe(true);

    // Truncated transactions row is preserved (not dropped) with truncated flag.
    const txRow = rows.find((row) => row.id === "transactions");
    expect(txRow?.differs).toBe(true);
    expect(txRow?.cells[0]).toMatchObject({ kind: "list", truncated: true });

    // Failed/truncated empty expenses row explicitly reports unavailable rather than vanishing.
    const expensesRow = rows.find((row) => row.id === "expenses");
    expect(expensesRow?.differs).toBe(true);
    expect(expensesRow?.cells).toEqual([
      { kind: "unavailable" },
      { kind: "unavailable" },
    ]);

    // Non-truncated shared tx with unequal allocated amounts still marks differing.
    const exactRows = buildPurchaseCompareRows([left, right], {
      ...sharedLinkedBase,
      expensesTruncated: false,
      transactionsTruncated: false,
    });
    expect(exactRows.find((row) => row.id === "transactions")?.differs).toBe(
      true,
    );
  });

  it("includes Account, Emails, Shipments, and transaction date/raw description details for purchases", () => {
    const order = {
      ...makePurchase({
        id: "PUR-AAA1",
        date: "2026-05-10",
        orderId: "SYNTH-9001",
        expenseTotal: 0,
        expenseCount: 0,
      }),
      emails: [{ id: "EML-AAA1", name: "Order received" }],
      shipments: [{ id: "SHIP-AAA1", name: "Carrier · 12345" }],
    } as unknown as PurchaseCompareRecord;
    const charge = {
      ...makePurchase({
        id: "PUR-AAA2",
        date: "2026-05-12",
        orderId: null,
        expenseTotal: 31.4,
        expenseCount: 1,
      }),
      emails: [{ id: "EML-BBB2", name: "Package dispatched" }],
      shipments: [{ id: "SHIP-BBB2", name: "Carrier · 67890" }],
    } as unknown as PurchaseCompareRecord;

    const rows = buildPurchaseCompareRows([order, charge], {
      loaded: true,
      expensesTruncated: false,
      transactionsTruncated: false,
      expensesByPurchaseId: new Map(),
      transactionsByPurchaseId: new Map([
        [
          "PUR-AAA2",
          [
            {
              id: "FTX-BBB2",
              accountId: "FAC-AAA1",
              accountName: "Synthetic Card ····4242",
              amount: 31.4,
              transactionDate: "2026-05-11",
              postedDate: "2026-05-12",
              rawDescription: "SYNTHETIC STORE #5501",
              allocations: [{ purchaseId: "PUR-AAA2", amount: 31.4 }],
              fields: { merchant: envelope("Synthetic Store") },
            } as unknown as FinancialTransactionCompareRecord,
          ],
        ],
      ]),
    });

    expect(rows.find((row) => row.id === "account")?.cells[1]).toEqual({
      kind: "ref",
      entity: "financialAccount",
      id: "FAC-AAA1",
      label: "Synthetic Card ····4242",
      note: undefined,
    });
    expect(rows.find((row) => row.id === "emails")?.cells).toEqual([
      {
        kind: "list",
        items: [
          {
            kind: "ref",
            entity: "email",
            id: "EML-AAA1",
            label: "Order received",
          },
        ],
      },
      {
        kind: "list",
        items: [
          {
            kind: "ref",
            entity: "email",
            id: "EML-BBB2",
            label: "Package dispatched",
          },
        ],
      },
    ]);
    expect(rows.find((row) => row.id === "shipments")?.cells).toEqual([
      {
        kind: "list",
        items: [
          {
            kind: "ref",
            entity: "shipment",
            id: "SHIP-AAA1",
            label: "Carrier · 12345",
          },
        ],
      },
      {
        kind: "list",
        items: [
          {
            kind: "ref",
            entity: "shipment",
            id: "SHIP-BBB2",
            label: "Carrier · 67890",
          },
        ],
      },
    ]);
    expect(rows.find((row) => row.id === "transactions")?.cells[1]).toEqual({
      kind: "list",
      truncated: false,
      items: [
        {
          kind: "ref",
          entity: "financialTransaction",
          id: "FTX-BBB2",
          label: "Synthetic Store",
          trailing: "$31.40",
          detail: "2026-05-11 · SYNTHETIC STORE #5501",
        },
      ],
    });
  });
});

describe("buildFinancialTransactionCompareRows", () => {
  it("flags distinct accounts, dual allocations, and differing transaction dates on the same posted date", () => {
    const tx = (
      id: string,
      accountId: string,
      purchaseId: string,
      transactionDate: string,
    ): FinancialTransactionCompareRecord =>
      ({
        id,
        accountId,
        accountName: `Account ${accountId}`,
        amount: 42.5,
        postedDate: "2026-06-02",
        transactionDate,
        status: "posted",
        proofTier: "proven",
        rawDescription: "SYNTHETIC CAFE",
        spendingCategoryName: "Dining",
        notes: null,
        allocations: [{ purchaseId, amount: 42.5 }],
        fields: {
          merchant: envelope("Synthetic Cafe"),
          sourceRefsLabel: envelope("Monarch"),
        },
      }) as unknown as FinancialTransactionCompareRecord;

    const rows = buildFinancialTransactionCompareRows([
      tx("FTX-AAA1", "FAC-AAA1", "PUR-AAA1", "2026-06-01"),
      tx("FTX-AAA2", "FAC-BBB2", "PUR-BBB2", "2026-06-02"),
    ]);
    const conflictIds = rows.filter((row) => row.conflict).map((row) => row.id);
    expect(conflictIds).toEqual(["account", "allocations"]);
    expect(rows.find((row) => row.id === "date")?.differs).toBe(true);
  });
});

describe("buildProductCompareRows and buildVendorCompareRows", () => {
  it("flags conflicting product barcodes and normalizes vendor aliases order-insensitively", () => {
    const product = (id: string, gtin: string): ProductCompareRecord =>
      ({
        id,
        name: "Synthetic Widget",
        category: { id: "CAT-AAA1", name: "Tools" },
        model: "W-100",
        size: null,
        sizeSystem: null,
        color: "Slate",
        fit: null,
        kind: "durable",
        notes: null,
        fields: {
          brandName: envelope("Northstar"),
          primaryGtin: envelope(gtin),
          categoryId: envelope("CAT-AAA1"),
          price: envelope(19.99),
        },
      }) as unknown as ProductCompareRecord;

    const productRows = buildProductCompareRows([
      product("PRD-AAA1", "012345678905"),
      product("PRD-AAA2", "098765432109"),
    ]);
    expect(productRows[0]).toMatchObject({
      id: "gtin",
      conflict: true,
      differs: true,
    });
    expect(productRows.find((row) => row.id === "price")).toMatchObject({
      label: "Valuation price",
    });

    const vendor = (id: string, aliases: string[]): VendorCompareRecord =>
      ({
        id,
        name: "Northstar Supply",
        kind: "retailer",
        website: "https://northstar.example",
        aliases,
        notes: null,
        fields: {
          role: envelope("merchant"),
          statementLabels: envelope(["NORTHSTAR", "NORTHSTAR INC"]),
          purchaseCount: envelope(4),
          spend: envelope(240),
        },
      }) as unknown as VendorCompareRecord;

    const vendorRows = buildVendorCompareRows([
      vendor("VEN-AAA1", ["Northstar", "NS Co"]),
      vendor("VEN-AAA2", ["ns co", "Northstar"]),
    ]);
    const aliasesRow = vendorRows.find((row) => row.id === "aliases");
    expect(aliasesRow).toBeDefined();
    expect(aliasesRow?.differs).toBe(false);
    expect(vendorRows.every((row) => !row.differs)).toBe(true);
  });

  it("preserves truncation indicator on a single account when linked transactions were truncated", () => {
    const left = makePurchase({ id: "PUR-AAA1" });
    const right = makePurchase({ id: "PUR-AAA2" });
    const linked: PurchaseLinkedEvidence = {
      loaded: true,
      expensesTruncated: false,
      transactionsTruncated: true,
      expensesByPurchaseId: new Map(),
      transactionsByPurchaseId: new Map([
        [
          "PUR-AAA1",
          [
            {
              id: "FTX-AAA1",
              amount: 25,
              accountId: "FAC-AAA1",
              accountName: "Synthetic Checking",
              allocations: [{ purchaseId: "PUR-AAA1", amount: 25 }],
              fields: { merchant: envelope("Synthetic Shop") },
            } as unknown as FinancialTransactionCompareRecord,
          ],
        ],
        [
          "PUR-AAA2",
          [
            {
              id: "FTX-AAA2",
              amount: 25,
              accountId: "FAC-AAA1",
              accountName: "Synthetic Checking",
              allocations: [{ purchaseId: "PUR-AAA2", amount: 25 }],
              fields: { merchant: envelope("Synthetic Shop") },
            } as unknown as FinancialTransactionCompareRecord,
          ],
        ],
      ]),
    };

    const rows = buildPurchaseCompareRows([left, right], linked);
    const accountRow = rows.find((row) => row.id === "account");
    expect(accountRow?.differs).toBe(true);
    expect(accountRow?.cells[0]).toEqual({
      kind: "list",
      truncated: true,
      items: [
        {
          kind: "ref",
          entity: "financialAccount",
          id: "FAC-AAA1",
          label: "Synthetic Checking",
        },
      ],
    });
  });
});
