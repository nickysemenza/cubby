import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { planDetailPage } from "~/entity/entity-detail/plan/plan-detail-page";
import { entityMetadata } from "~/entity/metadata";
import type { DetailPresentation } from "~/entity/model/read-presentation";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { Page } from "~/entity/page/page";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";
import { Badge } from "~/ui/primitives/badge";

import { recordStateOf } from "../record-header";
import { RecordPageBody } from "./record-page-body";

installFeatures();
await ensureAllEntityWebPlugins();

const purchaseId = testShortcode("purchase", "synthetic-inline-receipt");
const laterProductId = testShortcode("product", "synthetic-later-receipt-line");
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
const purchaseRecord = (
  status: "pending" | "match" | "mismatch" | "partly_settled" | "unknown",
  count: number,
  linkedPending: boolean,
  allUnpriced: boolean,
) =>
  mock(getEntityDetailOutputSchema("purchase"), {
    seed: 7,
    overrides: {
      id: purchaseId,
      displayName: "Synthetic Hardware Supply",
      orderId: "SYNTHETIC-1042",
      date: "2026-12-28",
      statedTotal: 36,
      unpricedExpenseCount: allUnpriced ? count : count > 2 ? 1 : 0,
      incurredExpenseCount: status === "mismatch" ? count - 1 : count,
      unpricedIncurredExpenseCount: allUnpriced ? count : count > 2 ? 1 : 0,
      createdAt: new Date("2026-12-29T15:03:00Z"),
      fields: {
        reconciliation: computed(
          status === "mismatch" ? ("mismatch" as const) : ("match" as const),
        ),
        ...(status === "match"
          ? { effectiveDeliveryStatus: computed("delivered" as const) }
          : {}),
        expenseCount: computed(count),
        expenseTotal: computed(
          allUnpriced ? 0 : status === "mismatch" ? 32 : 36,
        ),
        financialReconciliation: computed({
          ...settlement,
          status,
          ...(linkedPending
            ? {
                transactionCount: 1,
                outstandingTransactionCount: 1,
                projectedTotal: 36,
                delta: 0,
              }
            : status === "match" ||
                status === "mismatch" ||
                status === "partly_settled"
              ? {
                  transactionCount: 1,
                  bankTransactionCount: 1,
                  postedTransactionCount: 1,
                  postedTotal: 36,
                  projectedTotal: 36,
                  expectedRemainder: 0,
                  delta: 0,
                }
              : {}),
        }),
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
            {
              check: "product_external_id",
              targetType: "product",
              targetId: laterProductId,
              facet: "identity" as const,
              kind: "missing" as const,
              message: "No model or external identifier is recorded.",
            },
            ...["product_image", "product_display_image"].map((check) => ({
              check,
              targetType: "product",
              targetId: productId,
              facet: "identity" as const,
              kind: "missing" as const,
              message:
                check === "product_image"
                  ? "No original photo."
                  : "No display image.",
            })),
          ],
        }),
      },
    },
  });

function wirePage(
  harness: ReturnType<typeof createEditorBrowserTestHarness>,
): DetailPresentation {
  const input = {
    page: entityMetadata(harness.queryClient, "purchase").summary.page,
    surface: "page" as const,
    can: (id: string) => id === "edit",
  };
  const pending = planDetailPage({ ...input, loadOf: () => undefined });
  const empty = planDetailPage({
    ...input,
    loadOf: () => ({ state: "empty" }),
  });
  const sections = (["main", "side", "tab"] as const).flatMap((place) =>
    (place === "tab"
      ? [...pending.tabs, ...pending.moreTabs]
      : pending[place]
    ).map(({ id, folded, emptyActions }) => ({
      id,
      place,
      folded,
      keepWhenEmpty: empty.linkTargets[id]?.place === place,
      emptyActions: [...emptyActions],
    })),
  );
  return {
    version: 1,
    surface: "page",
    actions: ["edit", "future-verb"],
    sections,
  };
}

const expenseName =
  "Brass couplings, pack of two, 3/4 inch × 1/2 inch with lead-free compression fittings";
const productName = "Synthetic brass coupling";
const rows = [
  {
    id: expenseId,
    name: expenseName,
    cost: 32,
    productId,
    productName,
    lineKind: "principal" as const,
    printedQuantity: 2,
    productQuantity: 1.5,
    productQuantityUnit: "lb" as const,
    spendingCategoryId: categoryId,
    fields: {
      productId: computed(productId),
      spendingCategoryId: computed(categoryId),
    },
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
        amount: 3,
        basis: "positive" as const,
        incomplete: true,
      },
      {
        spendingCategoryId: null,
        spendingCategoryName: null,
        amount: 1,
        basis: "unclassified" as const,
        incomplete: true,
      },
    ],
  },
];

const expenseRows = rows.map((overrides, index) => ({
  ...mock(getEntityListItemSchema("expense"), {
    seed: index + 9,
    overrides: {
      ...overrides,
      future: false,
      fields: { ...overrides.fields, lineKind: computed(overrides.lineKind) },
    },
  }),
  actions: [],
}));

it.each([
  [1440, "light", "match", "Payment settled"],
  [1440, "dark", "partly_settled", "Partly settled"],
  [375, "light", "pending", "No payment found"],
  [375, "dark", "mismatch", "Payment mismatch"],
  [390, "light", "unknown", "No payment found"],
  [390, "dark", "pending", "Awaiting bank posting"],
] as const)(
  "renders the synthetic purchase at %ipx in %s",
  async (width, theme, status, paymentLabel) => {
    const manyRows = status === "partly_settled";
    const allUnpriced = status === "unknown";
    const planned = status === "mismatch";
    const incompleteTax = {
      ...expenseRows[1]!,
      spendingCategoryAllocations: [
        {
          spendingCategoryId: categoryId,
          spendingCategoryName: "Synthetic repairs",
          amount: 4,
          basis: "positive" as const,
          incomplete: true,
        },
      ],
    };
    const allExpenses = manyRows
      ? [
          expenseRows[0]!,
          incompleteTax,
          ...Array.from({ length: 49 }, (_, i) => ({
            ...expenseRows[1]!,
            id: testShortcode("expense", `extra-receipt-line-${i}`),
            name: `Synthetic extra line ${i + 1}`,
          })),
          {
            ...expenseRows[0]!,
            id: testShortcode("expense", "unpriced-later-line"),
            name: "Synthetic unpriced later line",
            cost: null,
            productId: laterProductId,
            productName: "Synthetic later product",
            fields: {
              ...expenseRows[0]!.fields,
              productId: computed(laterProductId),
            },
          },
        ]
      : expenseRows.map((row, index) => ({
          ...row,
          cost: allUnpriced ? null : row.cost,
          future: planned && index === 1,
          productName: allUnpriced && index === 0 ? row.name : row.productName,
          spendingCategoryAllocations: allUnpriced
            ? row.spendingCategoryAllocations?.map((allocation) => ({
                ...allocation,
                amount: null,
              }))
            : row.spendingCategoryAllocations,
        }));
    const record = purchaseRecord(
      status,
      allExpenses.length,
      paymentLabel === "Awaiting bank posting",
      allUnpriced,
    );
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
        const rows = entity === "expense" ? allExpenses : [];
        const start = pagination.pageIndex * pagination.pageSize;
        const end = start + pagination.pageSize;
        const items = rows.slice(start, end);
        return {
          ok: true,
          data: {
            selectedFields: fields,
            items,
            meta: {
              ...pagination,
              hasNextPage: end < rows.length,
              totalCount: rows.length,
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
            status={
              <Badge variant="positive">
                {
                  recordStateOf(harness.queryClient, "purchase", record)?.option
                    .label
                }
              </Badge>
            }
            wayfinding={false}
          >
            <RecordPageBody
              entity="purchase"
              record={{ ...record, presentation: wirePage(harness) }}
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
            within(document.getElementById("expenses")!).getAllByRole("link", {
              name: expenseName,
            })[0],
          ).toBeVisible(),
        { timeout: 10_000 },
      );
      await screen.findByText("Only posted transactions confirm payment.");
      const mobile = width < 768;
      const section = within(document.getElementById("expenses")!);
      expect(section.queryByRole("table") === null).toBe(mobile);
      // A table line's detail is the row beneath it.
      const lineOf = (name: string) => {
        const link = section.getAllByRole("link", { name })[0]!;
        const row = link.closest<HTMLElement>(mobile ? "li" : "tr")!;
        const detail = mobile ? null : row.nextElementSibling;
        const parts = [row, ...(detail instanceof HTMLElement ? [detail] : [])];
        return {
          row,
          has: (text: string) =>
            parts.some((part) => part.textContent?.includes(text)),
        };
      };
      const coupling = lineOf(expenseName);
      const tax = lineOf("Tax");
      expect(within(coupling.row).getByText(/1\.5 lb/u)).toBeVisible();
      const gaps = section.getAllByRole("button", {
        name: "Missing · brand, image",
      })[0]!;
      await waitFor(() => expect(gaps).toBeVisible());
      expect(section.queryByText("Product brand is missing.")).toBeNull();
      const order = document.getElementById("order");
      expect(Boolean(order?.getClientRects().length)).toBe(!mobile);
      if (mobile)
        await userEvent.click(
          screen.getByRole("button", { name: "All details" }),
        );
      expect(order).toBeVisible();
      if (mobile)
        await userEvent.click(
          screen.getByRole("button", { name: "Fewer details" }),
        );
      expect(
        screen.getByText(planned ? "Needs review" : "Receipt reconciles"),
      ).toBeVisible();
      expect(coupling.has("Suggested")).toBe(true);
      expect(
        within(coupling.row)
          .getAllByRole("link", {
            name: allUnpriced ? expenseName : productName,
          })
          .at(-1),
      ).toBeVisible();
      expect(coupling.has("$32")).toBe(!allUnpriced);
      expect(tax.has("Planned")).toBe(planned);
      expect(tax.has("Excluded from expense total")).toBe(planned);
      // A split names each share's amount, whatever has no category included.
      expect(tax.has("Synthetic repairs")).toBe(true);
      expect(tax.has("$3.00")).toBe(!manyRows && !allUnpriced);
      expect(tax.has("$1.00")).toBe(!manyRows && !allUnpriced);
      expect(tax.has("Uncategorized")).toBe(!manyRows);
      expect(tax.has("Incomplete allocation")).toBe(true);
      expect(tax.has("Suggested")).toBe(false);

      // The purchase's own total, planned line left out, under every line.
      const label = allUnpriced
        ? "All incurred expenses unpriced"
        : manyRows
          ? "Priced expense subtotal"
          : "Expense total";
      const total = section
        .getByText(label)
        .closest<HTMLElement>(mobile ? "div" : "tr")!;
      expect(total.textContent).toContain(
        allUnpriced ? "—" : planned ? "$32.00" : "$36.00",
      );
      expect(total.getBoundingClientRect().top).toBeGreaterThan(
        tax.row.getBoundingClientRect().top,
      );
      expect(section.queryByText("Stated total") !== null).toBe(planned);
      expect(screen.queryByText(/^\$0(?:\.00)?$/u)).toBeNull();
      // Every line is drawn: nothing is held back or waits for a scroll.
      expect(
        section.queryByRole("link", {
          name: "Synthetic unpriced later line",
        }) !== null,
      ).toBe(manyRows);
      expect(
        section.queryByRole("button", { name: /View all|Load more/u }),
      ).toBeNull();
      expect(screen.getByRole("link", { name: paymentLabel })).toHaveAttribute(
        "href",
        "#financial-settlement",
      );
      await waitFor(() =>
        expect(
          screen.getByText(
            status === "match" ? "Delivery · Delivered" : "No shipment linked",
          ),
        ).toBeVisible(),
      );
      expect(document.documentElement.scrollWidth).toBe(width);

      const capture = import.meta.env.VITE_INLINE_RECEIPT_CAPTURE as
        | string
        | undefined;
      if (capture)
        await page.screenshot({ path: `${capture}-${width}-${theme}.png` });

      await userEvent.click(gaps);
      await waitFor(() =>
        expect(section.getByText("Product brand is missing.")).toBeVisible(),
      );
      expect(section.getByText("No original photo.")).toBeVisible();
      expect(section.getByText("No display image.")).toBeVisible();
      await userEvent.click(gaps);

      await userEvent.click(screen.getByRole("link", { name: /^Proof/u }));
      await waitFor(() =>
        expect(document.getElementById("provenance")).toBeVisible(),
      );
      const proof = document.getElementById("provenance")!;
      expect(
        parseFloat(getComputedStyle(proof).scrollMarginTop),
      ).toBeGreaterThan(0);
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

      // Only a phone offers a table instead of its rows.
      const showTable = section.queryByRole("button", {
        name: "Show as table",
      });
      expect(showTable !== null).toBe(mobile);
      if (showTable) await userEvent.click(showTable);
      expect(
        await section.findByRole("table", { name: "Receipt lines" }),
      ).toBeVisible();
    } finally {
      delete document.documentElement.dataset.theme;
      restore();
      unsubscribe();
      harness.dispose();
    }
  },
);
