import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { run as runOperations } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { workQueue } from "~/integrations/tanstack-query/generated/domains/workQueue.gen";

import {
  PurchasePaymentFacts,
  purchaseSectionTabs,
  PurchaseStorySections,
  PurchaseStorySupplement,
  purchaseStoryTabs,
} from "./purchase-story-tabs";

describe("purchaseStoryTabs", () => {
  it("declares the 7 Purchase story tabs in order with the Checklist count", () => {
    expect(purchaseStoryTabs(7)).toEqual([
      { id: "overview", label: "Overview" },
      { id: "lines-and-payment", label: "Lines and payment" },
      { id: "evidence", label: "Evidence" },
      { id: "checklist", label: "Checklist", count: 7 },
      { id: "work-and-receipts", label: "Work and receipts" },
      { id: "changes", label: "Changes" },
      { id: "stored-record", label: "Stored record" },
    ]);
  });

  it("maps legacy Purchase sections to their story tabs", () => {
    expect(purchaseSectionTabs("expenses")).toEqual([
      "overview",
      "lines-and-payment",
    ]);
    expect(purchaseSectionTabs("financial-settlement")).toEqual([
      "overview",
      "lines-and-payment",
    ]);
    expect(purchaseSectionTabs("shipments")).toEqual([
      "overview",
      "lines-and-payment",
    ]);
    expect(purchaseSectionTabs("emails")).toEqual(["evidence"]);
    expect(purchaseSectionTabs("runs")).toEqual([
      "evidence",
      "work-and-receipts",
    ]);
  });
});

describe("PurchaseStorySections", () => {
  it("renders Lines and payment headings even when shipments is hidden", () => {
    render(
      <PurchaseStorySections
        view="lines-and-payment"
        sections={[
          { section: { id: "expenses" }, hidden: false },
          { section: { id: "shipments" }, hidden: true },
          { section: { id: "financial-settlement" }, hidden: false },
        ]}
        render={(item) => (
          <div data-testid={item.section.id}>{item.section.id}</div>
        )}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "What was bought" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        name: "What arrived and what was charged",
      }),
    ).toBeVisible();
  });
});

describe("PurchasePaymentFacts", () => {
  it("shows Order total and Matched bank payments when settled", () => {
    render(
      <PurchasePaymentFacts
        record={{
          statedTotal: 110.79,
          financialReconciliation: {
            status: "match",
            postedTotal: 110.79,
            pendingTotal: 0,
            projectedTotal: 110.79,
            postedRefundTotal: 0,
            expectedRemainder: 0,
            delta: 0,
            transactionCount: 2,
            postedTransactionCount: 2,
            pendingTransactionCount: 0,
            outstandingTransactionCount: 0,
          },
        }}
      />,
    );
    expect(screen.getByText("Order total")).toBeVisible();
    expect(screen.getByText("Matched bank payments")).toBeVisible();
    expect(screen.getAllByText("$110.79")).toHaveLength(2);
  });

  it("shows Order total and No payment found when no bank payment matched", () => {
    render(
      <PurchasePaymentFacts
        record={{
          statedTotal: 42.5,
          financialReconciliation: {
            status: "unknown",
            postedTotal: 0,
            pendingTotal: 0,
            projectedTotal: 0,
            postedRefundTotal: 0,
            expectedRemainder: 42.5,
            delta: -42.5,
            transactionCount: 0,
            postedTransactionCount: 0,
            pendingTransactionCount: 0,
            outstandingTransactionCount: 0,
          },
        }}
      />,
    );
    expect(screen.getByText("Order total")).toBeVisible();
    expect(screen.getByText("$42.50")).toBeVisible();
    expect(screen.getByText("No payment found")).toBeVisible();
  });
});

describe("PurchaseStorySupplement work-and-receipts", () => {
  it("renders Run attempt receipts and AI costs with shared-receipt wording", async () => {
    const purchaseId = testShortcode("purchase", "synthetic-purchase");
    const runId = testShortcode("run", "synthetic-run");
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } },
    });
    client.setQueryData(
      runOperations.history.queryOptions({ purchaseId }).queryKey,
      {
        runs: [
          {
            publicId: runId,
            purpose: "purchase_repair",
            vendorAccountLabel: "Synthetic Account",
            vendorName: "Synthetic Store",
            trigger: "scheduled",
            status: "completed",
            startedAt: "2027-01-01T10:00:00.000Z",
            endedAt: "2027-01-01T10:01:00.000Z",
            ordersSeen: 1,
            imported: 0,
            updated: 1,
            skipped: 0,
            failureCode: null,
            standardCost: 0.04,
            chargedCost: 0.04,
            standardUnpricedCount: 0,
            chargedUnpricedCount: 0,
            savings: 0,
            comparedCalls: 2,
            count: 2,
            chargedComplete: true,
          },
        ],
      },
    );
    client.setQueryData(
      workQueue.attempts.queryOptions({ id: purchaseId }).queryKey,
      { items: [], more: false },
    );
    client.setQueryData(
      workQueue.forRecord.queryOptions({ id: purchaseId }).queryKey,
      { questions: [] },
    );

    const root = createRootRoute({ component: Outlet });
    const page = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => (
        <PurchaseStorySupplement
          record={{ id: purchaseId }}
          view="work-and-receipts"
        />
      ),
    });
    const work = createRoute({ getParentRoute: () => root, path: "/work" });
    const runRoute = createRoute({
      getParentRoute: () => root,
      path: "/runs/$runId",
    });
    const router = createRouter({
      routeTree: root.addChildren([page, work, runRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Receipts and cost")).toBeVisible();
    expect(
      screen.getByText(/\$0\.0400 across 1 run \(2 AI calls\)/u),
    ).toBeVisible();
    expect(
      screen.getByText(
        /Shared runs show their full cost here and count once in the household total\./u,
      ),
    ).toBeVisible();
    expect(screen.getByText("Synthetic Store")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "View work for this purchase" }),
    ).toBeVisible();
  });
});
