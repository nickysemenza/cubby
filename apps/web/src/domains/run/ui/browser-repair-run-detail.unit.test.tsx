import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { vi, it, expect } from "vite-plus/test";

import { BrowserRepairRunView } from "./browser-repair-run-detail";

vi.mock("~/domains/browser-companion/ui/chrome-bridge", () => ({
  useChromeBridgeStatus: () => ({ status: null }),
}));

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
  expect(screen.getByText("Suggestions only")).toBeTruthy();
  expect(screen.getByText(/This investigation made no changes/)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByText("No changes needed")).toBeNull();
});

vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ entity }: { entity: string }) => <span>{entity}</span>,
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
  for (const entity of ["product", "expense", "shipment"])
    expect(screen.getByText(entity)).toBeTruthy();
});
