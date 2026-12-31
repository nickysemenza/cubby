import type {
  DuplicatesListOutput,
  KeepSeparateDuplicatesOutput,
  KeepSeparateSkippedRow,
  MergeDuplicateRowInput,
  MergeDuplicatesOutput,
} from "@cubby/schemas/duplicates";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
} from "~/entity/entity-media/entity-display-images";
import { LikelyDuplicatesListView } from "~/entity/machinery/likely-duplicates-list";
import { Button } from "~/ui/primitives/button";

import { Demo } from "./specimen-kit";

const READONLY_CONTROL = {
  assignment: null,
  controls: { kind: "readonly", reason: "computed" },
} as const;

function liveEnvelope<T>(value: T) {
  return {
    current: READONLY_CONTROL,
    result: {
      kind: "live" as const,
      decision: {
        outcome: { kind: "value" as const, value },
        provenance: { kind: "computed" as const },
      },
    },
  };
}

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

const STORE_PAIR_ID = "00000000-0000-4000-8000-000000000101";
const NESTED_PURCHASE_1_ID = "00000000-0000-4000-8000-000000000102";
const NESTED_PURCHASE_2_ID = "00000000-0000-4000-8000-000000000103";
const GROUP_PURCHASE_ID = "00000000-0000-4000-8000-000000000104";
const SKIPPED_PURCHASE_ID = "00000000-0000-4000-8000-000000000105";
const POSSIBLE_STORE_ID = "00000000-0000-4000-8000-000000000106";

const SAMPLE_LIST: DuplicatesListOutput = {
  totalCount: 5,
  possibleCount: 1,
  groups: [
    {
      entity: "vendor",
      label: "Stores",
      count: 1,
      isMergeAvailable: true,
      rows: [
        {
          id: STORE_PAIR_ID,
          entity: "vendor",
          kind: "pair",
          rank: "likely",
          digest: "digest-store-1",
          defaultKeepId: "VEN-2A3B",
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
                  value: "2 purchases",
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
            {
              code: "store_likely_purchase_pair",
              weight: "strong",
              text: "2 purchases that look the same",
            },
          ],
          aiNote:
            "Both names map to the same neighborhood bakery; one came from card statements.",
          cause: null,
          isMergeAvailable: true,
          createdAt: "2026-12-16T10:00:00.000Z",
        },
      ],
      possibleRows: [
        {
          id: POSSIBLE_STORE_ID,
          entity: "vendor",
          kind: "pair",
          rank: "possible",
          digest: "digest-possible-1",
          defaultKeepId: "VEN-7G8H",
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
                  value: "3 purchases",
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
          isMergeAvailable: true,
          createdAt: "2026-12-15T09:00:00.000Z",
        },
      ],
    },
    {
      entity: "purchase",
      label: "Purchases",
      count: 4,
      isMergeAvailable: false,
      rows: [
        {
          id: NESTED_PURCHASE_1_ID,
          entity: "purchase",
          kind: "pair",
          rank: "likely",
          digest: "digest-pur-1",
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
                {
                  key: "items",
                  label: "Items",
                  value: "Country loaf + 1 more",
                },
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
                { key: "items", label: "Items", value: "Bank charge" },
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
            questionId: STORE_PAIR_ID,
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
          isMergeAvailable: false,
          createdAt: "2026-12-16T10:05:00.000Z",
        },
        {
          id: NESTED_PURCHASE_2_ID,
          entity: "purchase",
          kind: "pair",
          rank: "proof",
          digest: "digest-pur-2",
          members: [
            {
              entity: "purchase",
              id: "PUR-6E7F",
              label: "North Bakery",
              role: "member",
              facts: [
                { key: "date", label: "Date", value: "May 22, 2026" },
                { key: "total", label: "Total", value: "$18.40" },
                { key: "paymentStatus", label: "Payment", value: "Unpaid" },
                { key: "items", label: "Items", value: "Cardamom buns" },
              ],
            },
            {
              entity: "purchase",
              id: "PUR-8G9H",
              label: "The North Bakery LLC",
              role: "member",
              facts: [
                { key: "date", label: "Date", value: "May 22, 2026" },
                { key: "total", label: "Total", value: "$18.40" },
                { key: "paymentStatus", label: "Payment", value: "Paid" },
                { key: "items", label: "Items", value: "Bank charge" },
              ],
            },
          ],
          evidence: [
            {
              code: "same_order_number_cross_store_equal_total",
              weight: "proof",
              text: "Same order number, NB-4082, and total, $18.40",
            },
          ],
          aiNote: null,
          cause: {
            entity: "vendor",
            questionId: STORE_PAIR_ID,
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
          isMergeAvailable: false,
          createdAt: "2026-12-16T10:06:00.000Z",
        },
        {
          id: GROUP_PURCHASE_ID,
          entity: "purchase",
          kind: "group",
          rank: "likely",
          digest: "digest-pur-group-1",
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
                { key: "items", label: "Items", value: "Brass desk lamp" },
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
                { key: "items", label: "Items", value: "Bank charge" },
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
                { key: "items", label: "Items", value: "Bank charge" },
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
          aiNote:
            "Shipment billed in two captures over consecutive days matching the order total.",
          cause: null,
          isMergeAvailable: false,
          createdAt: "2026-12-16T11:00:00.000Z",
        },
        {
          id: SKIPPED_PURCHASE_ID,
          entity: "purchase",
          kind: "pair",
          rank: "likely",
          digest: "digest-pur-skipped",
          members: [
            {
              entity: "purchase",
              id: "PUR-9S2T",
              label: "Harbor Market",
              role: "member",
              facts: [
                { key: "date", label: "Date", value: "May 18, 2026" },
                { key: "total", label: "Total", value: "$24.15" },
                { key: "paymentStatus", label: "Payment", value: "Unpaid" },
                { key: "items", label: "Items", value: "Olive oil" },
              ],
            },
            {
              entity: "purchase",
              id: "PUR-2V3W",
              label: "Harbor Market",
              role: "member",
              facts: [
                { key: "date", label: "Date", value: "May 19, 2026" },
                { key: "total", label: "Total", value: "$24.15" },
                { key: "paymentStatus", label: "Payment", value: "Paid" },
                { key: "items", label: "Items", value: "Bank charge" },
              ],
            },
          ],
          evidence: [
            {
              code: "same_store_exact_total_bank_match",
              weight: "strong",
              text: "Same store and total, $24.15, 1 day apart",
            },
          ],
          aiNote: null,
          cause: null,
          isMergeAvailable: false,
          createdAt: "2026-12-16T12:00:00.000Z",
        },
      ],
      possibleRows: [],
    },
  ],
};

const EMPTY_LIST: DuplicatesListOutput = {
  totalCount: 0,
  possibleCount: 0,
  groups: [],
};

const INITIAL_SKIPPED: ReadonlyMap<string, KeepSeparateSkippedRow> = new Map([
  [
    SKIPPED_PURCHASE_ID,
    {
      questionId: SKIPPED_PURCHASE_ID,
      reason: "stale_evidence",
      detail: "The facts changed. Check this pair again.",
    },
  ],
]);

function createSeededCompareClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        retry: false,
      },
    },
  });

  client.setQueryData(
    ["duplicate-compare-batch", "vendor", ["VEN-2A3B", "VEN-4C5D"]],
    {
      items: [
        {
          id: "VEN-2A3B",
          name: "North Bakery",
          aliases: ["North Bakery"],
          kind: "merchant",
          website: "https://northbakery.example",
          notes: null,
          fields: {
            role: liveEnvelope("retailer"),
            purchaseCount: liveEnvelope(4),
            spend: liveEnvelope(128.5),
            statementLabels: liveEnvelope(["NORTH BAKERY"]),
          },
        },
        {
          id: "VEN-4C5D",
          name: "The North Bakery LLC",
          aliases: [],
          kind: "merchant",
          website: null,
          notes: null,
          fields: {
            role: liveEnvelope("retailer"),
            purchaseCount: liveEnvelope(2),
            spend: liveEnvelope(50.9),
            statementLabels: liveEnvelope(["THE NORTH BAKERY LLC"]),
          },
        },
      ],
    },
  );

  client.setQueryData(
    ["duplicate-compare-batch", "vendor", ["VEN-7G8H", "VEN-9J2K"]],
    {
      items: [
        {
          id: "VEN-7G8H",
          name: "River Hardware",
          aliases: [],
          kind: "merchant",
          website: "https://riverhardware.example",
          notes: null,
          fields: {
            role: liveEnvelope("retailer"),
            purchaseCount: liveEnvelope(3),
            spend: liveEnvelope(94.2),
            statementLabels: liveEnvelope(["RIVER HARDWARE"]),
          },
        },
        {
          id: "VEN-9J2K",
          name: "River Hardware Outlet",
          aliases: [],
          kind: "merchant",
          website: null,
          notes: null,
          fields: {
            role: liveEnvelope("retailer"),
            purchaseCount: liveEnvelope(1),
            spend: liveEnvelope(21),
            statementLabels: liveEnvelope(["RIVER HARDWARE OUTLET"]),
          },
        },
      ],
    },
  );

  return client;
}

const SEEDED_IMAGES = Object.fromEntries(
  [
    ["vendor", "VEN-2A3B"],
    ["vendor", "VEN-4C5D"],
    ["vendor", "VEN-7G8H"],
    ["vendor", "VEN-9J2K"],
    ["purchase", "PUR-2A3B"],
    ["purchase", "PUR-4C5D"],
    ["purchase", "PUR-6E7F"],
    ["purchase", "PUR-8G9H"],
    ["purchase", "PUR-3K4M"],
    ["purchase", "PUR-5N6P"],
    ["purchase", "PUR-7Q8R"],
    ["purchase", "PUR-9S2T"],
    ["purchase", "PUR-2V3W"],
  ].map(([entityKind, entityId]) => [
    entityDisplayImageKey({
      entityKind: entityKind as "vendor" | "purchase",
      entityId: entityId!,
    }),
    null,
  ]),
);

const NOOP_KEEP_SEPARATE = async (): Promise<KeepSeparateDuplicatesOutput> => ({
  appliedIds: [],
  skipped: [],
});

export function LikelyDuplicatesListSpecimen() {
  const client = useMemo(() => createSeededCompareClient(), []);
  const [resetKey, setResetKey] = useState(0);

  const handleKeepSeparate = async (
    questionIds: readonly string[],
  ): Promise<KeepSeparateDuplicatesOutput> => {
    const appliedIds: string[] = [];
    const skipped: KeepSeparateDuplicatesOutput["skipped"] = [];
    for (const id of questionIds) {
      if (id === SKIPPED_PURCHASE_ID) {
        skipped.push({
          questionId: id,
          reason: "stale_evidence",
          detail: "The facts changed. Check this pair again.",
        });
      } else {
        appliedIds.push(id);
      }
    }
    return { appliedIds, skipped };
  };

  const handleMerge = async (
    rows: readonly MergeDuplicateRowInput[],
  ): Promise<MergeDuplicatesOutput> => {
    const merged: MergeDuplicatesOutput["merged"] = [];
    for (const item of rows) {
      const match = SAMPLE_LIST.groups
        .flatMap((group) => [...group.rows, ...group.possibleRows])
        .find((row) => row.id === item.questionId);
      const kept = match?.members.find((member) => member.id === item.keepId);
      merged.push({
        questionId: item.questionId,
        receiptId: `00000000-0000-4000-8000-${item.questionId.slice(-12)}`,
        survivor: {
          entity: kept?.entity ?? "vendor",
          id: kept?.id ?? item.keepId,
          label: kept?.label ?? null,
        },
      });
    }
    return { merged, skipped: [] };
  };

  return (
    <QueryClientProvider client={client}>
      <EntityDisplayImagesProvider refs={[]} seeded={SEEDED_IMAGES}>
        <div className="grid min-w-0 gap-6" onClickCapture={interceptLinks}>
          <Demo
            label="Grouped list (nested cause, multi-donor group, AI note, skipped row, folded Possible)"
            stack
          >
            <div className="flex justify-end">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setResetKey((count) => count + 1)}
              >
                Reset sample
              </Button>
            </div>
            <LikelyDuplicatesListView
              key={resetKey}
              data={SAMPLE_LIST}
              initialSkipped={INITIAL_SKIPPED}
              onKeepSeparate={handleKeepSeparate}
              onMerge={handleMerge}
              mergeUndoOperations={{
                undoMerge: async (input) => ({
                  status: "undone",
                  entity: input.entity ?? "vendor",
                  id: input.id,
                  receiptId: input.receiptId,
                  alreadyUndone: false,
                  restoredRows: 2,
                  deletedRows: 0,
                  reinsertedRows: 0,
                  restoredDecisions: 0,
                  appendedDecisions: 1,
                }),
              }}
            />
          </Demo>

          <div className="grid min-w-0 gap-4 lg:grid-cols-3">
            <Demo label="Empty" stack>
              <LikelyDuplicatesListView
                data={EMPTY_LIST}
                showHeader={false}
                onKeepSeparate={NOOP_KEEP_SEPARATE}
              />
            </Demo>
            <Demo label="Loading" stack>
              <LikelyDuplicatesListView
                isPending
                showHeader={false}
                onKeepSeparate={NOOP_KEEP_SEPARATE}
              />
            </Demo>
            <Demo label="Error" stack>
              <LikelyDuplicatesListView
                error={new Error("Could not reach the duplicates read.")}
                onRetry={() => {}}
                showHeader={false}
                onKeepSeparate={NOOP_KEEP_SEPARATE}
              />
            </Demo>
          </div>
        </div>
      </EntityDisplayImagesProvider>
    </QueryClientProvider>
  );
}
