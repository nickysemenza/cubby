import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { gardenPlanHandoffSearch } from "./list-slots";

describe("gardenPlanHandoffSearch", () => {
  it("preserves explicit year, single bed location, and crop when handing off to Garden Plan", () => {
    const bed = testShortcode("location", "bed-a");
    expect(
      gardenPlanHandoffSearch(
        { year: "2025", locationId: bed },
        { crop: "tomato", currentYear: 2026 },
      ),
    ).toEqual({
      mode: "plan",
      year: 2025,
      location: bed,
      crop: "tomato",
    });
  });

  it("derives year from active date filters when year param is absent and ignores multi-bed selections", () => {
    const bedA = testShortcode("location", "bed-a");
    const bedB = testShortcode("location", "bed-b");
    expect(
      gardenPlanHandoffSearch(
        { sowedFrom: "2024-03-15", locationId: `${bedA},${bedB}` },
        { currentYear: 2026 },
      ),
    ).toEqual({
      mode: "plan",
      year: 2024,
    });
  });

  it("falls back to current year when year is invalid or omitted", () => {
    expect(
      gardenPlanHandoffSearch({ year: "1800" }, { currentYear: 2026 }),
    ).toEqual({
      mode: "plan",
      year: 2026,
    });
  });
});
