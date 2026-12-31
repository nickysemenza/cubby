import {
  LIKELY_DUPLICATES_CLUSTER_KEY,
  type DuplicatesListOutput,
  type KeepSeparateDuplicatesOutput,
} from "@cubby/schemas/duplicates";
import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { WorkPage } from "~/domains/activity/ui/work-page";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { LikelyDuplicatesListView } from "./likely-duplicates-list";
import { ClusterRecords } from "./needs-you";

const ID_STORE = "00000000-0000-4000-8000-000000000201";
const ID_NESTED_PURCHASE = "00000000-0000-4000-8000-000000000202";
const ID_GROUP_PURCHASE = "00000000-0000-4000-8000-000000000203";
const ID_POSSIBLE_STORE = "00000000-0000-4000-8000-000000000204";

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

  it("renders Merge N selected only when every ticked row has isMergeAvailable", () => {
    harness = createBrowserTestHarness();
    const onMerge = vi.fn();

    render(
      <LikelyDuplicatesListView
        data={makeFixture({ isMergeAvailable: true })}
        onKeepSeparate={async () => ({ appliedIds: [], skipped: [] })}
        onMergeSelected={onMerge}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Select Vendor: North Bakery (VEN-2A3B) and The North Bakery LLC (VEN-4C5D)",
      }),
    );

    const mergeButton = within(
      screen.getByTestId("likely-duplicates-bulk-bar"),
    ).getByRole("button", { name: "Merge 1 selected" });
    fireEvent.click(mergeButton);
    expect(onMerge).toHaveBeenCalledTimes(1);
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
