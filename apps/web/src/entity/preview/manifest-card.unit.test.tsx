import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render as testingRender,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { installFeatures } from "~/domains/registry";
import { EntityPill } from "~/entity/components/entity-pill";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { entityPreviewFacts } from "~/entity/display/entity-display";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityListFor } from "~/entity/entity-list";
import { ensureAllEntityWebPlugins } from "~/entity/plugin-registry";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { defaultPagination } from "~/ui/data-ink/table/table-utils";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { HoverCard, HoverCardContent } from "~/ui/primitives/popover";

import { ManifestCard, PreviewIdentityHeader } from "./manifest-card";
import { PreviewQuery } from "./preview-query";

installFeatures();
await ensureAllEntityWebPlugins();

let queryClient: Awaited<ReturnType<typeof metadataQueryClient>>;
let harness: ReturnType<typeof createBrowserTestHarness>;

const spendingCategoryTreeInput = {
  filters: {},
  pagination: defaultPagination,
  includeCount: false,
  sort: [{ orderBy: "name" as const, direction: "asc" as const }],
};

function seedSpendingCategoryTree() {
  const scopeKey = entityListFor("spendingCategory").queryKey(
    spendingCategoryTreeInput,
  );
  const seedScope = (parentId: string | null, rows: unknown[]) => {
    const queryKey = [...scopeKey, "__server_tree__", parentId] as const;
    queryClient.setQueryDefaults(queryKey, { staleTime: Infinity });
    queryClient.setQueryData(queryKey, rows);
  };
  seedScope(null, [
    { id: "SPC-1R0T", name: "Mobility", emoji: "🚗", childCount: 1 },
    { id: "SPC-2R0T", name: "Kitchen", emoji: "🍽", childCount: 1 },
  ]);
  seedScope("SPC-1R0T", [
    { id: "SPC-1M1D", name: "Vehicle", emoji: null, childCount: 1 },
  ]);
  seedScope("SPC-1M1D", [
    { id: "SPC-3K9P", name: "Tune-up", emoji: "🔧", childCount: 0 },
  ]);
  seedScope("SPC-2R0T", [
    { id: "SPC-8M2N", name: "Pantry", emoji: "🛒", childCount: 0 },
  ]);
}

function buildSyntheticExpense() {
  const mixedAllocatedField = () => ({
    current: {
      assignment: { kind: "inherit" as const },
      controls: { kind: "readonly" as const, reason: "allocated" as const },
    },
    result: {
      kind: "live" as const,
      decision: {
        outcome: { kind: "empty" as const, reason: "mixed" as const },
        provenance: { kind: "allocated" as const },
      },
    },
  });
  return {
    id: "EXP-2K4M",
    name: "Synthetic supply split",
    cost: 18.42,
    date: "2026-12-16",
    economicRole: "purchase",
    lineKind: "shipping",
    spendingCategoryId: null,
    spendingCategoryName: null,
    projectId: null,
    projectName: null,
    fields: {
      spendingCategoryId: mixedAllocatedField(),
      projectId: mixedAllocatedField(),
    },
    spendingCategoryAllocations: [
      {
        spendingCategoryId: "SPC-3K9P",
        spendingCategoryName: "Tune-up",
        amount: 10.42,
        incomplete: false,
      },
      {
        spendingCategoryId: "SPC-8M2N",
        spendingCategoryName: "Pantry",
        amount: 8.0,
        incomplete: false,
      },
    ],
    projectAllocations: [
      {
        projectId: "PRJ-5N2K",
        projectName: "Home upkeep",
        amount: 10.42,
        incomplete: true,
      },
    ],
  };
}

function render(ui: ReactNode) {
  const BrowserWrapper = harness.wrapper;
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <BrowserWrapper>
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      </BrowserWrapper>
    ),
  });
}

beforeEach(async () => {
  queryClient = await metadataQueryClient();
  harness = createBrowserTestHarness();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  harness.dispose();
});

describe("Tight Ledger hover preview", () => {
  it("packs paired scalars beside full-width multi-value facts, renders 1-line leaf pills with full path on aria-label/title, and keeps Partly unclassified inline", () => {
    seedSpendingCategoryTree();
    const expense = buildSyntheticExpense();
    const stats = entityPreviewFacts(queryClient, "expense", expense, 6);

    const { container } = render(
      <ManifestCard
        entity="expense"
        routeParam={expense.id}
        icon={<span aria-hidden="true">•</span>}
        name={expense.name}
        tag="Expense"
        body={[{ kind: "stats", stats, layout: "grid" }]}
      />,
    );

    const grid = container.querySelector(".grid.grid-cols-2");
    expect(grid).not.toBeNull();
    const cells = Array.from(grid!.children) as HTMLElement[];

    // Multi-value spending categories and incomplete project span full width;
    // paired scalars (Cost+Date, Line kind+Economic role) pack without voids.
    const labels = cells.map(
      (cell) => cell.querySelector(".eyebrow")?.textContent?.trim() ?? "",
    );
    expect(labels).toEqual([
      "Cost",
      "Date",
      "Spending category",
      "Project",
      "Line kind",
      "Economic role",
    ]);

    const categoryCell = cells[2]!;
    const projectCell = cells[3]!;
    expect(categoryCell).toHaveAttribute("data-full-width", "true");
    expect(categoryCell.className).toContain("col-span-2");
    expect(projectCell).toHaveAttribute("data-full-width", "true");
    expect(projectCell.className).toContain("col-span-2");
    expect(cells[0]).not.toHaveAttribute("data-full-width");
    expect(cells[1]).not.toHaveAttribute("data-full-width");
    expect(cells[5]).not.toHaveAttribute("data-full-width");
    expect(cells[4]).not.toHaveAttribute("data-full-width");

    // Spending category pills render as 1-line leaf pills (no visible ancestors),
    // while preserving full hierarchy paths on link aria-label and pill title.
    const tuneUpLink = within(categoryCell).getByRole("link", {
      name: "Mobility / Vehicle / Tune-up",
    });
    expect(tuneUpLink.textContent).toContain("Tune-up");
    expect(tuneUpLink.textContent).not.toContain("Mobility / Vehicle");
    expect(tuneUpLink.querySelector("[data-entity-pill]")).toHaveAttribute(
      "title",
      "Mobility / Vehicle / Tune-up",
    );
    expect(
      tuneUpLink.querySelector("[data-record-pill-name]")?.className,
    ).toContain("truncate");

    const pantryLink = within(categoryCell).getByRole("link", {
      name: "Kitchen / Pantry",
    });
    expect(pantryLink.textContent).toContain("Pantry");
    expect(pantryLink.textContent).not.toContain("Kitchen");
    expect(pantryLink.querySelector("[data-entity-pill]")).toHaveAttribute(
      "title",
      "Kitchen / Pantry",
    );

    // Date renders compactly without inline relative distance suffix.
    const dateCell = cells[1]!;
    expect(dateCell.textContent).toContain("Dec 16, 2026");
    expect(dateCell.textContent).not.toContain("ago");
    expect(dateCell.querySelector("[title*='Dec 16, 2026']")).not.toBeNull();

    // Partly unclassified renders as a quiet inline badge inside the same
    // flex-wrap row as the project pill (not as a detached orphan sibling).
    const projectLink = within(projectCell).getByRole("link", {
      name: "Home upkeep",
    });
    const partialBadge = within(projectCell).getByText("Partly unclassified");
    expect(partialBadge).toHaveAttribute("data-slot", "badge");
    expect(partialBadge.className).toContain("border-border");
    expect(partialBadge.className).toContain("h-4");
    const flexRow = partialBadge.parentElement;
    expect(flexRow?.className).toContain("flex-wrap");
    expect(flexRow?.contains(projectLink)).toBe(true);
  });

  it("keeps hierarchy parent text visible in default and mixed EntityPill hosts while eliding it in strip host", () => {
    const pill = (
      <EntityPill
        entity="spendingCategory"
        id="SPC-3K9P"
        name="Tune-up"
        parent="Mobility / Vehicle"
        displayImage={null}
      />
    );
    const { rerender } = render(
      <RecordPillHost host="default">{pill}</RecordPillHost>,
    );

    expect(screen.getByText("Tune-up")).toBeVisible();
    expect(screen.getByText("Mobility / Vehicle")).toBeVisible();
    expect(
      screen.getByText("Tune-up").closest("[data-entity-pill]"),
    ).toHaveAttribute("title", "Mobility / Vehicle / Tune-up");

    rerender(<RecordPillHost host="mixed">{pill}</RecordPillHost>);

    expect(screen.getByText("Mobility / Vehicle")).toBeVisible();

    rerender(<RecordPillHost host="strip">{pill}</RecordPillHost>);

    expect(screen.getByText("Tune-up")).toBeVisible();
    expect(screen.queryByText("Mobility / Vehicle")).toBeNull();
    expect(
      screen.getByText("Tune-up").closest("[data-entity-pill]"),
    ).toHaveAttribute("title", "Mobility / Vehicle / Tune-up");
  });

  it("renders a single-item related record as one compact hairline-topped row in compact hover previews", async () => {
    const expense = buildSyntheticExpense();
    const detailOptions = entityDetailFor("expense").queryOptions(expense.id);
    const detailKey: readonly unknown[] = [...detailOptions.queryKey];
    queryClient.setQueryDefaults(detailKey, {
      staleTime: Infinity,
    });
    queryClient.setQueryData(detailKey, expense);

    const graphOptions = entityGraph.graph.queryOptions({
      roots: [{ entityKind: "expense", entityId: expense.id }],
      limit: 3,
    });
    queryClient.setQueryDefaults(graphOptions.queryKey, {
      staleTime: Infinity,
    });
    queryClient.setQueryData(graphOptions.queryKey, {
      nodes: [
        {
          entityKind: "purchase",
          entityId: "PUR-7M2K",
          label: "Sample Outfitter",
          image: null,
          metadata: { date: "2026-12-16" },
        },
      ],
      branches: [
        {
          relationshipKey: "purchase",
          label: "Purchase",
          target: "purchase",
          totalCount: 1,
          items: [{ entityKind: "purchase", entityId: "PUR-7M2K" }],
        },
      ],
      edges: [],
    });

    const { container } = render(
      <EntityPreviewContent
        entity="expense"
        id={expense.id}
        density="compact"
      />,
    );

    const singleRow = container.querySelector(
      "[data-slot='preview-related-single']",
    );
    expect(singleRow).not.toBeNull();
    expect(singleRow?.className).toContain("border-t");
    expect(singleRow?.className).not.toContain("border-y");
    expect(
      within(singleRow as HTMLElement).getByText("Purchase"),
    ).toBeVisible();
    expect(
      within(singleRow as HTMLElement).getByRole("link", {
        name: "Sample Outfitter",
      }),
    ).toHaveAttribute("href", "/purchases/PUR-7M2K");
    expect(
      within(singleRow as HTMLElement).getByText("2026-12-16"),
    ).toBeVisible();
  });

  it("resets identity table-cell context inside HoverCardContent so hover previews keep pills and marks", () => {
    const expense = buildSyntheticExpense();
    const facts = entityPreviewFacts(queryClient, "expense", expense, 6);

    render(
      <DenseCellContext value={{ linksTo: "expense", identity: true }}>
        <HoverCard open>
          <HoverCardContent>
            <ManifestCard
              entity="expense"
              routeParam={expense.id}
              icon={<span aria-hidden>I</span>}
              name={expense.name}
              tag="Expense"
              body={[{ kind: "stats", stats: facts, layout: "grid" }]}
            />
          </HoverCardContent>
        </HoverCard>
      </DenseCellContext>,
    );

    const card = document.querySelector("[data-slot='hover-card-content']");
    expect(card).not.toBeNull();
    const pills = card!.querySelectorAll("[data-entity-pill]");
    expect(pills.length).toBeGreaterThanOrEqual(3);
    expect(
      within(card as HTMLElement)
        .getByText("Tune-up")
        .closest("[data-entity-pill]"),
    ).not.toBeNull();
    expect(
      within(card as HTMLElement)
        .getByText("Pantry")
        .closest("[data-entity-pill]"),
    ).not.toBeNull();
  });

  it("preserves known identity across PreviewQuery loading, deleted, and failed states with Retry", () => {
    const refetch = vi.fn(async () => ({}));
    const identity = (
      <PreviewIdentityHeader
        icon={<span aria-hidden>P</span>}
        title="Olive oil"
        tag="Product"
      />
    );

    const { rerender } = render(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: true,
          isError: false,
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Loading record…")).toBeVisible();

    rerender(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: false,
          isError: false,
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Product (deleted)")).toBeVisible();

    rerender(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: false,
          isError: true,
          error: new Error("Preview timed out"),
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Couldn't load Product.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledOnce();
  });
});
