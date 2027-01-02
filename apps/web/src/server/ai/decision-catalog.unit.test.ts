import { describe, expect, it } from "vite-plus/test";

import { fieldDecisionRows } from "./policy/field-decisions";

describe("decisionCatalogRows", () => {
  it("keeps automatic edit thresholds out of review and picker prompts", () => {
    const rows = fieldDecisionRows().filter(({ apply }) => apply !== "auto");
    expect(rows.map((row) => row.apply)).toContain("review");
    expect(rows.map((row) => row.apply)).toContain("offer");
    for (const row of rows) {
      expect(row.rules).not.toMatch(/filled automatically/i);
      expect(JSON.stringify(row.prompt.input)).not.toMatch(
        /filled automatically/i,
      );
    }
  });

  it("keeps fieldDecisionRows free of UI icon fields so policy fingerprints stay stable", () => {
    const rows = fieldDecisionRows();
    expect(rows.some((row) => row.basis.length > 0)).toBe(true);
    expect(rows.some((row) => row.options.length > 0)).toBe(true);
    for (const row of rows) {
      for (const item of row.basis) {
        expect("icon" in item).toBe(false);
      }
      for (const option of row.options) {
        expect("glyph" in option).toBe(false);
        expect("color" in option).toBe(false);
        expect("role" in option).toBe(false);
      }
    }
  });
});
