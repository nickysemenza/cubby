import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { ReferencePreview } from "~/entity/components/reference-preview";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { Badge } from "~/ui/primitives/badge";

import { ManifestCard, type ManifestStat } from "./manifest-card";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
  document.documentElement.removeAttribute("data-theme");
});

function buildStats(): ManifestStat[] {
  return [
    {
      label: "Cost",
      value: <CurrencyValue value={18.42} interactive={false} />,
    },
    {
      label: "Date",
      value: <DateDisplay start="2026-12-16" />,
    },
    {
      label: "Spending category",
      fullWidth: true,
      value: (
        <ReferencePreview
          items={[
            { id: "SPC-3K9P", name: "Tune-up", emoji: "🔧" },
            { id: "SPC-8M2N", name: "Pantry", emoji: "🛒" },
          ]}
          limit={null}
          renderItem={(item) => (
            <EntityRefLink
              entity="spendingCategory"
              id={item.id}
              name={item.name}
              parent={item.id === "SPC-3K9P" ? "Mobility / Vehicle" : "Kitchen"}
              emoji={item.emoji}
              displayImage={null}
            />
          )}
        />
      ),
    },
    {
      label: "Economic role",
      value: "Purchase",
    },
    {
      label: "Project",
      fullWidth: true,
      value: (
        <ReferencePreview
          items={[{ id: "PRJ-5N2K", name: "Home upkeep" }]}
          limit={null}
          trailing={
            <Badge
              variant="outline"
              size="xs"
              className="font-normal text-muted-foreground"
            >
              Partly unclassified
            </Badge>
          }
          renderItem={(item) => (
            <EntityRefLink
              entity="project"
              id={item.id}
              name={item.name}
              displayImage={null}
            />
          )}
        />
      ),
    },
    {
      label: "Line kind",
      value: "Shipping",
    },
  ];
}

for (const theme of ["light", "dark"] as const) {
  it(`renders Tight Ledger ManifestCard geometry cleanly in ${theme} theme`, async () => {
    await page.viewport(800, 600);
    document.documentElement.setAttribute("data-theme", theme);

    const { container } = render(
      <div
        data-theme={theme}
        className="w-80 rounded-sheet border border-border bg-sheet p-3 text-xs text-foreground"
      >
        <ManifestCard
          entity="expense"
          routeParam="EXP-2K4M"
          icon={<span aria-hidden="true">•</span>}
          name="Synthetic supply split"
          tag="Expense"
          body={[{ kind: "stats", stats: buildStats(), layout: "grid" }]}
        />
      </div>,
      { wrapper: harness.wrapper },
    );

    const card = container.firstElementChild as HTMLElement;
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth + 1);

    const grid = container.querySelector(".grid.grid-cols-2") as HTMLElement;
    const cells = Array.from(grid.children) as HTMLElement[];
    const [
      costCell,
      dateCell,
      categoryCell,
      roleCell,
      lineKindCell,
      projectCell,
    ] = cells as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];

    // Paired scalar cells align horizontally on the same row.
    const costRect = costCell.getBoundingClientRect();
    const dateRect = dateCell.getBoundingClientRect();
    expect(Math.abs(costRect.top - dateRect.top)).toBeLessThan(2);

    const roleRect = roleCell.getBoundingClientRect();
    const lineKindRect = lineKindCell.getBoundingClientRect();
    expect(Math.abs(roleRect.top - lineKindRect.top)).toBeLessThan(2);

    // Multi-value category and partial project span full width (~2x a half cell).
    const categoryRect = categoryCell.getBoundingClientRect();
    const projectRect = projectCell.getBoundingClientRect();
    expect(categoryRect.width).toBeGreaterThan(costRect.width * 1.8);
    expect(projectRect.width).toBeGreaterThan(costRect.width * 1.8);

    // Leaf pills in strip mode stay single-line (<= 26px tall) and preserve full path.
    const tuneUpLink = within(categoryCell).getByRole("link", {
      name: "Mobility / Vehicle / Tune-up",
    });
    const pantryLink = within(categoryCell).getByRole("link", {
      name: "Kitchen / Pantry",
    });
    const tuneUpPill = tuneUpLink.querySelector(
      "[data-entity-pill]",
    ) as HTMLElement;
    const pantryPill = pantryLink.querySelector(
      "[data-entity-pill]",
    ) as HTMLElement;
    expect(tuneUpPill.getBoundingClientRect().height).toBeLessThanOrEqual(26);
    expect(pantryPill.getBoundingClientRect().height).toBeLessThanOrEqual(26);
    expect(tuneUpPill).toHaveAttribute("title", "Mobility / Vehicle / Tune-up");
    expect(pantryPill).toHaveAttribute("title", "Kitchen / Pantry");

    // Both short leaf category pills fit side-by-side on one row.
    expect(
      Math.abs(
        tuneUpPill.getBoundingClientRect().top -
          pantryPill.getBoundingClientRect().top,
      ),
    ).toBeLessThan(4);

    // Date value fits in its half-column without truncation or clipping.
    const dateValue = dateCell.children[1] as HTMLElement;
    expect(dateValue.textContent?.trim()).toBe("Dec 16, 2026");
    expect(dateValue.scrollWidth).toBeLessThanOrEqual(
      dateValue.clientWidth + 1,
    );

    // Partly unclassified badge renders inline on the same row as the project pill.
    const projectPill = within(projectCell)
      .getByRole("link", { name: "Home upkeep" })
      .querySelector("[data-entity-pill]") as HTMLElement;
    const partialBadge = within(projectCell).getByText("Partly unclassified");
    expect(
      Math.abs(
        partialBadge.getBoundingClientRect().top -
          projectPill.getBoundingClientRect().top,
      ),
    ).toBeLessThanOrEqual(6);
  });
}

it("renders ManifestCard layout='list' cleanly inside a rich SidePanel width", async () => {
  await page.viewport(800, 600);
  const { container } = render(
    <div className="w-96 rounded-sheet border border-border bg-sheet p-3 text-xs text-foreground">
      <ManifestCard
        entity="expense"
        routeParam="EXP-2K4M"
        icon={<span aria-hidden="true">•</span>}
        name="Synthetic supply split"
        tag="Expense"
        showIdentityHeader={false}
        body={[{ kind: "stats", stats: buildStats(), layout: "list" }]}
      />
    </div>,
    { wrapper: harness.wrapper },
  );

  const panel = container.firstElementChild as HTMLElement;
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth + 1);
  expect(screen.getByText("Partly unclassified")).toBeVisible();
});
