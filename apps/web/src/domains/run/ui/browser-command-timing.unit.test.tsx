import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { RepairBrowserCommands } from "./browser-repair-run-detail";

const baseCommand = {
  source: "Member" as const,
  host: "shop.example",
  deviceLabel: null,
  kind: "read" as const,
  status: "completed" as const,
};

it("shows device timings without a Pi page and keeps older command totals", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepairBrowserCommands
        runPublicId="RUN-TEST1"
        browserState={fromPartial({
          stage: "completed",
          visitedPages: [],
          browserCommands: [
            {
              ...baseCommand,
              pageRef: "first",
              elapsedMs: 2000,
              pickupMs: 200,
              captureMs: {
                load: 350,
                settle: 1200,
                read: 45,
                images: 80,
                imagePhases: { fetch: 0, upload: 60 },
              },
            },
            { ...baseCommand, pageRef: "second", elapsedMs: 1200 },
          ],
        })}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText(/200ms to claim · 1.8s to report/)).toBeTruthy();
  expect(
    screen.getByText(
      /On device · 350ms loading · 1.2s settling · 45ms reading · 80ms staging images/,
    ),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "Longest image operations (may overlap) · 0ms fetch · 60ms upload",
    ),
  ).toBeTruthy();
  expect(screen.getByText(/1.2s total/)).toBeTruthy();
  expect(screen.getAllByText(/On device ·/)).toHaveLength(1);
  expect(screen.queryByText(/Slowest individual image operations/)).toBeNull();
});
