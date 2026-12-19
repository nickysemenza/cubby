import { expect, it } from "vite-plus/test";

import { exploreSearchSchema } from "./explore-search";

it("preserves formula versions and structured settings decoded by the router", () => {
  const params = {
    fv: 42,
    formula: [{ id: "unit-test" }],
    report: { id: "year_in_music" },
    rel: { lag: 1 },
  };
  const serialized = Object.fromEntries(
    Object.entries(params).map(([name, value]) => [
      name,
      JSON.stringify(value),
    ]),
  );
  expect(exploreSearchSchema.parse(params)).toEqual(serialized);
  expect(exploreSearchSchema.parse(serialized)).toEqual(serialized);
});
