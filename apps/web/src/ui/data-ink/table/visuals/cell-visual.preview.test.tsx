import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { testShortcode } from "@cubby/schemas/testing";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { QueueList } from "~/domains/activity/ui/needs-you-queue";
import { InventoryProductCell } from "~/domains/inventory/ui/list-columns";
import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import {
  DEFAULT_DENSE_CELL,
  DenseCellContext,
} from "~/ui/data-ink/stacked-value";
import { rowLineClasses } from "~/ui/data-ink/table/density";

import { CellMagnitudeBar } from "./cell-visual";

afterEach(cleanup);

it("keeps CellMagnitudeBar unclipped inside a 28px dense table cell and below the number", async () => {
  await page.viewport(1440, 900);
  const denseClasses = rowLineClasses("single");

  render(
    <div
      style={
        {
          "--table-row-height": "28px",
          "--table-cell-leading": "15px",
          width: "140px",
        } as React.CSSProperties
      }
    >
      <DenseCellContext.Provider value={DEFAULT_DENSE_CELL}>
        <div data-testid="dense-cell" className={denseClasses.cellContentClass}>
          <CellMagnitudeBar value={128.5} maximum={200}>
            <span data-testid="cell-number" className="block text-right">
              $128.50
            </span>
          </CellMagnitudeBar>
        </div>
      </DenseCellContext.Provider>
    </div>,
  );

  const cell = screen.getByTestId("dense-cell");
  const number = screen.getByTestId("cell-number");
  const bar = cell.querySelector<HTMLElement>("[data-cell-bar]");
  if (!bar) throw new Error("Missing CellBar indicator");

  const cellRect = cell.getBoundingClientRect();
  const numberRect = number.getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();

  expect(cell.scrollHeight).toBeLessThanOrEqual(cell.clientHeight);
  expect(barRect.height).toBeGreaterThanOrEqual(2.5);
  expect(barRect.top).toBeGreaterThanOrEqual(numberRect.bottom - 0.5);
  expect(barRect.bottom).toBeLessThanOrEqual(cellRect.bottom + 0.5);
});

it("keeps Work queue prompts separated from metadata rows without overlap", async () => {
  await page.viewport(1440, 900);
  const now = Date.parse("2026-10-15T12:00:00Z");
  const queue = [
    {
      id: "q-long-1",
      clusterKey: "cluster-long-1",
      clusterCount: 3,
      urgency: "alert",
      prompt:
        "Verify whether the replacement shipment with split boxes matches the original multi-item warehouse order total before booking.",
      createdAt: "2026-10-14T10:00:00Z",
      primaryRef: {
        entity: "purchase",
        id: testShortcode("purchase", "work-queue-overlap-1"),
        label: "Sample warehouse order",
      },
    },
    {
      id: "q-long-2",
      clusterKey: "cluster-long-2",
      clusterCount: 1,
      urgency: "optional",
      prompt:
        "Pick the shelf category for this synthetic stainless steel dry goods canister set with extra silicone lids.",
      createdAt: "2026-10-13T09:00:00Z",
      primaryRef: {
        entity: "product",
        id: testShortcode("product", "work-queue-overlap-2"),
        label: "Stainless canister set",
      },
    },
  ] as unknown as readonly NeedsYouQuestionWire[];

  render(
    <div style={{ width: 320 }}>
      <QueueList
        queue={queue}
        activeIndex={0}
        now={now}
        shipmentChecks={false}
        onPick={() => undefined}
      />
    </div>,
  );

  const buttons = screen.getAllByRole("button");
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    const promptEl = button.children[0] as HTMLElement | undefined;
    const metaEl = button.children[1] as HTMLElement | undefined;
    if (!promptEl || !metaEl) throw new Error("Missing QueueRow children");
    expect(promptEl.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      metaEl.getBoundingClientRect().top + 0.5,
    );
    expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth + 1);
  }
});

it("keeps Inventory product link, brand qualifier and GTIN unclipped on one dense 28px line", async () => {
  await page.viewport(1440, 900);
  const harness = createBrowserTestHarness();
  const queryOptions = entityMedia.displayImages.withTransport(
    async () => ({}),
  ).queryOptions;
  const denseClasses = rowLineClasses("single");

  try {
    render(
      <div
        style={
          {
            "--table-row-height": "28px",
            "--table-cell-leading": "15px",
            width: "256px",
          } as React.CSSProperties
        }
      >
        <EntityDisplayImagesProvider
          refs={[]}
          collectMountedRefs
          queryOptions={queryOptions}
        >
          <DenseCellContext.Provider value={DEFAULT_DENSE_CELL}>
            <div
              data-testid="inventory-product-cell"
              className={denseClasses.cellContentClass}
            >
              <InventoryProductCell
                product={
                  {
                    id: testShortcode("product", "inv-dense-overlap"),
                    name: "Northwind Extra Virgin Olive Oil Cold Pressed Reserve Bottle",
                    brandName: "Northwind Provisions",
                    fields: {
                      primaryGtin: {
                        result: {
                          kind: "present",
                          decision: {
                            outcome: { kind: "value", value: "0081234567890" },
                          },
                        },
                      },
                    },
                  } as unknown as Parameters<
                    typeof InventoryProductCell
                  >[0]["product"]
                }
              />
            </div>
          </DenseCellContext.Provider>
        </EntityDisplayImagesProvider>
      </div>,
      { wrapper: harness.wrapper },
    );

    const cell = screen.getByTestId("inventory-product-cell");
    const link = screen.getByRole("link");
    const gtin = cell.querySelector<HTMLElement>(".font-mono");
    if (!gtin) throw new Error("Missing GTIN element");

    expect(cell.scrollHeight).toBeLessThanOrEqual(cell.clientHeight);
    expect(link.getBoundingClientRect().height).toBeLessThanOrEqual(28);
    expect(link.getBoundingClientRect().right).toBeLessThanOrEqual(
      gtin.getBoundingClientRect().left + 1,
    );
    expect(gtin.getBoundingClientRect().right).toBeLessThanOrEqual(
      cell.getBoundingClientRect().right + 1,
    );
  } finally {
    cleanup();
    harness.dispose();
  }
});
