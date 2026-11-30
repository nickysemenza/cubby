import type { EntityTimelineOut } from "@cubby/schemas/entity-timeline";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { entityTimeline } from "~/integrations/tanstack-query/generated/domains/entityTimeline.gen";
import { resolveDateRange } from "~/lib/date-range-presets";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { EntityTimeline } from "./entity-timeline";

const events: EntityTimelineOut = {
  groups: [
    {
      key: "purchase:PUR-2222",
      date: "2026-01-10",
      label: "Toolco · Order 42",
      link: { entity: "purchase", id: "PUR-2222" },
      events: [
        {
          id: "expense:EXP-2222",
          kind: "acquired",
          label: "Bench vise",
          amount: 120,
          link: { entity: "expense", id: "EXP-2222" },
          detail: "Acquired · 1 unit",
        },
        {
          id: "expense:EXP-3333",
          kind: "exited",
          label: "Sold the vise",
          amount: -80,
          link: { entity: "expense", id: "EXP-3333" },
        },
      ],
    },
  ],
  stats: [{ key: "movements", label: "Movements", value: "2" }],
  notes: ["1 planned movement is omitted."],
  extent: { from: "2026-01-10", to: "2026-03-01" },
  meta: { totalCount: 1, pageIndex: 0, pageSize: 200 },
};

const withRows: EntityTimelineOut = {
  ...events,
  rows: [
    {
      id: "PRD-2222",
      name: "Bench vise",
      link: { entity: "product", id: "PRD-2222" },
      intervals: [
        { start: "2026-01-10", end: "2026-02-01", confident: true },
        { start: "2026-02-01", end: null, confident: false },
      ],
      markers: [
        {
          date: "2026-01-10",
          kind: "acquired",
          link: { entity: "expense", id: "EXP-2222" },
        },
      ],
    },
    {
      // A guide row's identity is synthetic, so its separate explicit link is
      // the only valid navigation source.
      id: "guide-transplant:PLT-2222",
      name: "Recommended transplant · Tomato",
      link: { entity: "planting", id: "PLT-2222" },
      intervals: [{ start: "2026-02-01", end: "2026-02-28", confident: false }],
      markers: [],
    },
    {
      id: "guide-sow:PLT-2222",
      name: "Unlinked recommendation",
      intervals: [{ start: "2026-02-01", end: "2026-02-28", confident: false }],
      markers: [],
    },
  ],
};

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

const operationsFor = (out: EntityTimelineOut) => ({
  timeline: entityTimeline.timeline.withTransport(async () => out),
});

/**
 * The renderer's branches are data-driven: the mode switch exists only when
 * the capability supplies rows, amounts keep the ledger sign, and an
 * unconfident interval is drawn differently from a proven one.
 */
describe("EntityTimeline", () => {
  it("keeps committed audit details literal and fully wrapped", async () => {
    const detail = "Added sample catalog_number PRD-2345\nMade CODE-29 primary";
    const out: EntityTimelineOut = {
      ...events,
      groups: [
        {
          key: "audit",
          date: "2026-01-10",
          events: [
            {
              id: "audit:update",
              kind: "audit:update",
              label: "Identifiers changed",
              detail,
            },
          ],
        },
      ],
    };
    render(
      <EntityTimeline entity="product" operations={operationsFor(out)} />,
      { wrapper: harness.wrapper },
    );
    const text = await screen.findByText(/Added sample catalog_number/);
    expect(text).toHaveTextContent("Made CODE-29 primary");
    expect(text).toHaveClass("whitespace-pre-wrap", "break-words");
    expect(
      screen.queryByRole("link", { name: "PRD-2345" }),
    ).not.toBeInTheDocument();
    expect(text.parentElement).not.toHaveClass("@min-[32rem]/ledger:truncate");
  });

  it("keeps unknown-date events after dated history in both views", async () => {
    const out: EntityTimelineOut = {
      ...withRows,
      groups: [
        ...withRows.groups,
        {
          key: "undated:EXP-4444",
          date: null,
          events: [
            { id: "EXP-4444", kind: "exited", label: "Discarded free tool" },
          ],
        },
      ],
    };
    render(
      <EntityTimeline
        entity="product"
        ids={["PRD-2222"]}
        operations={operationsFor(out)}
      />,
      { wrapper: harness.wrapper },
    );
    const unknown = await screen.findByRole("region", { name: "Date unknown" });
    expect(within(unknown).getByText("Discarded free tool")).toBeVisible();
    expect(
      screen.getByText("Toolco · Order 42").compareDocumentPosition(unknown) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Lifecycles" }));
    expect(
      within(screen.getByRole("region", { name: "Date unknown" })).getByText(
        "Discarded free tool",
      ),
    ).toBeVisible();
  });

  it("renders date groups with signed amounts and hides the mode switch without rows", async () => {
    render(
      <EntityTimeline
        entity="product"
        ids={["PRD-2222"]}
        operations={operationsFor(events)}
      />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("Toolco · Order 42")).toBeInTheDocument();
    expect(screen.getByText("$120.00")).toBeInTheDocument();
    expect(screen.getByText("$80.00 recovered")).toBeInTheDocument();
    expect(screen.getByText("1 planned movement is omitted.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Bench vise" })).toHaveAttribute(
      "href",
      "/finance/expenses/EXP-2222",
    );
    expect(screen.queryByRole("button", { name: "Lifecycles" })).toBeNull();
  });

  it("switches to lifecycle rows and marks an unconfident span as inferred", async () => {
    render(
      <EntityTimeline
        entity="product"
        ids={["PRD-2222"]}
        operations={operationsFor(withRows)}
      />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("Toolco · Order 42")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Lifecycles" }));
    expect(await screen.findByText("Record")).toBeInTheDocument();
    expect(
      screen.getAllByTitle("Uncertain after Feb 1, 2026").length,
    ).toBeGreaterThan(0);
    expect(screen.getByTitle(/^Jan 10 – Feb 1, 2026 · /)).toBeInTheDocument();
    expect(screen.getByText("Inferred")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Recommended transplant · Tomato" }),
    ).toHaveAttribute("href", "/garden/plantings/PLT-2222");
    expect(screen.getByText("Unlinked recommendation").closest("a")).toBeNull();
  });

  it("pages from the result's meta and asks the server for the chosen page", async () => {
    const pages: unknown[] = [];
    const operations = {
      timeline: entityTimeline.timeline.withTransport(async ({ input }) => {
        pages.push(input.pagination);
        return {
          ...events,
          meta: {
            pageIndex: input.pagination?.pageIndex ?? -1,
            pageSize: input.pagination?.pageSize ?? -1,
            totalCount: 450,
          },
        };
      }),
    };
    render(<EntityTimeline entity="product" operations={operations} />, {
      wrapper: harness.wrapper,
    });
    expect(
      await screen.findByText("Page 1 of 3 (450 records)"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Go to previous page" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(
      await screen.findByText("Page 2 of 3 (450 records)"),
    ).toBeInTheDocument();
    expect(pages).toEqual([
      { pageIndex: 0, pageSize: 200 },
      { pageIndex: 1, pageSize: 200 },
    ]);
  });

  it("shows no pager when one page holds the whole scope", async () => {
    render(
      <EntityTimeline
        entity="product"
        ids={["PRD-2222"]}
        operations={operationsFor(events)}
      />,
      { wrapper: harness.wrapper },
    );
    expect(await screen.findByText("Toolco · Order 42")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Go to next page" }),
    ).toBeNull();
  });

  // A list page lifts the controls into a second band under the workbench
  // band; a detail page keeps them in the body.
  describe("controls placement", () => {
    it("draws the list controls as one toolbar band with the cohort line, not in the body", async () => {
      const onControlsChange = vi.fn();
      render(
        <EntityTimeline
          entity="product"
          operations={operationsFor(withRows)}
          controlsPlacement="band"
          onControlsChange={onControlsChange}
          order="desc"
          mode="events"
        />,
        { wrapper: harness.wrapper },
      );
      const band = await screen.findByRole("toolbar", {
        name: "Timeline controls",
      });
      expect(within(band).getByLabelText("From")).toBeVisible();
      expect(within(band).getByLabelText("To")).toBeVisible();
      expect(await within(band).findByLabelText("Timeline mode")).toBeVisible();
      expect(await within(band).findByText("1 record")).toBeVisible();
      // The body's own order button is gone; the band carries the order seg.
      expect(screen.queryByRole("button", { name: "Newest first" })).toBeNull();
      fireEvent.click(within(band).getByRole("button", { name: "Oldest" }));
      expect(onControlsChange).toHaveBeenCalledWith({ order: "asc" });
      fireEvent.click(
        within(band).getByRole("button", { name: "Range shortcuts" }),
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Past month" }),
      );
      const bounds = resolveDateRange("1m");
      expect(onControlsChange).toHaveBeenCalledWith({
        from: bounds.dateFrom,
        to: bounds.dateTo,
      });
      fireEvent.click(
        within(band).getByRole("button", { name: "Range shortcuts" }),
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "All time" }),
      );
      expect(onControlsChange).toHaveBeenCalledWith({
        from: undefined,
        to: undefined,
      });
    });

    it("keeps the band on screen while the first read loads", () => {
      render(
        <EntityTimeline
          entity="product"
          operations={{
            timeline: entityTimeline.timeline.withTransport(
              () => new Promise(() => {}),
            ),
          }}
          controlsPlacement="band"
          onControlsChange={vi.fn()}
        />,
        { wrapper: harness.wrapper },
      );
      expect(
        screen.getByRole("toolbar", { name: "Timeline controls" }),
      ).toBeVisible();
    });

    it("keeps the controls in the body by default, as a detail page renders them", async () => {
      render(
        <EntityTimeline
          entity="product"
          ids={["PRD-2222"]}
          operations={operationsFor(events)}
        />,
        { wrapper: harness.wrapper },
      );
      expect(
        await screen.findByRole("button", { name: "Newest first" }),
      ).toBeVisible();
      expect(
        screen.queryByRole("toolbar", { name: "Timeline controls" }),
      ).toBeNull();
    });
  });
});

describe("timeline query lifecycle", () => {
  it("retains loaded history through refresh failure and retry", async () => {
    let fail = false;
    const operations = {
      timeline: entityTimeline.timeline.withTransport(async () => {
        if (fail) throw new Error("SQLSTATE 08006 synthetic timeline refresh");
        return events;
      }),
    };
    render(<EntityTimeline entity="product" operations={operations} />, {
      wrapper: harness.wrapper,
    });
    const content = await screen.findByText("Bench vise");
    fail = true;
    await act(async () => {
      await harness.queryClient.refetchQueries();
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "SQLSTATE 08006 synthetic timeline refresh",
    );
    expect(screen.getByText("Bench vise")).toBe(content);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText(/SQLSTATE 08006/)).toBeNull(),
    );
    expect(screen.getByText("Bench vise")).toBe(content);
  });
  it("removes loaded history immediately when the date scope changes", async () => {
    const operations = {
      timeline: entityTimeline.timeline.withTransport(async ({ input }) => {
        if (input.window?.from) return new Promise<EntityTimelineOut>(() => {});
        return events;
      }),
    };
    const { rerender } = render(
      <EntityTimeline entity="product" operations={operations} />,
      { wrapper: harness.wrapper },
    );
    await screen.findByText("Bench vise");
    rerender(
      <EntityTimeline
        entity="product"
        from="2026-02-01"
        operations={operations}
      />,
    );
    expect(screen.queryByText("Bench vise")).toBeNull();
  });
});
