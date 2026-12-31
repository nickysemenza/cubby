import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { preloadEntityActions } from "~/entity/actions/entity-actions";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { listOverrides } from "~/entity/list-columns/list-overrides.fixtures";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { listPage } from "~/entity/routing/list-page";
import type { ListQueryOptionsFn } from "~/entity/table/use-paginated-table-core";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

installFeatures();
await preloadEntityActions("product");

const productListItem = getEntityListItemSchema("product");
const fields = entityFieldEnvelopeSchemas.product.list.shape.fields.shape;
const rows = ["4K7M", "8P2N", "9R3T"].map((code, index) =>
  mock(productListItem, {
    seed: index,
    overrides: {
      id: testShortcode("product", `PRD-${code}`),
      name: `Example precision workshop tool ${index + 1}`,
      externalIds: [],
      fields: {
        displayImages: fieldValueFixture(fields.displayImages, []),
        purchaseDate: fieldValueFixture(fields.purchaseDate, "2020-09-03"),
        expenseTotal: fieldValueFixture(fields.expenseTotal, 10),
        tags: fieldValueFixture(fields.tags, []),
      },
    },
  }),
);

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  harness?.dispose();
  restore = harness = undefined;
});

async function mountProducts(width: number) {
  await page.viewport(width, 800);
  await document.fonts.ready;
  const list: ListQueryOptionsFn<object, (typeof rows)[number]> = (params) => ({
    queryKey: ["table-cell-fit", params],
    execute: async () => ({
      items: rows,
      meta: {
        hasNextPage: false,
        pageIndex: 0,
        pageSize: 100,
        totalCount: rows.length,
      },
    }),
  });
  harness = createEditorBrowserTestHarness({
    initialPath: "/products",
    route: {
      path: "/products",
      component: listPage({
        entity: "product",
        override: listOverrides.product,
        operations: { list },
      }),
    },
  });
  // Titles and prices stay pending; no width here depends on them.
  restore = overrideOperationDispatch(() => new Promise(() => {}));
  await harness.loadRouter();
  render(<div />, { wrapper: harness.wrapper });
  await screen.findByRole("link", { name: rows[0]!.name });
  const table = screen.getByRole("table");
  const pane = table.closest("section");
  if (!pane) throw new Error("Missing table scroller");
  return { table, pane };
}

const frames = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
const columnIds = (table: HTMLElement) =>
  [...table.querySelectorAll<HTMLElement>("thead th[data-column-id]")].map(
    (header) => header.dataset.columnId,
  );

it("keeps every column while cells go from full to tight and then scroll", async () => {
  const { table, pane } = await mountProducts(2400);
  await waitFor(() => expect(table).toHaveAttribute("data-cell-fit", "full"));
  const all = columnIds(table);
  expect(all).toEqual(expect.arrayContaining(["cost", "purchaseDate"]));

  const fits: string[] = [];
  const widths = [2400, 2000, 1728, 1500, 1316, 1100, 940, 700, 375];
  for (const width of [...widths, ...widths.toReversed()]) {
    await page.viewport(width, 800);
    await frames();
    // Two-line rows, the phone default, draw the category under the name.
    expect(columnIds(table)).toEqual(
      width < 768 ? all.filter((id) => id !== "categoryId") : all,
    );
    fits.push(table.dataset.cellFit!);
    // Full cells never need the pane to scroll.
    expect(
      table.dataset.cellFit === "tight" || pane.scrollWidth <= pane.clientWidth,
    ).toBe(true);
  }
  expect(fits.at(0)).toBe("full");
  expect(fits.at(-1)).toBe("full");
  expect(
    fits.filter((fit, index) => index > 0 && fit !== fits[index - 1]),
  ).toEqual(["tight", "full"]);

  await page.viewport(375, 800);
  await frames();
  expect(pane.scrollWidth).toBeGreaterThan(pane.clientWidth);
  // Cells past the pane mount once it scrolls to them.
  table
    .querySelector('th[data-column-id="purchaseDate"]')
    ?.scrollIntoView({ inline: "end", block: "nearest" });
  await waitFor(() =>
    expect(
      table.querySelector('td[data-column-id="purchaseDate"]'),
    ).not.toBeNull(),
  );
  const date = table.querySelector('td[data-column-id="purchaseDate"]');
  expect(date).toHaveTextContent("Sep ’20");
  expect(
    date?.querySelector("[data-tight-form]")?.getAttribute("aria-label"),
  ).toContain("Sep 3, 2020");
});

it("holds one fit while the pane jitters around the edge", async () => {
  const { table } = await mountProducts(2400);
  await waitFor(() => expect(table).toHaveAttribute("data-cell-fit", "full"));
  const fitAt = async (width: number) => {
    await page.viewport(width, 800);
    await frames();
    return table.dataset.cellFit;
  };
  let full = 2400;
  let tight = 700;
  while (full - tight > 1) {
    const middle = Math.floor((full + tight) / 2);
    // Start each probe from full cells, so it reads one threshold.
    await fitAt(2400);
    if ((await fitAt(middle)) === "full") full = middle;
    else tight = middle;
  }
  let changes = 0;
  const observer = new MutationObserver((records) => {
    changes += records.length;
  });
  await fitAt(tight);
  observer.observe(table, { attributeFilter: ["data-cell-fit"] });
  for (let step = 0; step < 6; step += 1) {
    await fitAt(full + 4);
    expect(await fitAt(tight - 4)).toBe("tight");
  }
  observer.disconnect();
  expect(changes).toBe(0);
});

it("covers scrolled cells with the pinned name and keeps focused cells clear of it", async () => {
  const { table, pane } = await mountProducts(700);
  const row = table.querySelector<HTMLElement>("tbody tr[data-row-id]")!;
  const name = row.querySelector<HTMLElement>(
    '[data-entity-column-role="identity"]',
  )!;
  const left = name.getBoundingClientRect().left;
  pane.scrollLeft = 200;
  await frames();
  const box = name.getBoundingClientRect();
  expect(box.left).toBeCloseTo(left, 0);
  const middle = box.top + box.height / 2;
  for (let x = box.left + 2; x < box.right - 2; x += 8)
    expect(name.contains(document.elementFromPoint(x, middle))).toBe(true);
  expect(getComputedStyle(name).backgroundColor).not.toMatch(/, 0\)|\/ 0\)/);

  pane.scrollLeft = 0;
  name.querySelector<HTMLElement>("a")!.focus();
  const reached = new Set<string>();
  // Tab to the end of the row, then back: focus must scroll clear both ways.
  for (const key of ["{Tab}", "{Shift>}{Tab}{/Shift}"]) {
    for (let step = 0; step < 40; step += 1) {
      await userEvent.keyboard(key);
      await frames();
      const cell = document.activeElement?.closest<HTMLElement>("td");
      if (!cell || cell.parentElement !== row) break;
      if (cell === name || cell.dataset.columnId === undefined) continue;
      if (cell.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING)
        break;
      reached.add(`${key} ${cell.dataset.columnId}`);
      expect(
        document.activeElement!.getBoundingClientRect().left,
        `${key} ${cell.dataset.columnId} is under the name`,
      ).toBeGreaterThanOrEqual(name.getBoundingClientRect().right - 1);
    }
  }
  expect([...reached]).toEqual(
    expect.arrayContaining([
      "{Tab} purchaseDate",
      "{Shift>}{Tab}{/Shift} purchaseDate",
    ]),
  );
});
