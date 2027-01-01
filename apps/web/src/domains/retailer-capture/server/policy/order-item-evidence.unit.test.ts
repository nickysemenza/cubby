import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { describe, expect, it } from "vite-plus/test";

import {
  orderItemEvidence,
  stripNamedTitles,
  uncutTitle,
} from "./order-item-evidence";

const page = (
  labels: string[],
  text = labels.join("\n"),
  cells: string[] = [],
) =>
  ({
    links: labels.map((label, at) => ({
      ref: `link_${at}`,
      href: `https://shop.example/${at}`,
      label,
      kind: "other",
    })),
    text,
    tables: cells.length ? [{ rows: [cells] }] : [],
  }) as unknown as BrowserCommandObservation;

const FULL = "Pine mug rack, blue (4 pack)";

describe("uncutTitle", () => {
  it.each<[string, string, BrowserCommandObservation, string[]?]>([
    ["dots", "Pine mug ra...", page([FULL, "Oak tray"])],
    ["an ellipsis", "PINE MUG  RACK, bl\u2026 ", page([FULL])],
    ["a title in a table", "Pine mug ra...", page([FULL], "", [FULL, "$5.00"])],
    ["two links of one title", "Pine mug ra...", page([FULL, FULL])],
    ["another item", "Pine mug ra...", page([FULL]), ["Oak tr..."]],
  ])(
    "finds the page's title for a name cut with %s",
    (_, name, seen, others) => {
      expect(uncutTitle(seen, name, others ?? [])).toBe(FULL);
    },
  );

  it.each<[string, string, BrowserCommandObservation, string[]?]>([
    ["has no dots", "Pine mug", page([FULL])],
    ["is printed with its dots", "Pine mug...", page(["Pine mug...", FULL])],
    ["starts two titles", "Pine mug...", page([FULL, "Pine mug tree"])],
    [
      "starts a title that is linked and one that is not",
      "Pine mug...",
      page([FULL], `${FULL}\nPine mug tree`),
    ],
    ["starts no link", "Pine mug...", page(["Oak tray"], FULL)],
    ["is only inside a title", "mug rack...", page([FULL])],
    ["says nothing", "4...", page(["4 pack of mugs"])],
    ["could be another cut item", "Pine mug r...", page([FULL]), ["Pine m..."]],
    ["is of an item saved in full", "Pine mug r...", page([FULL]), [FULL]],
  ])("keeps a name that %s", (_, name, seen, others) => {
    expect(uncutTitle(seen, name, others ?? [])).toBe(name);
  });
});

describe("orderItemEvidence context", () => {
  it("preserves contiguous multi-line text across the item line without leaking non-adjacent items", () => {
    const observed = {
      ...page(
        [],
        [
          "Order #SYN-22",
          "First Item",
          "Between first and second",
          "Unavailable",
          "item: Second Item",
          "Between second and third",
          "Third Item",
          "Footer note",
        ].join("\n"),
      ),
      finalUrl: "https://shop.example/orders/1",
    };
    expect(
      orderItemEvidence(observed, [observed], "Second Item", [
        "First Item",
        "Third Item",
      ]).context,
    ).toEqual([
      [
        "Between first and second",
        "Unavailable",
        "item: Second Item",
        "Between second and third",
      ].join("\n"),
    ]);
  });

  it("omits synthetic item title text when the page text is empty", () => {
    const observed = {
      ...page([], ""),
      finalUrl: "https://shop.example/orders/1",
    };
    expect(
      orderItemEvidence(observed, [observed], "Synthetic Sugar Substitute", [])
        .context,
    ).toEqual([]);
  });
});

describe("stripNamedTitles", () => {
  it("strips multi-word item titles (including weighed bases and apostrophe variants) while leaving surrounding cues", () => {
    expect(
      stripNamedTitles("Replacement for Synthetic Sugar Substitute", [
        "Synthetic Sugar Substitute",
      ]),
    ).toBe("Replacement for  | ");
    expect(
      stripNamedTitles(
        "Synthetic Baker's Sugar Substitute\nSubstituted with Honey",
        ["Synthetic Bakers Sugar Substitute (0.53 lb)"],
      ),
    ).toBe(" | \nSubstituted with Honey");
    expect(stripNamedTitles("Substitute: Rival Brand", ["Substitute"])).toBe(
      "Substitute: Rival Brand",
    );
  });
});
