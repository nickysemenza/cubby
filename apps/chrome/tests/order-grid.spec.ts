import { expect, test } from "@playwright/test";

import {
  ACCOUNT,
  connect,
  launch,
  passiveClips,
  popupFor,
  quiet,
  visit,
} from "./harness.ts";
import { shopAccount } from "./mock-cubby.ts";

test("a store order grid sends its address and visible order numbers, and uploads nothing by itself", async () => {
  const harness = await launch("consented");
  try {
    const historyUrl = `${ACCOUNT}/account/orders`;
    const rows = Array.from({ length: 6 }, (_, i) => ({
      printed: String(601231 + i),
      opaque: String(2001 + i).padStart(32, "b"),
      date: "May " + (i + 1) + ", 2026",
      total: "$" + (41 + i) + ".00",
    }));
    await harness.serve(
      new RegExp(`^${historyUrl}\\?`, "u"),
      `<!doctype html><html><head><meta charset="utf-8" /><title>Order History - Example Shop</title></head><body>
        <nav aria-label="My account" data-account-id="customer-42">
          <a rel="me" href="/members/customer-42">My profile</a>
        </nav>
        <main>
          <h1>Order History</h1>
          <div role="grid" aria-label="Order History">
            ${rows
              .map(
                (row) =>
                  `<div role="row"><span role="gridcell">#${row.printed}</span><span role="gridcell">Delivered ${row.date} · ${row.total}</span><span role="gridcell"><a href="/account/orders/${row.opaque}">View order</a></span></div>`,
              )
              .join("\n")}
          </div>
        </main>
      </body></html>`,
    );

    const options = await connect(harness);
    const history = await visit(harness, `${historyUrl}?session=SECRET`);
    await popupFor(options, history);

    await expect
      .poll(() => harness.mock.callsTo("context").length)
      .toBeGreaterThanOrEqual(1);

    await expect(
      options.getByRole("link", {
        name: `Open ${shopAccount.vendorName} in Cubby`,
      }),
    ).toHaveAttribute(
      "href",
      new RegExp("/" + shopAccount.vendorAccountId + "$", "u"),
    );
    await quiet();

    const contextCalls = harness.mock.callsTo("context");
    expect(contextCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of contextCalls) {
      expect(call.body).toEqual({
        url: historyUrl,
        match: "exact",
        visibleOrderIds: rows.map((row) => row.printed),
      });
    }
    expect(passiveClips(harness)).toEqual([]);
    expect(harness.mock.clips).toEqual([]);
    expect(harness.mock.uploads.size).toBe(0);
    expect(harness.mock.investigations).toEqual([]);

    const serializedCalls = JSON.stringify(harness.mock.calls);
    expect(serializedCalls).not.toContain("SECRET");
    expect(serializedCalls).not.toContain("Order History");

    for (const row of rows) {
      expect(serializedCalls).not.toContain(row.opaque);
      expect(serializedCalls).not.toContain(row.total);
    }
  } finally {
    await harness.cleanup();
  }
});
