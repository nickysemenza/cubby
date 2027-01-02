import type { SearchDiagnostics } from "@cubby/schemas/search";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { search } from "~/integrations/tanstack-query/generated/domains/search.gen";
import { setPaused, snapshot } from "~/lib/perf/perf-store";

import { SearchDiagnosticsBar } from "./search-diagnostics";
import {
  type SearchLaneGate,
  useSearchLaneQuery,
  useSearchLaneTiming,
} from "./use-search-lane-timing";

it("separates a delayed lane's client RTT from its queue time and cached reopens", async () => {
  // The store records only for the perf overlay; this case reads it.
  setPaused(false);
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
    const lexical = {
      id: "lexical" as const,
      label: "Lexical",
      state: "ready" as const,
      startedAtOffsetMs: 0,
      clientMs: 25,
      resultCount: 1,
      diagnostics,
    };
    const lane = useSearchLaneQuery(timeline, "photos", gate, {
      queryKey: search.photos.queryKey({ query: "sample", limit: 5 }),
      queryFn: fetch,
      enabled: gate === "active",
      staleTime: Infinity,
    });
    return <SearchDiagnosticsBar lanes={[lexical, lane.metrics]} />;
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

it("rebases the waterfall to the earliest active fetch after a delayed refetch wave", () => {
  const diagnostics: SearchDiagnostics = {
    totalMs: 40,
    readPolicy: "cached",
    returnedCount: 2,
    stages: [],
  };
  const ui = render(
    <SearchDiagnosticsBar
      lanes={[
        {
          id: "lexical",
          label: "Lexical",
          state: "ready",
          startedAtOffsetMs: 15_000,
          clientMs: 100,
          resultCount: 2,
          diagnostics,
        },
        {
          id: "semantic",
          label: "Semantic",
          state: "ready",
          startedAtOffsetMs: 15_010,
          clientMs: 190,
          resultCount: 2,
          diagnostics,
        },
      ]}
    />,
  );
  try {
    const lexicalRow = screen.getByTitle("Lexical starts at +0ms, 100ms");
    const semanticRow = screen.getByTitle("Semantic starts at +10ms, 190ms");
    expect(lexicalRow).toBeVisible();
    expect(semanticRow).toBeVisible();
    const lexicalBar = lexicalRow.querySelector<HTMLElement>("span[style]");
    const semanticBar = semanticRow.querySelector<HTMLElement>("span[style]");
    expect(lexicalBar?.style.left).toBe("min(100% - 1px, 0%)");
    expect(lexicalBar?.style.width).toBe("50%");
    expect(semanticBar?.style.left).toBe("min(100% - 1px, 5%)");
    expect(semanticBar?.style.width).toBe("95%");
    expect(screen.queryByText(/not yet indexed/i)).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("shows unindexed count in SearchDiagnosticsBar only when above zero", () => {
  const zeroUi = render(
    <SearchDiagnosticsBar
      lanes={[
        {
          id: "lexical",
          label: "Lexical",
          state: "ready",
          startedAtOffsetMs: 0,
          clientMs: 30,
          resultCount: 0,
          diagnostics: {
            totalMs: 22,
            readPolicy: "cached",
            returnedCount: 0,
            unindexedCount: 0,
            stages: [],
          },
        },
      ]}
    />,
  );
  try {
    expect(screen.queryByText(/not yet indexed/i)).toBeNull();
  } finally {
    zeroUi.unmount();
  }

  const diagnostics: SearchDiagnostics = {
    totalMs: 22,
    readPolicy: "cached",
    returnedCount: 0,
    unindexedCount: 12,
    stages: [],
  };
  const ui = render(
    <SearchDiagnosticsBar
      lanes={[
        {
          id: "lexical",
          label: "Lexical",
          state: "ready",
          startedAtOffsetMs: 0,
          clientMs: 30,
          resultCount: 0,
          diagnostics,
        },
      ]}
    />,
  );
  try {
    expect(screen.getByText("12 not yet indexed")).toBeVisible();
  } finally {
    ui.unmount();
  }
});
