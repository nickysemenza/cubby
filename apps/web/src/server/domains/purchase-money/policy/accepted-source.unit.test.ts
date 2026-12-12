import { describe, expect, it } from "vite-plus/test";

import { restatesRecordedLines } from "~/server/domains/purchase-money/policy/accepted-source";

const date = "2026-09-10";
const item = (amountMinor: bigint, productId: string | null, quantity = 1) => ({
  amountMinor,
  lineKind: "principal",
  productId,
  quantity,
});
const adjustment = (lineKind: string, amountMinor: bigint) => ({
  amountMinor,
  lineKind,
  productId: null,
});
const recorded = (
  cost: bigint,
  productId: string | null,
  lineKind = "principal",
  productQuantity: number | null = productId ? 1 : null,
) => ({ cost, lineKind, productId, productQuantity, date });

describe("restatesRecordedLines", () => {
  const shirt = recorded(4000n, "shirt");
  const tax = recorded(250n, null, "tax");

  it.each([
    [
      "items and one adjustment of a kind, with free shipping unrecorded",
      [
        item(4000n, "shirt"),
        adjustment("tax", 250n),
        adjustment("shipping", 0n),
      ],
      [shirt, tax],
      true,
    ],
    [
      "a free item with its own record",
      [item(4000n, "shirt"), item(0n, "gift")],
      [shirt, recorded(0n, "gift")],
      true,
    ],
    [
      "a free item without a record",
      [item(4000n, "shirt"), item(0n, "gift")],
      [shirt],
      false,
    ],
    [
      "two items at one amount",
      [item(2000n, "shirt"), item(2000n, "socks")],
      [recorded(2000n, "shirt"), recorded(2000n, "socks")],
      false,
    ],
    ["another Product", [item(4000n, "socks")], [shirt], false],
    [
      "no Product on either side",
      [item(4000n, null)],
      [recorded(4000n, null)],
      false,
    ],
    ["another quantity", [item(4000n, "shirt", 2)], [shirt], false],
    [
      "a source without a quantity",
      [{ ...item(4000n, "shirt"), quantity: undefined }],
      [shirt],
      false,
    ],
    [
      "another date",
      [item(4000n, "shirt")],
      [{ ...shirt, date: "2026-09-11" }],
      false,
    ],
    [
      "two adjustments of one kind",
      [item(4000n, "shirt"), adjustment("tax", 200n), adjustment("tax", 50n)],
      [shirt, recorded(200n, null, "tax"), recorded(50n, null, "tax")],
      false,
    ],
    [
      "tax folded into the recorded item",
      [item(4000n, "shirt"), adjustment("tax", 250n)],
      [recorded(4250n, "shirt")],
      false,
    ],
    ["an unmatched recorded line", [item(4000n, "shirt")], [shirt, tax], false],
  ])("%s", (_name, lines, rows, expected) => {
    expect(restatesRecordedLines(lines, rows, date)).toBe(expected);
  });
});
