import { describe, expect, it } from "vite-plus/test";

import {
  onHandLabel,
  packSizesFromLines,
  quantityLabel,
  type QuantityLine,
} from "./quantity-label";

const pack = (name: string, quantity = 1): QuantityLine => ({
  name,
  quantity,
  unit: null,
});
const weighed = (quantity: number, unit = "lb"): QuantityLine => ({
  name: "SPICE BULK",
  quantity,
  unit,
});
const label = (lines: QuantityLine[], complete = true) =>
  quantityLabel({
    units: lines.reduce(
      (sum, { quantity, unit }) => sum + (unit === null ? (quantity ?? 0) : 0),
      0,
    ),
    lines,
    sizes: packSizesFromLines(lines),
    complete,
  });

// Pack sizes vary between purchases of one Product. A total that borrowed one
// size for all of them would be a confident wrong weight.
describe("quantityLabel", () => {
  it.each<[string, QuantityLine[], string]>([
    ["packs", [pack("Spice, 2 oz", 3)], "3 (6 oz)"],
    [
      "packs of different sizes",
      [pack("Spice, 2 oz", 2), pack("Spice, 4 oz")],
      "3 (8 oz)",
    ],
    ["a pack and bulk", [pack("Spice, 2 OZ"), weighed(0.12)], "3.92 oz"],
    ["bulk only", [weighed(0.07)], "0.07 lb"],
    ["bulk in two units", [weighed(1), weighed(8, "oz")], "1.5 lb"],
    [
      "a pack without a size",
      [pack("Spice, 2 oz", 6), pack("Spice"), weighed(2.15)],
      "7 + 2.15 lb",
    ],
    ["packs without a size", [pack("Spice, 2 oz"), pack("Spice")], "2"],
    ["packs sized by volume", [pack("Sauce, 12 fl oz", 2)], "2"],
    [
      "an unknown quantity",
      [pack("Spice, 2 oz"), { name: "Spice", quantity: null, unit: null }],
      "1",
    ],
    [
      "a returned pack",
      [pack("Spice, 2 oz", 3), pack("Spice, 2 oz", -1)],
      "2 (4 oz)",
    ],
    [
      "everything returned",
      [pack("Spice, 2 oz"), pack("Spice, 2 oz", -1)],
      "0",
    ],
    [
      "more weight out than in",
      [pack("Spice"), weighed(-0.5)],
      `1 \u2212 0.5 lb`,
    ],
  ])("words %s", (_case, lines, expected) => {
    expect(label(lines)).toBe(expected);
  });

  it("states no weight when a kit also contributes", () => {
    expect(label([pack("Spice, 2 oz", 3)], false)).toBe("3");
  });
});

it("words stock in the units it was recorded in", () => {
  const amount = (value: number, unit: string) => ({ amount: { value, unit } });
  expect(onHandLabel([], 0)).toBeNull();
  expect(onHandLabel([amount(0.5, "each")], 0)).toBe("0.5");
  expect(onHandLabel([amount(1, "oz")], 0)).toBe("1 oz");
  expect(onHandLabel([amount(1, "oz"), amount(1, "each")], 0)).toBe("1 + 1 oz");
  expect(onHandLabel([amount(1, "plant")], 2)).toBe("2 + 1 plant");
});
