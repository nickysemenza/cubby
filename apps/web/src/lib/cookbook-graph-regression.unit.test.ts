import type { CookbookExtraction } from "@cubby/schemas/cookbook";
import { expect, it } from "vite-plus/test";

import { addWithDependencies, topoLevels } from "./cookbook-graph";

const recipes = ["A", "B", "C", "D", "E"].map((id) => ({
  id,
  kind: "recipe" as const,
  title: id,
  name: id,
  meta: { description: [], equipment: [] },
  sections: [],
  photos: [],
  notes: [],
  span: { start: 0, end: 1, doc_path: "chapter.xhtml" },
}));

function book(links: [string, string][]): CookbookExtraction {
  return {
    contract: "cookbook-indexed-v1",
    source: {
      label: "book",
      sha256: "synthetic",
      title: "Book",
      authors: [],
      identifiers: [],
      subjects: [],
    },
    chapters: [{ id: "chapter", items: recipes }],
    edges: links.map(([from, to]) => ({
      from,
      to,
      kind: "ingredient",
      method: "anchor",
    })),
  };
}

it("restores a deselected dependency via an already selected sub-recipe", () => {
  const extraction = book([
    ["A", "B"],
    ["B", "C"],
    ["C", "B"],
  ]);
  const selected = new Set<string>();
  addWithDependencies(extraction, selected, "B");
  selected.delete("C");
  addWithDependencies(extraction, selected, "A");
  expect(selected).toEqual(new Set(["A", "B", "C"]));
});

it("places a cycle after its external dependencies and before its dependents", () => {
  const extraction = book([
    ["A", "B"],
    ["B", "C"],
    ["C", "B"],
    ["C", "D"],
  ]);
  expect(topoLevels(extraction, ["A", "B", "C", "D", "E"])).toEqual([
    ["D", "E"],
    ["B"],
    ["C"],
    ["A"],
  ]);
});
