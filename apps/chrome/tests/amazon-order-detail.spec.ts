import { expect, test } from "@playwright/test";
import { readAmazonOrderDetail } from "../src/amazon-order-detail.ts";
const order = "123-1234567-1234567";
test("isolates purchased items from recommendations, private fields and duplicate accessible prices", async ({
  page,
}) => {
  const url =
    "https://www.amazon.com/your-orders/order-details?orderID=" + order;
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>Order placed January 5, 2031 Order # ${order}<div>Ship to: Fixture Customer</div><div>Grand Total: $4.25</div><section data-component="shipments"><h4>Delivered yesterday</h4><div data-component="purchasedItems"><a href="/dp/SYN0000001">Fixture</a><span data-component="unitPrice">$4.00 $4.00</span></div></section><a href="/dp/SYN0000002">Recommendation</a></main>`,
    }),
  );
  await page.goto(url);
  const read = () => page.evaluate(readAmazonOrderDetail, order);
  expect(await read()).toEqual({
    orderNumber: order,
    date: "January 5, 2031",
    summary: ["Grand Total: $4.25"],
    status: ["Delivered"],
    items: [{ asin: "SYN0000001", quantity: "", price: "$4.00" }],
  });
  await page
    .locator("section a")
    .evaluate((el) => (el.textContent = "Custom label for PO Box 42"));
  expect(JSON.stringify(await read())).not.toContain("PO Box");
  await page.locator("main").evaluate((el) => el.append("Refund: $1.00"));
  expect(await read()).toBeNull();
});
