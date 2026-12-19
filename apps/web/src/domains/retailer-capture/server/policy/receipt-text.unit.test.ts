import { expect, it } from "vite-plus/test";

import { receiptText } from "./receipt-text";

it("keeps order evidence on both sides of copied email styles", () => {
  const css = "/* layout */ .item { color: red !important; }";
  const html =
    '<style media="screen">' + css + "</style><style>a{display:block;}</style>";
  const order = "Order SYN-123\r\n";
  const paid = "\r\nPaid $12.50\r\nRefund $4.25";
  const text =
    order +
    "/* layout */\r\n.item { color: red\r\n!important; }\r\na { display: block; }" +
    paid;
  expect(receiptText(text, html)).toBe(order + "\r\n" + paid);
});

it("does not infer styles from plain text, partial matches or inline fragments", () => {
  const css = ".blue { color: blue; }";
  const html = "<style>" + css + "</style>";
  for (const text of [
    "Variant: " + css,
    css + " $10",
    css.replace("blue;", "green;"),
    css,
  ]) {
    expect(receiptText(text, html)).toBe(text);
  }
  const text = css + "\nAmount $8";
  expect(receiptText(text, null)).toBe(text);
  expect(receiptText(text, "<p>" + css + "</p>")).toBe(text);
  expect(receiptText(text, "<style>" + css)).toBe(text);
});
