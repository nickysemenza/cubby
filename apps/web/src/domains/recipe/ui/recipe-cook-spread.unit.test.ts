import { describe, expect, it } from "vite-plus/test";

import { parseStepDurations } from "./recipe-cook-spread";

describe("recipe step durations", () => {
  it("uses whole fractions and the upper end of a duration range", () => {
    expect(
      parseStepDurations("Rest 1/2 hour, then simmer 5–10 minutes."),
    ).toEqual([
      { label: "1/2 hour", seconds: 1800 },
      { label: "5–10 minutes", seconds: 600 },
    ]);
    expect(
      parseStepDurations("Cook 1½ hours, then cool 1 1/2 minutes."),
    ).toEqual([
      { label: "1½ hours", seconds: 5400 },
      { label: "1 1/2 minutes", seconds: 90 },
    ]);
    expect(parseStepDurations("Rest 1/0 hours.")).toEqual([]);
  });
});
