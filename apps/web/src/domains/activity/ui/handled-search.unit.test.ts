import { describe, expect, it } from "vite-plus/test";

import { handledSearchSchema, parseRecordParam } from "./handled-search";

describe("Handled URL search", () => {
  it("accepts automatic status and normalizes shortcode values", () => {
    const search = handledSearchSchema.parse({
      status: "automatic",
      record: "product:p-4k7m",
    });
    expect(search.status).toBe("automatic");
    expect(parseRecordParam(search.record)).toEqual({
      entity: "product",
      code: "PRD-4K7M",
    });
    expect(
      handledSearchSchema.parse({ status: "applied_automatically" }).status,
    ).toBeUndefined();
  });

  it("discards records with a mismatched kind or extra segment", () => {
    for (const record of ["purchase:PRD-4K7M", "product:PRD-4K7M:extra"]) {
      expect(handledSearchSchema.parse({ record }).record).toBeUndefined();
    }
  });
});
