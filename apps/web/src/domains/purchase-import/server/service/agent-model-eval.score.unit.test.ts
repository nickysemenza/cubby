import { expect, it } from "vite-plus/test";

import { scoreProposals, type ExpectedMatch } from "./agent-model-eval.score";

it("scores the first maximum overlap and refuses zero-overlap matches", () => {
  const expected = [
    {
      photos: ["front", "back"],
      match: { kind: "create" } satisfies ExpectedMatch,
    },
  ];
  const created = { photos: ["front"], product: null };
  const linked = { photos: ["back"], product: "synthetic-product" };
  expect(
    scoreProposals(expected, ["front", "back"], [created, linked])
      .matchAccuracy,
  ).toBe(1);
  expect(
    scoreProposals(expected, ["front", "back"], [linked, created])
      .matchAccuracy,
  ).toBe(0);
  expect(
    scoreProposals(
      expected,
      ["front", "back"],
      [{ photos: ["other"], product: null }],
    ).matchAccuracy,
  ).toBe(0);
});
