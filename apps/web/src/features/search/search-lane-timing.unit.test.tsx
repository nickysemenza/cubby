import type { SearchDiagnostics } from "@cubby/schemas/search";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { snapshot } from "~/lib/perf/perf-store";

import { SearchDiagnosticsBar } from "./search-diagnostics";
import {
  type SearchLaneGate,
  useSearchLaneQuery,
  useSearchLaneTiming,
} from "./use-search-lane-timing";

it("separates a delayed lane's client RTT from its queue time and cached reopens", async () => {
  const client = new QueryClient();
  let now = 100;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const diagnostics: SearchDiagnostics = {
    totalMs: 14,
    readPolicy: "cached",
    returnedCount: 0,
    stages: [{ name: "vectorize", durationMs: 9 }],
  };
  const response = Promise.withResolvers<{
    results: never[];
    diagnostics: SearchDiagnostics;
  }>();
  const fetch = vi.fn(() => response.promise);
  const sampleCount = snapshot().commandSearch.records.length;
  function Panel({ gate }: { gate: SearchLaneGate }) {
    const timeline = useSearchLaneTiming("sample", undefined, true);
    const lane = useSearchLaneQuery(timeline, "photos", gate, {
      queryKey: search.photos.queryKey({ query: "sample", limit: 5 }),
      queryFn: fetch,
      enabled: gate === "active",
      staleTime: Infinity,
    });
    return <SearchDiagnosticsBar lanes={[lane.metrics]} />;
  }
  const view = (gate: SearchLaneGate) => (
    <QueryClientProvider client={client}>
      <Panel gate={gate} />
    </QueryClientProvider>
  );
  const ui = render(view("idle"));
  try {
    now = 150;
    ui.rerender(view("active"));
    expect(screen.getByText("pending")).toBeVisible();
    now = 190;
    await act(async () => response.resolve({ results: [], diagnostics }));
    expect(
      await screen.findByTitle("Photos starts at +50ms, 40ms"),
    ).toBeVisible();
    fireEvent.click(screen.getByTitle("Inspect Photos query"));
    expect(screen.getByText("vectorize")).toBeVisible();
    expect(screen.getByText("9ms")).toBeVisible();
    expect(snapshot().commandSearch.records.slice(sampleCount)).toMatchObject([
      { phase: "photos", durationMs: 40, serverMs: 14 },
    ]);
    ui.rerender(view("skipped"));
    expect(screen.queryByText("vectorize")).toBeNull();
    now = 300;
    ui.rerender(view("active"));
    expect(screen.getByTitle("Photos starts at +200ms, 0ms")).toBeVisible();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    client.clear();
    clock.mockRestore();
  }
});
