import { describe, expect, it } from "vite-plus/test";

import { copiedColorName, isColorCode, statesColorInName } from "./title-color";

describe("copiedColorName", () => {
  it.each<[string, string | null, string | null]>([
    ["Trail Crew Sock Quiet Harbor", "Quiet Harbor", "Quiet Harbor"],
    [
      "PLA Matte Ivory White (11100) 1kg",
      "Matte Ivory White (11100)",
      "Ivory White",
    ],
    ["Belt Black / Gold", "Black / Gold", "Black / Gold"],
    // Not written there, or only inside another word.
    ["Trail Crew Sock Quiet Harbor", "Harbor Blue", null],
    ["Redwood Crew Sock", "Red", null],
    ["Trail Crew Sock", "quiet harbor", null],
    ["PLA Matte 1kg", "Matte", null],
    ["PLA 11100", "11100", null],
    ["Trail Crew Sock", null, null],
  ])("%s: %s", (name, answered, want) => {
    expect(copiedColorName(name, answered)).toBe(want);
  });
});

it("tells a stock code from a name", () => {
  for (const code of ["XQZT", "001", "BK-01"])
    expect(isColorCode(code)).toBe(true);
  for (const name of ["Fog", "Quiet Harbor", "QUIET HARBOR", "Black"])
    expect(isColorCode(name)).toBe(false);
});

describe("statesColorInName", () => {
  const under = (...names: string[]) => ({
    feature: null,
    path: names.map((name) => ({ name })),
  });
  it("covers clothing, filament and paint, not the tools beside them", () => {
    expect(statesColorInName({ feature: "apparel", path: [] })).toBe(true);
    expect(statesColorInName(under("3D printing", "Filament"))).toBe(true);
    expect(statesColorInName(under("Interior paint"))).toBe(true);
    // The categories above do not decide.
    expect(statesColorInName(under("Supplies", "Paint & finishes"))).toBe(true);
    expect(statesColorInName(under("Tools", "3D printing supplies"))).toBe(
      true,
    );
    expect(statesColorInName(under("Paint", "Paint brushes"))).toBe(false);
    expect(statesColorInName(under("Cookware"))).toBe(false);
    expect(statesColorInName(null)).toBe(false);
  });
});
