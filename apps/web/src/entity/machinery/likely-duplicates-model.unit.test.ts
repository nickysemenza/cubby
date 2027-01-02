import type {
  DuplicateRow,
  DuplicateTypeGroup,
} from "@cubby/schemas/duplicates";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  applyKeepSeparateOutcome,
  applyMergeOutcome,
  buildDuplicateListLayout,
  defaultKeepIdForRow,
  DUPLICATES_BATCH_MAX_ROWS,
  presentRowFact,
  reconcileSelectionByDigest,
  runKeepSeparateBatched,
  runMergeBatched,
  selectedKeepIdForRow,
  toggleRowsSelection,
} from "./likely-duplicates-model";

const makeId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function makeStoreRow(
  id: string,
  leftCode: string,
  rightCode: string,
  overrides: Partial<DuplicateRow> = {},
): DuplicateRow {
  return {
    id,
    entity: "vendor",
    kind: "pair",
    rank: "likely",
    digest: `digest-${id}`,
    members: [
      {
        entity: "vendor",
        id: leftCode,
        label: "North Bakery",
        role: "member",
        facts: [
          { key: "purchaseCount", label: "Purchases", value: "4 purchases" },
        ],
      },
      {
        entity: "vendor",
        id: rightCode,
        label: "The North Bakery LLC",
        role: "member",
        facts: [
          { key: "purchaseCount", label: "Purchases", value: "1 purchase" },
        ],
      },
    ],
    evidence: [
      {
        code: "store_same_normalized_name",
        weight: "strong",
        text: "Same name, ignoring punctuation and endings like LLC",
      },
    ],
    cause: null,
    isMergeAvailable: false,
    createdAt: "2026-12-01T10:00:00.000Z",
    ...overrides,
  };
}

function makePurchaseRow(
  id: string,
  leftCode: string,
  rightCode: string,
  overrides: Partial<DuplicateRow> = {},
): DuplicateRow {
  return {
    id,
    entity: "purchase",
    kind: "pair",
    rank: "likely",
    digest: `digest-${id}`,
    members: [
      {
        entity: "purchase",
        id: leftCode,
        label: "North Bakery",
        role: "member",
        facts: [
          { key: "date", label: "Date", value: "May 15, 2026" },
          { key: "total", label: "Total", value: "$32.50" },
          { key: "paymentStatus", label: "Payment", value: "Unpaid" },
        ],
      },
      {
        entity: "purchase",
        id: rightCode,
        label: "The North Bakery LLC",
        role: "member",
        facts: [
          { key: "date", label: "Date", value: "May 15, 2026" },
          { key: "total", label: "Total", value: "$32.50" },
          { key: "paymentStatus", label: "Payment", value: "Paid" },
        ],
      },
    ],
    evidence: [
      {
        code: "cross_store_exact_total_close_date",
        weight: "strong",
        text: "Same total, $32.50, on the same day",
      },
    ],
    cause: null,
    isMergeAvailable: false,
    createdAt: "2026-12-01T10:05:00.000Z",
    ...overrides,
  };
}

describe("buildDuplicateListLayout (nesting by cause)", () => {
  it("nests caused rows directly beneath their parent across different entity types", () => {
    const storeRow = makeStoreRow(makeId(1), "VEN-2A3B", "VEN-4C5D");
    const cause = {
      entity: "vendor" as const,
      questionId: storeRow.id,
      pairKey: "VEN-2A3B|VEN-4C5D",
      memberRefs: [
        { entity: "vendor" as const, id: "VEN-2A3B", label: "North Bakery" },
        {
          entity: "vendor" as const,
          id: "VEN-4C5D",
          label: "The North Bakery LLC",
        },
      ] as [
        { entity: "vendor"; id: string; label: string | null },
        { entity: "vendor"; id: string; label: string | null },
      ],
    };
    const p1 = makePurchaseRow(makeId(2), "PUR-2A3B", "PUR-4C5D", { cause });
    const p2 = makePurchaseRow(makeId(3), "PUR-6E7F", "PUR-8G9H", {
      cause: { ...cause, questionId: null },
    });
    const standalone = makePurchaseRow(makeId(4), "PUR-3K4M", "PUR-5N6P");

    const groups: DuplicateTypeGroup[] = [
      {
        entity: "vendor",
        label: "Stores",
        count: 1,
        isMergeAvailable: false,
        rows: [storeRow],
        possibleRows: [],
      },
      {
        entity: "purchase",
        label: "Purchases",
        count: 3,
        isMergeAvailable: false,
        rows: [p1, p2, standalone],
        possibleRows: [],
      },
    ];

    const layout = buildDuplicateListLayout(groups);
    expect(layout.listedCount).toBe(4);
    expect(layout.listedSections).toHaveLength(2);

    const stores = layout.listedSections[0]!;
    expect(stores.ownCount).toBe(1);
    expect(stores.nestedCount).toBe(2);
    expect(stores.rows.map((entry) => entry.row.id)).toEqual([
      storeRow.id,
      p1.id,
      p2.id,
    ]);
    expect(stores.rows[0]!.depth).toBe(0);
    expect(stores.rows[1]!.depth).toBe(1);
    expect(stores.rows[1]!.sameFactSchemaAsTable).toBe(false);
    expect(stores.rows[1]!.orphanCause).toBeNull();
    expect(stores.rows[2]!.depth).toBe(1);

    const purchases = layout.listedSections[1]!;
    expect(purchases.ownCount).toBe(1);
    expect(purchases.nestedCount).toBe(0);
    expect(purchases.rows.map((entry) => entry.row.id)).toEqual([
      standalone.id,
    ]);
  });

  it("keeps rows with an absent or possible-only cause visible in their own table and names the cause", () => {
    const possibleStore = makeStoreRow(makeId(10), "VEN-7G8H", "VEN-9J2K", {
      rank: "possible",
    });
    const orphanCause = {
      entity: "vendor" as const,
      questionId: null,
      pairKey: "VEN-3K4M|VEN-5N6P",
      memberRefs: [
        { entity: "vendor" as const, id: "VEN-3K4M", label: "Oak Cafe" },
        { entity: "vendor" as const, id: "VEN-5N6P", label: "Oak Cafe Co" },
      ] as [
        { entity: "vendor"; id: string; label: string | null },
        { entity: "vendor"; id: string; label: string | null },
      ],
    };
    const possibleCause = {
      entity: "vendor" as const,
      questionId: possibleStore.id,
      pairKey: "VEN-7G8H|VEN-9J2K",
      memberRefs: [
        { entity: "vendor" as const, id: "VEN-7G8H", label: "River Hardware" },
        {
          entity: "vendor" as const,
          id: "VEN-9J2K",
          label: "River Hardware Outlet",
        },
      ] as [
        { entity: "vendor"; id: string; label: string | null },
        { entity: "vendor"; id: string; label: string | null },
      ],
    };
    const pOrphan = makePurchaseRow(makeId(11), "PUR-2A3B", "PUR-4C5D", {
      cause: orphanCause,
    });
    const pFromPossible = makePurchaseRow(makeId(12), "PUR-6E7F", "PUR-8G9H", {
      cause: possibleCause,
    });

    const layout = buildDuplicateListLayout([
      {
        entity: "vendor",
        label: "Stores",
        count: 0,
        isMergeAvailable: false,
        rows: [],
        possibleRows: [possibleStore],
      },
      {
        entity: "purchase",
        label: "Purchases",
        count: 2,
        isMergeAvailable: false,
        rows: [pOrphan, pFromPossible],
        possibleRows: [],
      },
    ]);

    expect(layout.listedSections).toHaveLength(1);
    const purchases = layout.listedSections[0]!;
    expect(purchases.rows[0]!.depth).toBe(0);
    expect(purchases.rows[0]!.orphanCause).toEqual(orphanCause);
    expect(purchases.rows[1]!.depth).toBe(0);
    expect(purchases.rows[1]!.orphanCause).toEqual(possibleCause);
    expect(layout.possibleSections).toHaveLength(1);
  });

  it("re-homes unanswered children to their own table when their parent row is applied", () => {
    const storeRow = makeStoreRow(makeId(20), "VEN-2A3B", "VEN-4C5D");
    const cause = {
      entity: "vendor" as const,
      questionId: storeRow.id,
      pairKey: "VEN-2A3B|VEN-4C5D",
      memberRefs: [
        { entity: "vendor" as const, id: "VEN-2A3B", label: "North Bakery" },
        {
          entity: "vendor" as const,
          id: "VEN-4C5D",
          label: "The North Bakery LLC",
        },
      ] as [
        { entity: "vendor"; id: string; label: string | null },
        { entity: "vendor"; id: string; label: string | null },
      ],
    };
    const child = makePurchaseRow(makeId(21), "PUR-2A3B", "PUR-4C5D", {
      cause,
    });

    const layout = buildDuplicateListLayout(
      [
        {
          entity: "vendor",
          label: "Stores",
          count: 1,
          isMergeAvailable: false,
          rows: [storeRow],
          possibleRows: [],
        },
        {
          entity: "purchase",
          label: "Purchases",
          count: 1,
          isMergeAvailable: false,
          rows: [child],
          possibleRows: [],
        },
      ],
      new Set([storeRow.id]),
    );

    expect(layout.listedCount).toBe(1);
    expect(layout.listedSections[0]!.entity).toBe("purchase");
    expect(layout.listedSections[0]!.rows[0]!.row.id).toBe(child.id);
    expect(layout.listedSections[0]!.rows[0]!.depth).toBe(0);
    expect(layout.listedSections[0]!.rows[0]!.orphanCause).toEqual(cause);
  });

  it("keeps cyclic cause chains visible in rendered sections instead of dropping them", () => {
    const rowAId = makeId(30);
    const rowBId = makeId(31);
    const rowA = makeStoreRow(rowAId, "VEN-2A3B", "VEN-4C5D", {
      cause: {
        entity: "vendor",
        questionId: rowBId,
        pairKey: "VEN-6E7F|VEN-8G9H",
        memberRefs: [
          { entity: "vendor", id: "VEN-6E7F", label: "South Cafe" },
          { entity: "vendor", id: "VEN-8G9H", label: "South Cafe LLC" },
        ],
      },
    });
    const rowB = makeStoreRow(rowBId, "VEN-6E7F", "VEN-8G9H", {
      cause: {
        entity: "vendor",
        questionId: rowAId,
        pairKey: "VEN-2A3B|VEN-4C5D",
        memberRefs: [
          { entity: "vendor", id: "VEN-2A3B", label: "North Bakery" },
          { entity: "vendor", id: "VEN-4C5D", label: "The North Bakery LLC" },
        ],
      },
    });

    const layout = buildDuplicateListLayout([
      {
        entity: "vendor",
        label: "Stores",
        count: 2,
        isMergeAvailable: false,
        rows: [rowA, rowB],
        possibleRows: [],
      },
    ]);

    expect(layout.listedCount).toBe(2);
    expect(layout.listedSections).toHaveLength(1);
    expect(layout.listedSections[0]!.rows.map((entry) => entry.row.id)).toEqual(
      [rowBId, rowAId],
    );
  });
});

describe("presentRowFact", () => {
  it("shows shared facts once and differing facts one line per member in Records order", () => {
    const row = makePurchaseRow(makeId(40), "PUR-2A3B", "PUR-4C5D");
    expect(presentRowFact(row, "date")).toEqual({
      kind: "same",
      value: "May 15, 2026",
    });
    expect(presentRowFact(row, "paymentStatus")).toEqual({
      kind: "diff",
      lines: [
        {
          id: "PUR-2A3B",
          memberLabel: "North Bakery (PUR-2A3B)",
          value: "Unpaid",
        },
        {
          id: "PUR-4C5D",
          memberLabel: "The North Bakery LLC (PUR-4C5D)",
          value: "Paid",
        },
      ],
    });
  });
});

describe("selection by digest", () => {
  it("preserves selection only for listed rows whose digest is unchanged", () => {
    const r1 = makeStoreRow(makeId(50), "VEN-2A3B", "VEN-4C5D", {
      digest: "d1",
    });
    const r2 = makeStoreRow(makeId(51), "VEN-6E7F", "VEN-8G9H", {
      digest: "d2",
    });
    const r3 = makeStoreRow(makeId(52), "VEN-3K4M", "VEN-5N6P", {
      digest: "d3",
    });

    const selected = toggleRowsSelection(new Map(), [r1, r2, r3], true);
    const reconciled = reconcileSelectionByDigest(selected, [
      r1,
      { ...r2, digest: "d2-updated" },
    ]);
    expect([...reconciled.entries()]).toEqual([[r1.id, "d1"]]);
  });
});

describe("runKeepSeparateBatched and partial results", () => {
  it("chunks >100 ids into batches and preserves earlier applied rows when a later batch fails", async () => {
    const ids = Array.from({ length: 205 }, (_, i) => makeId(100 + i));
    const batchSizes: number[] = [];
    const runBatch = vi.fn(async (batch: readonly string[]) => {
      batchSizes.push(batch.length);
      if (batchSizes.length === 2) {
        throw new Error("Network interrupted on batch 2");
      }
      return {
        appliedIds: batch.slice(0, 98),
        skipped: batch.slice(98).map((questionId) => ({
          questionId,
          reason: "stale_evidence" as const,
          detail: "The facts changed. Check this pair again.",
        })),
      };
    });

    const result = await runKeepSeparateBatched(ids, runBatch);
    expect(batchSizes).toEqual([100, 100]);
    expect(result.error).toBeInstanceOf(Error);
    expect(result.outcome.appliedIds).toHaveLength(98);
    expect(result.outcome.skipped).toHaveLength(2);
  });

  it("removes applied rows, retains skipped rows with reasons, and keeps unrelated ticks", () => {
    const rApplied = makeStoreRow(makeId(70), "VEN-2A3B", "VEN-4C5D");
    const rSkipped = makeStoreRow(makeId(71), "VEN-6E7F", "VEN-8G9H");
    const rOther = makeStoreRow(makeId(72), "VEN-3K4M", "VEN-5N6P");

    const selected = toggleRowsSelection(
      new Map(),
      [rApplied, rSkipped, rOther],
      true,
    );

    const feedback = applyKeepSeparateOutcome(
      { appliedIds: new Set(), skippedById: new Map(), selected },
      {
        appliedIds: [rApplied.id],
        skipped: [
          {
            questionId: rSkipped.id,
            reason: "stale_evidence",
            detail: "The facts changed. Check this pair again.",
          },
        ],
      },
    );

    expect(feedback.appliedIds.has(rApplied.id)).toBe(true);
    expect(feedback.appliedIds.has(rSkipped.id)).toBe(false);
    expect([...feedback.selected.keys()]).toEqual([rOther.id]);
    expect(feedback.skippedById.get(rSkipped.id)?.detail).toBe(
      "The facts changed. Check this pair again.",
    );
    expect(feedback.notice).toBe("Kept 1 separate · 1 skipped.");
  });
});

describe("merge keeper defaults, batching, and retained merged rows", () => {
  it("defaults keeper to defaultKeepId, falls back to first member, and respects explicit overrides", () => {
    const rowWithDefault = makeStoreRow(makeId(80), "VEN-2A3B", "VEN-4C5D", {
      defaultKeepId: "VEN-4C5D",
    });
    expect(defaultKeepIdForRow(rowWithDefault)).toBe("VEN-4C5D");
    expect(selectedKeepIdForRow(rowWithDefault, new Map())).toBe("VEN-4C5D");
    expect(
      selectedKeepIdForRow(
        rowWithDefault,
        new Map([[rowWithDefault.id, "VEN-2A3B"]]),
      ),
    ).toBe("VEN-2A3B");

    const rowWithoutDefault = makeStoreRow(makeId(81), "VEN-2A3B", "VEN-4C5D");
    expect(defaultKeepIdForRow(rowWithoutDefault)).toBe("VEN-2A3B");
  });

  it("chunks merge batches by DUPLICATES_BATCH_MAX_ROWS and retains merged rows in layout after refetch", async () => {
    const rows = Array.from(
      { length: DUPLICATES_BATCH_MAX_ROWS + 5 },
      (_, i) => ({
        questionId: makeId(200 + i),
        keepId: "VEN-2A3B",
      }),
    );
    const sizes: number[] = [];
    const res = await runMergeBatched(rows, async (batch) => {
      sizes.push(batch.length);
      return {
        merged: batch.map((item) => ({
          questionId: item.questionId,
          receiptId: makeId(500),
          survivor: {
            entity: "vendor" as const,
            id: item.keepId,
            label: "North Bakery",
          },
        })),
        skipped: [],
      };
    });
    expect(sizes).toEqual([DUPLICATES_BATCH_MAX_ROWS, 5]);
    expect(res.error).toBeNull();
    expect(res.outcome.merged).toHaveLength(DUPLICATES_BATCH_MAX_ROWS + 5);

    const storeRow = makeStoreRow(makeId(82), "VEN-2A3B", "VEN-4C5D", {
      isMergeAvailable: true,
    });
    const outcome = applyMergeOutcome(
      {
        mergedById: new Map(),
        skippedById: new Map(),
        selected: new Map([[storeRow.id, storeRow.digest]]),
      },
      {
        merged: [
          {
            questionId: storeRow.id,
            receiptId: makeId(600),
            survivor: {
              entity: "vendor",
              id: "VEN-2A3B",
              label: "North Bakery",
            },
          },
        ],
        skipped: [],
      },
      new Map([
        [
          storeRow.id,
          {
            row: storeRow,
            sectionEntity: "vendor",
            sectionLabel: "Stores",
            isPossible: false,
          },
        ],
      ]),
    );
    expect(outcome.selected.size).toBe(0);
    expect(outcome.mergedById.has(storeRow.id)).toBe(true);

    // Even when server refetch returns zero groups, the merged row stays visible for Undo.
    const layout = buildDuplicateListLayout([], new Set(), outcome.mergedById);
    expect(layout.listedCount).toBe(0);
    expect(layout.listedRows).toHaveLength(0);
    expect(layout.listedSections).toHaveLength(1);
    expect(layout.listedSections[0]!.rows).toHaveLength(1);
    expect(layout.listedSections[0]!.rows[0]!.merged?.receiptId).toBe(
      makeId(600),
    );
  });
});
