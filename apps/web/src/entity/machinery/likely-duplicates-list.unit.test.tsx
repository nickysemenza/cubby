import {
  LIKELY_DUPLICATES_CLUSTER_KEY,
  type DuplicatesListOutput,
  type KeepSeparateDuplicatesOutput,
  type MergeDuplicateRowInput,
  type MergeDuplicatesOutput,
} from "@cubby/schemas/duplicates";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { UndoMergeOut } from "~/contracts/merge-undo.contract";
import { WorkPage } from "~/domains/activity/ui/work-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { Toaster } from "~/ui/primitives/sonner";

import { LikelyDuplicatesListView } from "./likely-duplicates-list";
import { ClusterRecords } from "./needs-you";

const ID_STORE = "00000000-0000-4000-8000-000000000201";
const ID_STORE_2 = "00000000-0000-4000-8000-000000000211";
const ID_NESTED_PURCHASE = "00000000-0000-4000-8000-000000000202";
const ID_GROUP_PURCHASE = "00000000-0000-4000-8000-000000000203";
const ID_POSSIBLE_STORE = "00000000-0000-4000-8000-000000000204";
const RECEIPT_1 = "00000000-0000-4000-8000-000000000901";
const RECEIPT_2 = "00000000-0000-4000-8000-000000000902";

function makeFixture(
  overrides: {
    storeDigest?: string;
    groupDigest?: string;
    isMergeAvailable?: boolean;
  } = {},
): DuplicatesListOutput {
  const mergeable = overrides.isMergeAvailable ?? false;
  return {
    totalCount: 3,
    possibleCount: 1,
    groups: [
      {
        entity: "vendor",
        label: "Stores",
        count: 1,
        isMergeAvailable: mergeable,
        rows: [
          {
            id: ID_STORE,
            entity: "vendor",
            kind: "pair",
            rank: "likely",
            digest: overrides.storeDigest ?? "digest-store-a",
            members: [
              {
                entity: "vendor",
                id: "VEN-2A3B",
                label: "North Bakery",
                role: "member",
                facts: [
                  {
                    key: "purchaseCount",
                    label: "Purchases",
                    value: "4 purchases",
                  },
                ],
              },
              {
                entity: "vendor",
                id: "VEN-4C5D",
                label: "The North Bakery LLC",
                role: "member",
                facts: [
                  {
                    key: "purchaseCount",
                    label: "Purchases",
                    value: "1 purchase",
                  },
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
            aiNote: "Same street bakery under two statement names.",
            cause: null,
            isMergeAvailable: mergeable,
            createdAt: "2026-12-01T10:00:00.000Z",
          },
        ],
        possibleRows: [
          {
            id: ID_POSSIBLE_STORE,
            entity: "vendor",
            kind: "pair",
            rank: "possible",
            digest: "digest-possible-a",
            members: [
              {
                entity: "vendor",
                id: "VEN-7G8H",
                label: "River Hardware",
                role: "member",
                facts: [
                  {
                    key: "purchaseCount",
                    label: "Purchases",
                    value: "2 purchases",
                  },
                ],
              },
              {
                entity: "vendor",
                id: "VEN-9J2K",
                label: "River Hardware Outlet",
                role: "member",
                facts: [
                  {
                    key: "purchaseCount",
                    label: "Purchases",
                    value: "1 purchase",
                  },
                ],
              },
            ],
            evidence: [
              {
                code: "store_name_extends",
                weight: "weak",
                text: "One name starts with the other",
              },
            ],
            aiNote: null,
            cause: null,
            isMergeAvailable: false,
            createdAt: "2026-12-01T09:00:00.000Z",
          },
        ],
      },
      {
        entity: "purchase",
        label: "Purchases",
        count: 2,
        isMergeAvailable: mergeable,
        rows: [
          {
            id: ID_NESTED_PURCHASE,
            entity: "purchase",
            kind: "pair",
            rank: "likely",
            digest: "digest-nested-a",
            members: [
              {
                entity: "purchase",
                id: "PUR-2A3B",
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
                id: "PUR-4C5D",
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
            aiNote: null,
            cause: {
              entity: "vendor",
              questionId: ID_STORE,
              pairKey: "VEN-2A3B|VEN-4C5D",
              memberRefs: [
                { entity: "vendor", id: "VEN-2A3B", label: "North Bakery" },
                {
                  entity: "vendor",
                  id: "VEN-4C5D",
                  label: "The North Bakery LLC",
                },
              ],
            },
            isMergeAvailable: mergeable,
            createdAt: "2026-12-01T10:05:00.000Z",
          },
          {
            id: ID_GROUP_PURCHASE,
            entity: "purchase",
            kind: "group",
            rank: "likely",
            digest: overrides.groupDigest ?? "digest-group-a",
            members: [
              {
                entity: "purchase",
                id: "PUR-3K4M",
                label: "Split Hardware",
                role: "target",
                facts: [
                  { key: "date", label: "Date", value: "May 10, 2026" },
                  { key: "total", label: "Total", value: "$50" },
                  { key: "paymentStatus", label: "Payment", value: "Unpaid" },
                ],
              },
              {
                entity: "purchase",
                id: "PUR-5N6P",
                label: "Split Hardware",
                role: "donor",
                facts: [
                  { key: "date", label: "Date", value: "May 11, 2026" },
                  { key: "total", label: "Total", value: "$20" },
                  { key: "paymentStatus", label: "Payment", value: "Paid" },
                ],
              },
              {
                entity: "purchase",
                id: "PUR-7Q8R",
                label: "Split Hardware",
                role: "donor",
                facts: [
                  { key: "date", label: "Date", value: "May 12, 2026" },
                  { key: "total", label: "Total", value: "$30" },
                  { key: "paymentStatus", label: "Payment", value: "Paid" },
                ],
              },
            ],
            evidence: [
              {
                code: "same_store_split_charges",
                weight: "strong",
                text: "Two charges add up: $20 + $30 = $50",
              },
            ],
            aiNote: null,
            cause: null,
            isMergeAvailable: mergeable,
            createdAt: "2026-12-01T11:00:00.000Z",
          },
        ],
        possibleRows: [],
      },
    ],
  };
}

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  toast.dismiss();
  restore?.();
  harness?.dispose();
});

describe("LikelyDuplicatesListView", () => {
  it("renders aligned Records and Why first, nests caused rows, keeps selection by digest, and handles partial results", async () => {
    harness = createBrowserTestHarness();
    const keepSeparate = vi.fn(
      async (
        questionIds: readonly string[],
      ): Promise<KeepSeparateDuplicatesOutput> => ({
        appliedIds: questionIds.filter((id) => id === ID_STORE),
        skipped: questionIds
          .filter((id) => id === ID_GROUP_PURCHASE)
          .map((questionId) => ({
            questionId,
            reason: "stale_evidence" as const,
            detail: "The facts changed. Check this pair again.",
          })),
      }),
    );

    const view = render(
      <LikelyDuplicatesListView
        data={makeFixture()}
        onKeepSeparate={keepSeparate}
      />,
      { wrapper: harness.wrapper },
    );

    // Column order: checkbox, Records, Why, declared facts, Compare.
    const storesTable = screen.getByRole("table", { name: "Stores" });
    const headers = within(storesTable)
      .getAllByRole("columnheader")
      .map((th) => th.textContent?.trim());
    expect(headers).toEqual(["", "Records", "Why", "Purchases", "Compare"]);
    expect(screen.getByText("1, with 1 linked below")).toBeVisible();

    const nestedRow = within(storesTable)
      .getAllByRole("row")
      .find(
        (tr) => tr.getAttribute("data-duplicate-row") === ID_NESTED_PURCHASE,
      );
    expect(nestedRow?.getAttribute("data-duplicate-nested")).toBe("true");
    expect(
      within(storesTable).getByText(
        "Same street bakery under two statement names.",
      ),
    ).toBeVisible();

    // No "vs" or "(×2)" text anywhere in aligned fact columns.
    const purchasesTable = screen.getByRole("table", { name: "Purchases" });
    expect(purchasesTable.textContent).not.toContain(" vs ");
    expect(purchasesTable.textContent).not.toContain("(×2)");

    // Folded Possible section is marked "not counted in Work" and has no checkboxes once opened.
    const possibleRegion = screen.getByTestId("likely-duplicates-possible");
    expect(possibleRegion).toHaveTextContent("not counted in Work");
    fireEvent.click(
      within(possibleRegion).getByRole("button", { name: "Possible" }),
    );
    expect(within(possibleRegion).queryAllByRole("checkbox")).toHaveLength(0);
    expect(
      within(possibleRegion).getByRole("button", { name: "Keep separate" }),
    ).toBeVisible();

    const storeCheckbox = screen.getByRole("checkbox", {
      name: "Select Vendor: North Bakery (VEN-2A3B) and The North Bakery LLC (VEN-4C5D)",
    });
    const groupCheckbox = screen.getByRole("checkbox", {
      name: "Select Purchase: Split Hardware (PUR-3K4M) and Split Hardware (PUR-5N6P), Split Hardware (PUR-7Q8R)",
    });
    fireEvent.click(storeCheckbox);
    fireEvent.click(groupCheckbox);

    const bulkBar = screen.getByTestId("likely-duplicates-bulk-bar");
    expect(within(bulkBar).getByText("2 selected")).toBeVisible();
    expect(within(bulkBar).queryByText(/merge/i)).toBeNull();
    expect(within(bulkBar).queryByText(/coming soon/i)).toBeNull();

    // Refetch changes group row's digest: only Store row stays ticked.
    view.rerender(
      <LikelyDuplicatesListView
        data={makeFixture({ groupDigest: "digest-group-changed" })}
        onKeepSeparate={keepSeparate}
      />,
    );
    expect(
      within(screen.getByTestId("likely-duplicates-bulk-bar")).getByText(
        "1 selected",
      ),
    ).toBeVisible();
    expect(storeCheckbox).toBeChecked();
    expect(groupCheckbox).not.toBeChecked();

    // Re-tick group row and apply partial result: Store applies, group stays with plain skip reason.
    fireEvent.click(groupCheckbox);
    fireEvent.click(
      within(screen.getByTestId("likely-duplicates-bulk-bar")).getByRole(
        "button",
        { name: "Keep separate" },
      ),
    );

    await waitFor(() => {
      expect(keepSeparate).toHaveBeenCalledWith([ID_STORE, ID_GROUP_PURCHASE]);
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("checkbox", {
          name: "Select Vendor: North Bakery (VEN-2A3B) and The North Bakery LLC (VEN-4C5D)",
        }),
      ).toBeNull();
    });
    expect(
      screen.getByTestId(`duplicate-skipped-${ID_GROUP_PURCHASE}`),
    ).toHaveTextContent("Skipped: The facts changed. Check this pair again.");
    expect(screen.getByRole("table", { name: "Purchases" })).toHaveTextContent(
      "Same total, $32.50, on the same day",
    );
  });

  it("ticks strong rows, lets the member choose which record to keep, merges with toast Undo and per-row Undo, and renders refusal with EntityRefLink", async () => {
    harness = createBrowserTestHarness();
    const fixture = makeFixture({ isMergeAvailable: true });
    // Add a second strong Store row so we can test bulk merge + per-row Undo.
    const secondStoreRow = {
      ...fixture.groups[0]!.rows[0]!,
      id: ID_STORE_2,
      digest: "digest-store-b",
      defaultKeepId: "VEN-5M6N",
      members: [
        {
          entity: "vendor" as const,
          id: "VEN-3K4L",
          label: "Cedar Market",
          role: "member" as const,
          facts: [
            { key: "purchaseCount", label: "Purchases", value: "1 purchase" },
          ],
        },
        {
          entity: "vendor" as const,
          id: "VEN-5M6N",
          label: "Cedar Market Co.",
          role: "member" as const,
          facts: [
            { key: "purchaseCount", label: "Purchases", value: "5 purchases" },
          ],
        },
      ],
    };
    fixture.groups[0]!.rows.push(secondStoreRow);
    fixture.groups[0]!.count = 2;
    fixture.totalCount = 4;

    const onMerge = vi.fn(
      async (
        rows: readonly MergeDuplicateRowInput[],
      ): Promise<MergeDuplicatesOutput> => ({
        merged: rows.map((row, idx) => ({
          questionId: row.questionId,
          receiptId: idx === 0 ? RECEIPT_1 : RECEIPT_2,
          survivor: {
            entity: "vendor" as const,
            id: row.keepId,
            label:
              row.keepId === "VEN-4C5D"
                ? "The North Bakery LLC"
                : "Cedar Market Co.",
          },
        })),
        skipped: [],
      }),
    );

    const undoMerge = vi.fn(
      async (input: {
        entity?: string;
        id: string;
        receiptId: string;
      }): Promise<UndoMergeOut> => {
        if (input.receiptId === RECEIPT_1) {
          return {
            status: "undone",
            entity: "vendor",
            id: input.id,
            receiptId: input.receiptId,
            alreadyUndone: false,
            restoredRows: 2,
            deletedRows: 0,
            reinsertedRows: 0,
            restoredDecisions: 0,
            appendedDecisions: 1,
          };
        }
        return {
          status: "refused",
          entity: "vendor",
          id: input.id,
          receiptId: input.receiptId,
          reason: "A linked record was added after this merge.",
          changedRecords: [
            {
              tableName: "Purchase",
              record: "Purchase PUR-9X8Y",
              reason: "reference_added",
              detail: "Added after this merge",
              entity: "purchase",
              id: "PUR-9X8Y",
              label: "Cedar Market Order",
            },
          ],
        };
      },
    );

    const view = render(
      <>
        <LikelyDuplicatesListView
          data={fixture}
          onKeepSeparate={async () => ({ appliedIds: [], skipped: [] })}
          onMerge={onMerge}
          mergeUndoOperations={{ undoMerge }}
        />
        <Toaster />
      </>,
      { wrapper: harness.wrapper },
    );

    // Flip keeper on Store row 1 from default (VEN-2A3B) to VEN-4C5D.
    const storeRow1Before = document.querySelector<HTMLElement>(
      `[data-duplicate-row="${ID_STORE}"]`,
    )!;
    fireEvent.click(
      within(storeRow1Before).getByRole("radio", {
        name: "Keep The North Bakery LLC",
      }),
    );
    // Store row 2 defaults to defaultKeepId (VEN-5M6N).
    const storeRow2Before = document.querySelector<HTMLElement>(
      `[data-duplicate-row="${ID_STORE_2}"]`,
    )!;
    expect(
      within(storeRow2Before).getByRole("radio", {
        name: "Keep Cedar Market Co.",
      }),
    ).toBeChecked();

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select Vendor: North Bakery (VEN-2A3B) and The North Bakery LLC (VEN-4C5D)",
      }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select Vendor: Cedar Market (VEN-3K4L) and Cedar Market Co. (VEN-5M6N)",
      }),
    );

    const mergeButton = within(
      screen.getByTestId("likely-duplicates-bulk-bar"),
    ).getByRole("button", { name: "Merge 2" });
    fireEvent.click(mergeButton);

    await waitFor(() => {
      expect(onMerge).toHaveBeenCalledWith([
        { questionId: ID_STORE, keepId: "VEN-4C5D" },
        { questionId: ID_STORE_2, keepId: "VEN-5M6N" },
      ]);
    });

    // Even after refetch drops both merged rows from server data, both rows stay visible with per-row Undo.
    view.rerender(
      <>
        <LikelyDuplicatesListView
          data={{ totalCount: 0, possibleCount: 0, groups: [] }}
          onKeepSeparate={async () => ({ appliedIds: [], skipped: [] })}
          onMerge={onMerge}
          mergeUndoOperations={{ undoMerge }}
        />
        <Toaster />
      </>,
    );

    const row1 = document.querySelector(`[data-duplicate-row="${ID_STORE}"]`)!;
    const row2 = document.querySelector(
      `[data-duplicate-row="${ID_STORE_2}"]`,
    )!;
    expect(within(row1 as HTMLElement).getByText("Merged into")).toBeVisible();
    expect(within(row2 as HTMLElement).getByText("Merged into")).toBeVisible();

    // Undo row 1 -> succeeds and transitions to "Undone".
    fireEvent.click(
      within(row1 as HTMLElement).getByRole("button", { name: "Undo" }),
    );
    await waitFor(() => {
      expect(undoMerge).toHaveBeenCalledWith({
        entity: "vendor",
        id: "VEN-4C5D",
        receiptId: RECEIPT_1,
      });
    });
    expect(
      await within(row1 as HTMLElement).findByTestId(
        `merge-undone-${RECEIPT_1}`,
      ),
    ).toHaveTextContent("Undone");

    // Undo row 2 -> refused; shows plain reason + EntityRefLink without raw shortcode/UUID/table name.
    fireEvent.click(
      within(row2 as HTMLElement).getByRole("button", { name: "Undo" }),
    );
    const refusal = await within(row2 as HTMLElement).findByTestId(
      "merge-undo-refusal",
    );
    expect(refusal).toHaveTextContent(
      "A linked record was added after this merge.",
    );
    const link = within(refusal).getByRole("link", {
      name: /Cedar Market Order/,
    });
    expect(link).toHaveAttribute("href", "/purchases/PUR-9X8Y");
    expect(refusal.textContent).not.toContain("PUR-9X8Y");
    expect(refusal.textContent).not.toContain("Purchase");
    expect(refusal.textContent).not.toContain(RECEIPT_2);
  });

  it("merges a weak possible row one at a time from Compare and shows Undo on the success toast", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "entity.list") {
        return { ok: true, data: { items: [], total: 0 } };
      }
      return { ok: true, data: {} };
    });
    const fixture = makeFixture({ isMergeAvailable: true });
    fixture.groups[0]!.possibleRows[0]!.isMergeAvailable = true;

    const onMerge = vi.fn(
      async (
        rows: readonly MergeDuplicateRowInput[],
      ): Promise<MergeDuplicatesOutput> => ({
        merged: [
          {
            questionId: rows[0]!.questionId,
            receiptId: RECEIPT_1,
            survivor: {
              entity: "vendor",
              id: rows[0]!.keepId,
              label: "River Hardware Outlet",
            },
          },
        ],
        skipped: [],
      }),
    );
    const undoMerge = vi.fn(
      async (input: {
        entity?: string;
        id: string;
        receiptId: string;
      }): Promise<UndoMergeOut> => ({
        status: "undone",
        entity: "vendor",
        id: input.id,
        receiptId: input.receiptId,
        alreadyUndone: false,
        restoredRows: 2,
        deletedRows: 0,
        reinsertedRows: 0,
        restoredDecisions: 0,
        appendedDecisions: 1,
      }),
    );

    render(
      <>
        <LikelyDuplicatesListView
          data={fixture}
          onKeepSeparate={async () => ({ appliedIds: [], skipped: [] })}
          onMerge={onMerge}
          mergeUndoOperations={{ undoMerge }}
        />
        <Toaster />
      </>,
      { wrapper: harness.wrapper },
    );

    const possibleRegion = screen.getByTestId("likely-duplicates-possible");
    fireEvent.click(
      within(possibleRegion).getByRole("button", { name: "Possible" }),
    );
    expect(within(possibleRegion).queryAllByRole("checkbox")).toHaveLength(0);

    fireEvent.click(
      within(possibleRegion).getByRole("button", { name: "Compare" }),
    );

    const keepSelector = await screen.findByTestId("compare-keep-selector");
    fireEvent.click(
      within(keepSelector).getByRole("radio", {
        name: /River Hardware Outlet/,
      }),
    );

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));

    await waitFor(() => {
      expect(onMerge).toHaveBeenCalledWith([
        { questionId: ID_POSSIBLE_STORE, keepId: "VEN-9J2K" },
      ]);
    });

    // Toast with Undo appears for the single merge.
    const mergeToast = await screen.findByTestId("merge-undo-toast");
    expect(mergeToast).toHaveTextContent("Merged into River Hardware Outlet");
    fireEvent.click(within(mergeToast).getByRole("button", { name: "Undo" }));

    await waitFor(() => {
      expect(undoMerge).toHaveBeenCalledWith({
        entity: "vendor",
        id: "VEN-9J2K",
        receiptId: RECEIPT_1,
      });
    });
  });
});

describe("Work integration", () => {
  it("shows one Likely duplicates entry in Work instead of a single-pair DecisionSheet and routes ClusterRecords to the list", async () => {
    harness = createBrowserTestHarness();
    const likelyItem: NeedsYouQuestionWire = {
      id: ID_STORE,
      kind: "duplicate_or_conflict",
      clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
      clusterCount: 3,
      prompt: "Are North Bakery and The North Bakery LLC the same store?",
      createdAt: "2026-12-01T10:00:00.000Z",
      urgency: "missing_fact",
      primaryRef: { entity: "vendor", id: "VEN-2A3B", label: "North Bakery" },
      secondaryRef: {
        entity: "vendor",
        id: "VEN-4C5D",
        label: "The North Bakery LLC",
      },
      actions: [
        {
          id: "keep_separate",
          kind: "keep_distinct",
          label: "Keep separate",
          standing: false,
        },
      ],
    };

    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "machinery.needsYou") {
        return {
          ok: true,
          data: {
            totalCount: 3,
            alertCount: 0,
            missingFactCount: 3,
            clusterCount: 1,
            items: [likelyItem],
            groups: [
              {
                clusterKey: LIKELY_DUPLICATES_CLUSTER_KEY,
                kind: "duplicate_or_conflict",
                urgency: "missing_fact",
                count: 3,
                sample: likelyItem,
              },
            ],
          },
        };
      }
      if (operation === "duplicates.list") {
        return { ok: true, data: makeFixture() };
      }
      if (operation === "workQueue.causes") {
        return {
          ok: true,
          data: { coverage: {}, causes: [], items: [], nextCursor: null },
        };
      }
      return { ok: true, data: {} };
    });

    const { unmount } = render(
      <WorkPage
        fromRetiredJobs={false}
        tab="decide"
        setTab={() => {}}
        onStarted={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    const queue = within(
      await screen.findByRole("list", { name: "Needs you queue" }),
    );
    expect(queue.getByText("Likely duplicates")).toBeVisible();
    expect(queue.getByText("3 matches")).toBeVisible();
    expect(
      queue.queryByText(
        "Are North Bakery and The North Bakery LLC the same store?",
      ),
    ).toBeNull();

    expect(await screen.findByTestId("likely-duplicates-list")).toBeVisible();
    expect(screen.getByTestId("likely-duplicates-count")).toHaveTextContent(
      "3",
    );

    unmount();

    render(<ClusterRecords cluster={LIKELY_DUPLICATES_CLUSTER_KEY} />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByTestId("likely-duplicates-list")).toBeVisible();
    expect(
      screen.queryByRole("list", { name: "Individual decisions" }),
    ).toBeNull();
  });

  it("shows a quiet possible-duplicates link in Work outside counts when only Possible rows exist", async () => {
    harness = createBrowserTestHarness();
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "machinery.needsYou") {
        return {
          ok: true,
          data: {
            totalCount: 0,
            alertCount: 0,
            missingFactCount: 0,
            clusterCount: 0,
            items: [],
            groups: [],
          },
        };
      }
      if (operation === "duplicates.list") {
        return {
          ok: true,
          data: {
            totalCount: 0,
            possibleCount: 3,
            groups: [
              {
                entity: "vendor",
                label: "Stores",
                count: 0,
                isMergeAvailable: false,
                rows: [],
                possibleRows: [
                  makeFixture().groups[0]!.possibleRows[0]!,
                  {
                    ...makeFixture().groups[0]!.possibleRows[0]!,
                    id: "00000000-0000-4000-8000-000000000205",
                  },
                  {
                    ...makeFixture().groups[0]!.possibleRows[0]!,
                    id: "00000000-0000-4000-8000-000000000206",
                  },
                ],
              },
            ],
          },
        };
      }
      if (operation === "workQueue.causes") {
        return {
          ok: true,
          data: { coverage: {}, causes: [], items: [], nextCursor: null },
        };
      }
      return { ok: true, data: {} };
    });

    render(
      <WorkPage
        fromRetiredJobs={false}
        tab="decide"
        setTab={() => {}}
        onStarted={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(await screen.findByText("Nothing needs you.")).toBeVisible();
    const link = await screen.findByRole("link", {
      name: "3 possible duplicates",
    });
    expect(link).toHaveAttribute(
      "href",
      `/work?cluster=${LIKELY_DUPLICATES_CLUSTER_KEY}`,
    );
  });
});
