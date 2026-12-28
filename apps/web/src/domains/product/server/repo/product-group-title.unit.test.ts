import type { ProductGroupFacts } from "@cubby/schemas/product-group";
import { expect, it } from "vite-plus/test";

import { groupDisplayTitle } from "./product-group-title";

const flavor = (name: string, value: string) => ({
  name,
  facts: { flavor: { value, from: "name" } } as ProductGroupFacts,
});
const size = (name: string, value: string) => ({
  name,
  facts: { size: { value, from: "name" } } as ProductGroupFacts,
});

it.each([
  [
    "keeps a shared start that already says it",
    [size("Widget Bolt - 1 in", "1 in"), size("Widget Bolt - 2 in", "2 in")],
    "Widget Bolt",
  ],
  [
    "adds what the item is after the differing words",
    [
      flavor("Alder Sea Salt Chips, 5 oz", "Sea Salt"),
      flavor("Alder Lime Chips, 5 oz", "Lime"),
    ],
    "Alder Chips",
  ],
  [
    "stops before a measure or an aside",
    [
      size("Alder Small Storage Bin 12 qt (Clear)", "Small"),
      size("Alder Large Storage Bin 12 qt (Clear)", "Large"),
    ],
    "Alder Storage Bin",
  ],
  [
    "ends on neither a joining word nor an open bracket",
    [
      size("Alder Swim Brief (Black, Size 32)", "32"),
      size("Alder Swim Brief (Black, Size 34)", "34"),
    ],
    "Alder Swim Brief",
  ],
  [
    "names a group whose names start with their size",
    [
      size("1/2 in. Copper Press Elbow", "1/2 in."),
      size("3/4 in. Copper Press Elbow", "3/4 in."),
    ],
    "Copper Press Elbow",
  ],
  [
    "removes a measured size shared by the entire family",
    [size("Alder Cable 2 m Red", "2 m"), size("Alder Cable 2 m Blue", "2 m")],
    "Alder Cable",
  ],
  [
    "uses the shortest name when the names share too little",
    [flavor("Lime Soda", "Lime"), flavor("Sparkling Plum Soda", "Plum")],
    "Lime Soda",
  ],
])("%s", (_, members, title) => {
  expect(groupDisplayTitle(members)).toBe(title);
});
