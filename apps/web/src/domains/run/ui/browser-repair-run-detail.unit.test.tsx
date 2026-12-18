import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterAll, vi, it, expect } from "vite-plus/test";

import { BrowserRepairRunView } from "./browser-repair-run-detail";

// The timing suite can load this view before the reference mock in a shared worker.
vi.hoisted(() => vi.resetModules());
afterAll(() => vi.resetModules());
it("distinguishes uncommitted suggestions from a clean investigation", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "completed",
          startedAt: "2026-11-01T00:00:00Z",
          endedAt: "2026-11-01T00:00:03Z",
        })}
        browserState={fromPartial({
          stage: "completed",
          savedOrders: { loaded: 25, total: 27 },
          visitedPages: [],
          latestProposal: {
            status: "findings_only",
            proposal: {
              summary: "Located an order page",
              findings: [],
              actions: [
                {
                  kind: "record_browser_evidence",
                  id: "order",
                  label: "Save order link",
                  rationale: "The receipt identifies the order.",
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/25\/27 saved orders loaded/)).toBeTruthy();
  expect(screen.getByText("Suggestions only")).toBeTruthy();
  expect(screen.getByText(/This investigation made no changes/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText("No changes needed")).toBeNull();
});

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- EntityRefLink resolves titles through queries; the stub renders the entity alone.
vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ entity, id }: { entity: string; id: string }) => (
    <span>
      {entity} {id}
    </span>
  ),
}));
it("shows the source and whole parcel before member approval", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserRepairRunView
        run={fromPartial({
          status: "running",
          startedAt: "2026-01-02T00:00:00Z",
        })}
        browserState={fromPartial({
          visitedPages: [],
          latestProposal: {
            status: "proposed",
            proposal: {
              summary: "Review contents",
              findings: [],
              actions: [
                {
                  kind: "attach_parcel_line",
                  label: "Two blue cups",
                  id: "cups",
                  rationale: "Packing slip confirms the parcel contents",
                  purchaseShortcode: "PUR-TEST2",
                  shipmentShortcode: "SHIP-TEST2",
                  expenseShortcode: "EXP-TEST2",
                  productShortcode: "PRD-TEST2",
                  trackingNumber: "TESTTRACKA",
                  sourceUrl: "https://store.example/orders/test",
                  evidenceQuote: "TESTTRACKA contains two blue cups",
                  quantity: 2,
                },
              ],
            },
          },
        })}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("checkbox", { name: "Two blue cups" })).toBeTruthy();
  expect(
    screen.getByText(/store.example.*TESTTRACKA contains two blue cups/),
  ).toBeTruthy();
  expect(screen.getByText("Attach 2 · TESTTRACKA")).toBeTruthy();
  for (const entity of [
    "purchase PUR-TEST2",
    "product PRD-TEST2",
    "expense EXP-TEST2",
    "shipment SHIP-TEST2",
  ])
    expect(screen.getByText(entity)).toBeTruthy();
});
