import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { Page } from "~/entity/page/page";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { Badge } from "~/ui/primitives/badge";

import { RecordPageBody } from "./record-page-body";

installFeatures();
await ensureAllEntityWebPlugins();

const purchaseId = testShortcode("purchase", "synthetic-inline-receipt");
const expenseId = testShortcode("expense", "synthetic-inline-receipt");
const productId = testShortcode("product", "synthetic-inline-receipt");
const categoryId = testShortcode(
  "spendingCategory",
  "synthetic-inline-receipt",
);
const settlement = {
  status: "pending",
  transactionCount: 0,
  postedTransactionCount: 0,
  outstandingTransactionCount: 0,
  postedTotal: 0,
  projectedTotal: 0,
  expectedRemainder: 36,
  postedRefundTotal: 0,
  delta: null,
} as const;
const computed = <T,>(value: T) => ({
  current: {
    assignment: null,
    controls: { kind: "readonly" as const, reason: "computed" as const },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "value" as const, value },
      provenance: { kind: "computed" as const },
    },
  },
});
const record = mock(getEntityDetailOutputSchema("purchase"), {
  seed: 7,
  overrides: {
    id: purchaseId,
    displayName: "Synthetic Hardware Supply",
    orderId: "SYNTHETIC-1042",
    date: "2026-12-28",
    statedTotal: 36,
    createdAt: new Date("2026-12-29T15:03:00Z"),
    fields: {
      reconciliation: computed("match" as const),
      expenseCount: computed(2),
      expenseTotal: computed(36),
      financialReconciliation: computed(settlement),
      dataQuality: computed({
        status: "complete" as const,
        score: 100,
        passed: 9,
        missing: 0,
        exempt: 0,
        facets: [],
        gaps: [],
        exceptions: [],
        relatedExceptions: [],
        relatedGaps: [
          {
            check: "product_brand",
            targetType: "product",
            targetId: productId,
            facet: "identity" as const,
            kind: "missing" as const,
            message: "Product brand is missing.",
          },
        ],
      }),
    },
  },
});

const expenseName = "Brass couplings, pack of two";
const productName = "Synthetic brass coupling";
const rows = [
  {
    id: expenseId,
    name: expenseName,
    cost: 32,
    productId,
    productName,
    lineKind: "principal" as const,
    productQuantity: 2,
    fields: { productId: computed(productId) },
    spendingCategoryAllocations: [
      {
        spendingCategoryId: categoryId,
        spendingCategoryName: "Synthetic repairs",
        amount: 32,
        basis: "principal" as const,
        incomplete: false,
        suggested: true as const,
      },
    ],
  },
  {
    id: testShortcode("expense", "synthetic-inline-tax"),
    name: "Tax",
    cost: 4,
    lineKind: "tax" as const,
    spendingCategoryAllocations: [
      {
        spendingCategoryId: categoryId,
        spendingCategoryName: "Synthetic repairs",
        amount: 4,
        basis: "principal" as const,
        incomplete: false,
      },
    ],
  },
];

const expenseRows = rows.map((overrides, index) => ({
  ...mock(getEntityListItemSchema("expense"), { seed: index + 9, overrides }),
  actions: [],
}));

it.each([
  [1440, "light"],
  [1440, "dark"],
  [375, "light"],
  [375, "dark"],
] as const)(
  "renders the synthetic purchase at %ipx in %s",
  async (width, theme) => {
    const harness = createEditorBrowserTestHarness();
    const unsubscribe = harness.router.history.subscribe(
      () => void harness.router.load(),
    );
    const restore = overrideOperationDispatch(async (operation, input) => {
      if (operation === "entity.list") {
        const { entity, fields, pagination } = input as {
          entity: string;
          fields?: string[];
          pagination: { pageIndex: number; pageSize: number };
        };
        const items = entity === "expense" ? expenseRows : [];
        return {
          ok: true,
          data: {
            selectedFields: fields,
            items,
            meta: {
              ...pagination,
              hasNextPage: false,
              totalCount: items.length,
              sums: {},
            },
          },
        } as never;
      }
      if (operation === "entity.graph") {
        return {
          ok: true,
          data: {
            nodes: [],
            edges: [],
            branches: [
              {
                root: { entityKind: "purchase", entityId: purchaseId },
                relationshipKey: "shipments",
                label: "Shipments",
                target: "shipment",
                totalCount: 0,
                nextOffset: null,
                items: [],
                edgeIds: [],
              },
            ],
            truncated: false,
          },
        } as never;
      }
      if (operation === "entity.connectedRecordsPreview")
        return { ok: true, data: { views: [] } } as never;
      if (operation === "entity.connectedRecords")
        return {
          ok: true,
          data: { targetEntity: "expense", items: [], totalCount: 0 },
        } as never;
      if (operation === "auditLog.list")
        return { ok: true, data: { entries: [] } } as never;
      if (operation === "entityReport.getMany") {
        const { slots } = input as { slots: string[] };
        return {
          ok: true,
          data: {
            reports: slots.map((slot) => ({
              slot,
              report: {
                blocks: [
                  {
                    kind: "note",
                    text:
                      slot === "purchase.financial-settlement"
                        ? "Only posted transactions confirm payment."
                        : "The expense lines add up to the stated total.",
                  },
                ],
              },
            })),
          },
        } as never;
      }
      return new Promise(() => {});
    });
    try {
      await page.viewport(width, width === 375 ? 1000 : 1100);
      document.documentElement.dataset.theme = theme;
      render(
        <div className="min-h-screen bg-canvas text-foreground">
          <Page
            variant="detail"
            entity="purchase"
            workspace
            title="Synthetic Hardware Supply"
            status={<Badge variant="positive">Reconciles</Badge>}
            wayfinding={false}
          >
            <RecordPageBody
              entity="purchase"
              record={record}
              onEdit={() => {}}
              surface="page"
            />
          </Page>
        </div>,
        { wrapper: harness.wrapper },
      );
      await waitFor(
        () =>
          expect(
            within(document.getElementById("expenses")!).getByRole("link", {
              name: expenseName,
            }),
          ).toBeVisible(),
        { timeout: 10_000 },
      );
      await screen.findByText("Only posted transactions confirm payment.");
      const lines = screen.getByRole("list", { name: "Receipt lines" });
      const coupling = within(lines)
        .getByRole("link", { name: expenseName })
        .closest("li")!;
      const tax = within(lines)
        .getByRole("link", { name: "Tax" })
        .closest("li")!;
      await waitFor(() =>
        expect(
          within(coupling).getByText("Product brand is missing."),
        ).toBeVisible(),
      );
      expect(within(coupling).getByText("Suggested")).toBeVisible();
      expect(
        within(coupling).getByRole("link", { name: productName }),
      ).toBeVisible();
      expect(within(coupling).getByText("$32.00")).toBeVisible();
      expect(
        within(tax).getByRole("link", { name: "Synthetic repairs" }),
      ).toBeVisible();
      expect(within(tax).queryByText("Suggested")).toBeNull();
      expect(within(tax).queryByText("Product brand is missing.")).toBeNull();
      expect(
        screen.getByRole("link", { name: "Pending bank match" }),
      ).toHaveAttribute("href", "#financial-settlement");
      await waitFor(() =>
        expect(screen.getByText("No shipment linked")).toBeVisible(),
      );
      expect(document.documentElement.scrollWidth).toBe(width);

      const capture = import.meta.env.VITE_INLINE_RECEIPT_CAPTURE as
        | string
        | undefined;
      if (capture)
        await page.screenshot({ path: `${capture}-${width}-${theme}.png` });

      await userEvent.click(screen.getByRole("link", { name: /^Proof/u }));
      await waitFor(() =>
        expect(document.getElementById("provenance")).toBeVisible(),
      );
      expect(
        screen.getByText("Scores the checks on this purchase record only."),
      ).toBeVisible();
      const score = screen.getByRole("button", {
        name: /How purchase quality is determined/iu,
      });
      expect(within(score).getByText(/100\/100 · 9 of 9/u)).toBeVisible();
      if (capture && width === 375) {
        score.scrollIntoView({ block: "start" });
        await page.screenshot({
          path: `${capture}-${width}-${theme}-proof.png`,
          fullPage: false,
        });
      }

      await userEvent.click(
        screen.getByRole("button", { name: "Show as table" }),
      );
      expect(
        await screen.findByRole("table", { name: "Expenses" }),
      ).toBeVisible();
    } finally {
      delete document.documentElement.dataset.theme;
      restore();
      unsubscribe();
      harness.dispose();
    }
  },
);
