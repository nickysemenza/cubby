import type { ProductPurchased } from "@cubby/schemas/product-purchased";
import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";

import { ProductPurchasedCell } from "./product-purchased";

const lines: ProductPurchased["lines"] = [1, 2, 6].map((quantity) => ({
  expenseId: testShortcode("expense", `line-${quantity}`),
  expenseName: `Synthetic receipt line ${quantity}`,
  purchase: {
    id: testShortcode("purchase", `order-${quantity}`),
    name: `Synthetic order ${quantity}`,
  },
  date: "2026-03-14",
  quantity,
}));

it("opens matching expense and purchase links from the quantity and order total", async () => {
  const harness = createEditorBrowserTestHarness();
  try {
    render(
      <main className="p-8">
        <table className="border-separate border-spacing-x-3 text-left">
          <thead>
            <tr>
              <th>Product</th>
              <th>Purchased</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Synthetic widget</td>
              <td>
                <ProductPurchasedCell
                  purchased={{
                    knownUnitCount: 9,
                    orderCount: 3,
                    unknownQuantityCount: 0,
                    lines,
                  }}
                />
              </td>
            </tr>
          </tbody>
        </table>
      </main>,
      { wrapper: harness.wrapper },
    );
    screen.getByRole("button", { name: "9 units · 3 orders" }).focus();
    await userEvent.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);
    expect(
      within(dialog).getByRole("link", { name: "Synthetic receipt line 2" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("link", { name: "Synthetic order 2" }),
    ).toBeVisible();
    const capturePath = import.meta.env.VITE_PURCHASED_CAPTURE_PATH as
      | string
      | undefined;
    if (capturePath) await page.screenshot({ path: capturePath });
    await userEvent.keyboard("{Escape}");
    expect(
      screen.queryByRole("heading", { name: "Paid purchase lines" }),
    ).toBeNull();
  } finally {
    harness.dispose();
  }
});

it("displays zero supplied orders and missing order links for standalone lines", async () => {
  const harness = createEditorBrowserTestHarness();
  try {
    render(
      <ProductPurchasedCell
        purchased={{
          knownUnitCount: 0,
          orderCount: 0,
          unknownQuantityCount: lines.length,
          lines: lines.map((line) => ({
            ...line,
            quantity: null,
            purchase: null,
          })),
        }}
      />,
      { wrapper: harness.wrapper },
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Unknown units · 0 orders" }),
    );
    expect(screen.getByText("3 lines have unknown quantities.")).toBeVisible();
    expect(screen.getAllByText("Without a live order")).toHaveLength(3);
  } finally {
    harness.dispose();
  }
});

it("names the kit a part was bought in, apart from the part's own orders", async () => {
  const harness = createEditorBrowserTestHarness();
  const own = { ...lines[0]!, quantity: 1 };
  const viaKits: ProductPurchased["viaKits"] = [
    {
      kit: { id: testShortcode("product", "kit"), name: "Synthetic combo kit" },
      knownUnitCount: 2,
      orderCount: 1,
      unknownQuantityCount: 0,
      lines: [
        {
          ...lines[1]!,
          expenseName: "Synthetic kit receipt line",
          quantity: 2,
        },
      ],
    },
  ];
  const none = {
    knownUnitCount: 0,
    orderCount: 0,
    unknownQuantityCount: 0,
    lines: [],
  };
  const rows: [string, ProductPurchased][] = [
    [
      "Bought both ways",
      {
        knownUnitCount: 1,
        orderCount: 1,
        unknownQuantityCount: 0,
        lines: [own],
        viaKits,
      },
    ],
    ["Only in the kit", { ...none, viaKits }],
    ["Never bought", none],
  ];
  try {
    render(
      <main className="min-h-96 p-8">
        <table className="border-separate border-spacing-x-6 border-spacing-y-3 text-left text-sm">
          <thead>
            <tr>
              <th>Product</th>
              <th className="text-right">Purchased</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([name, purchased]) => (
              <tr key={name}>
                <td>{name}</td>
                <td className="text-right">
                  <ProductPurchasedCell purchased={purchased} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </main>,
      { wrapper: harness.wrapper },
    );
    const capturePath = import.meta.env.VITE_PURCHASED_KIT_CAPTURE_PATH as
      | string
      | undefined;
    if (capturePath) await page.screenshot({ path: capturePath });
    expect(
      screen.getByRole("button", { name: "2 units · via kit" }),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "1 unit · 1 order + 2 via kit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByRole("heading", { name: "Paid purchase lines" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("link", { name: "Synthetic combo kit" }),
    ).toBeVisible();
    expect(
      within(dialog).getByRole("link", { name: "Synthetic kit receipt line" }),
    ).toBeVisible();
    if (capturePath)
      await page.screenshot({ path: capturePath.replace(".png", "-open.png") });
  } finally {
    harness.dispose();
  }
});

it("shows a weighed purchase as bought beside the total in words", async () => {
  const harness = createEditorBrowserTestHarness();
  try {
    render(
      <ProductPurchasedCell
        purchased={{
          knownUnitCount: 1,
          orderCount: 2,
          unknownQuantityCount: 0,
          quantityLabel: "3.92 oz",
          lines: [
            { ...lines[0]!, quantity: null, weight: "0.12 lb" },
            { ...lines[1]!, quantity: 1 },
          ],
        }}
      />,
      { wrapper: harness.wrapper },
    );
    await userEvent.click(
      screen.getByRole("button", { name: "3.92 oz · 2 orders" }),
    );
    expect(screen.getByText("0.12 lb")).toBeVisible();
    expect(screen.queryByText("Unknown")).toBeNull();
  } finally {
    harness.dispose();
  }
});
