import { describe, expect, it } from "vite-plus/test";

import { tightDateSpan } from "./date-span";

describe("tightDateSpan", () => {
  const today = "2026-06-15";
  it.each([
    ["2026-06-15", null, "today"],
    ["2026-06-10", null, "5d"],
    ["2026-06-20", null, "in 5d"],
    ["2026-06-10", "2026-06-20", "ongoing"],
    ["2024-07-02", null, "Jul ’24"],
    [null, null, "No date"],
  ])("%s to %s reads %s", (start, end, expected) => {
    expect(tightDateSpan(start, end, today)).toBe(expected);
  });
});
