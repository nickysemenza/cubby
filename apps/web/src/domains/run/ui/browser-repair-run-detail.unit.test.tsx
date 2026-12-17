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
