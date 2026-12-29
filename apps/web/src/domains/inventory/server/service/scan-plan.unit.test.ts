import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { planScan, type ScanFacts } from "./scan-plan";

describe("inventory scan plans", () => {
  it("refuses to pick an owner when two stock entries match the scan", () => {
    const shelf = {
      id: parseShortcodeFor("location", "LOC-2345"),
      name: "Test shelf",
    };
    const facts: ScanFacts = {
      product: {
        id: parseShortcodeFor("product", "PRD-2345"),
        name: "Test lamp",
      },
      stock: [
        {
          id: parseShortcodeFor("inventory", "INV-2345"),
          amount: { value: 1, unit: "each" },
          location: shelf,
        },
        {
          id: parseShortcodeFor("inventory", "INV-3456"),
          amount: { value: 1, unit: "each" },
          location: shelf,
        },
      ],
    };
    expect(planScan(facts, shelf.id)).toEqual({ kind: "ambiguous" });
  });
});
