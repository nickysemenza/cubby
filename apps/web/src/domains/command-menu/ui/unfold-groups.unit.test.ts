import type { SearchHit, SearchResultGroup } from "@cubby/schemas/search";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { unfoldSearchGroupsForCommandMenu } from "./unfold-groups";

const hit = (seed: string, title: string): SearchHit => ({
  id: testShortcode("product", seed),
  entityKind: "product",
  title,
  subtitle: null,
  typeHint: null,
  imageUrl: null,
  facts: [],
  matchKind: "text",
  matchField: "title",
  matchReason: "Title text match",
  matchTerms: ["tea"],
});

describe("unfoldSearchGroupsForCommandMenu", () => {
  it("unfolds folded siblings into directly selectable items after their leader", () => {
    const mint = hit("m1", "Bramble Tea Mint");
    const ginger = hit("m2", "Bramble Tea Ginger");
    const folded: SearchResultGroup[] = [
      {
        kind: "entity",
        key: "product:m1",
        primary: mint,
        linkedProduct: null,
        foldedKind: "versions",
        foldedSiblings: [
          {
            primary: ginger,
            bestMatch: ginger,
            factSummary: "Ginger",
          },
        ],
      },
    ];

    const unfolded = unfoldSearchGroupsForCommandMenu(folded);
    expect(unfolded.map((item) => item.primary.title)).toEqual([
      "Bramble Tea Mint",
      "Bramble Tea Ginger",
    ]);
    expect(unfolded.every((item) => item.foldedSiblings === undefined)).toBe(
      true,
    );
  });
});
