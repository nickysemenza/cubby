import type { ClassifyImageProvenanceOut } from "@cubby/schemas/maintenance";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import {
  ImageProvenanceAction,
  RecomputeAction,
} from "~/domains/maintenance/ui/maintenance-tools";
import { maintenance } from "~/integrations/tanstack-query/generated/domains/maintenance.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

const cursorOne = "00000000-0000-4000-8000-000000000001";
const cursorTwo = "00000000-0000-4000-8000-000000000002";

function page(nextCursor: string | null): ClassifyImageProvenanceOut {
  return {
    dryRun: false,
    batches: 1,
    scanned: 25,
    classified: 1,
    capturedAtSeeded: 0,
    unresolved: 24,
    remaining: 25,
    nextCursor,
    stopped: "limit",
  };
}

let harness: ReturnType<typeof createBrowserTestHarness>;

describe("ImageProvenanceAction", () => {
  beforeEach(() => {
    harness = createBrowserTestHarness();
  });

  afterEach(() => {
    harness.dispose();
  });

  it("keeps preview and apply cursors separate and continues each from its own cursor", async () => {
    const calls: Array<{ dryRun: boolean; afterId?: string }> = [];
    const classify = maintenance.classifyImageProvenance.withTransport(
      async ({ input }) => {
        calls.push(input);
        if (input.dryRun) {
          return page(
            calls.filter((call) => call.dryRun).length === 1 ? cursorOne : null,
          );
        }
        return page(
          calls.filter((call) => !call.dryRun).length === 1 ? cursorTwo : null,
        );
      },
    );

    render(
      <ImageProvenanceAction
        operations={{ classifyImageProvenance: classify.mutationOptions }}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(
      screen.getByRole("button", { name: "Continue" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(calls).toHaveLength(4));

    expect(calls.map(({ dryRun, afterId }) => ({ dryRun, afterId }))).toEqual([
      { dryRun: true, afterId: undefined },
      { dryRun: true, afterId: cursorOne },
      { dryRun: false, afterId: undefined },
      { dryRun: false, afterId: cursorTwo },
    ]);
  });

  it("shows raw classification errors in an alert", async () => {
    const classify = maintenance.classifyImageProvenance.withTransport(
      async () => {
        throw new Error(
          "Decision gateway returned HTTP 503: upstream unavailable",
        );
      },
    );

    render(
      <ImageProvenanceAction
        operations={{ classifyImageProvenance: classify.mutationOptions }}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Decision gateway returned HTTP 503: upstream unavailable",
    );
  });
});

describe("RecomputeAction", () => {
  beforeEach(() => {
    harness = createBrowserTestHarness();
  });

  afterEach(() => {
    harness.dispose();
  });

  it("pages dryRunRecomputeTotals across cursors and totals the full scan", async () => {
    const calls: Array<{ cursor?: string; pageSize?: number }> = [];
    const dryRun = recipe.dryRunRecomputeTotals.withTransport(
      async ({ input }) => {
        calls.push(input);
        if (!input.cursor) {
          return {
            wouldChange: 2,
            scanned: 50,
            total: 75,
            pageSize: 50,
            nextCursor: "rcp_dry_run_page2",
            changedRecipeIds: [
              testShortcode("recipe", "dry-run-1"),
              testShortcode("recipe", "dry-run-2"),
            ],
          };
        }
        return {
          wouldChange: 1,
          scanned: 25,
          total: 75,
          pageSize: 50,
          nextCursor: null,
          changedRecipeIds: [testShortcode("recipe", "dry-run-3")],
        };
      },
    );

    render(
      <RecomputeAction
        operations={{ dryRunRecomputeTotals: dryRun.queryOptions }}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(await screen.findByText("3 of 75 would change")).toBeInTheDocument();
    expect(calls).toEqual([
      { cursor: undefined, pageSize: 50 },
      { cursor: "rcp_dry_run_page2", pageSize: 50 },
    ]);
  });
});
