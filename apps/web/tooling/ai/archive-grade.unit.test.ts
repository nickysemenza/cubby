import { it, expect } from "vite-plus/test";
import { checkArchivedOrders } from "./archive-grade";
const order = {
  order: "EXAMPLE",
  date: "2020-03-14",
  totalCents: 31415,
  lines: ["DEMO:1", "DEMO-B:2"],
};
const other = { ...order, order: "ANOTHER" };
it("matches reordered orders and rejects extra, missing or duplicate answers", () => {
  checkArchivedOrders([order, other], [other, order]);
  expect(() => checkArchivedOrders([order], [order, other])).toThrow(
    /returned 2/,
  );
  expect(() => checkArchivedOrders([order, other], [order, order])).toThrow(
    /duplicate order.*missing order/,
  );
});
it("reports the first differing row and header fields without any recorded values", () => {
  expect(() =>
    checkArchivedOrders(
      [order],
      [
        {
          ...order,
          totalCents: 42,
          date: "2021-01-01",
          lines: ["DEMO:1", "DEMO-B:7"],
        },
      ],
    ),
  ).toThrow(
    /^Matched 0\/1 archived orders, returned 1\. order 1 date, totalCents, first differing line 2 \(quantity\)$/,
  );
  expect(() =>
    checkArchivedOrders(
      [order],
      [{ ...order, lines: order.lines.toReversed() }],
    ),
  ).toThrow(/sequence or duplicate/);
  expect(() =>
    checkArchivedOrders([order], [{ ...order, lines: ["DEMO:1"] }]),
  ).toThrow(/line count.*missing/);
  expect(() =>
    checkArchivedOrders(
      [order],
      [{ ...order, lines: ["OTHER:1", "DEMO-B:2"] }],
    ),
  ).toThrow(/SKU or format/);
});
