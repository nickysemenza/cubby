import { expect, it } from "vite-plus/test";

import { agreedPackageLabels } from "./nutrition-label-evidence";
const a = {
  source: "Package label A",
  servingGrams: 35,
  nutrients: { kcal: 120, sodium: 0 },
};
const b = {
  ...a,
  source: "Package label B",
  nutrients: { sodium: 0, kcal: 120 },
};
it("keeps one stable citation for repeated identical photos", () => {
  for (const labels of [
    [a, b],
    [b, a],
  ]) {
    expect(
      agreedPackageLabels(labels.map((label) => ({ owner: "one", label }))).get(
        "one",
      ),
    ).toEqual(a);
  }
});
it("holds different or partial panels even after another matching photo", () => {
  for (const label of [
    { ...b, servingGrams: 30 },
    { ...b, nutrients: { kcal: 120 } },
    { ...b, nutrients: { kcal: 121, sodium: 0 } },
    { ...b, formulation: { variant: "other", evidence: "different package" } },
  ]) {
    const results = agreedPackageLabels([
      { owner: "one", label: a },
      { owner: "one", label },
      { owner: "one", label: b },
      { owner: "two", label: b },
    ]);
    expect([...results]).toEqual([["two", b]]);
  }
});
