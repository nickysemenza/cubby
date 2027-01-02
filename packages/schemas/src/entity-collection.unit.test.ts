import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { compileBulkUpdateInputSchema } from "./entity-collection";

describe("compileBulkUpdateInputSchema", () => {
  const normalUpdate = z
    .object({
      min: z.number().optional(),
      max: z.number().optional(),
      tags: z.array(z.string()).optional(),
    })
    .refine(
      (value) =>
        value.min === undefined ||
        value.max === undefined ||
        value.min <= value.max,
      { message: "min must not exceed max", path: ["max"] },
    );

  const bulkSchema = compileBulkUpdateInputSchema(normalUpdate, [
    { key: "min" },
    { key: "max" },
    { key: "tags", collection: { key: "value", id: "TagPatch" } },
  ]);

  it("still runs normalUpdate refinements when a collection key is explicitly undefined", () => {
    const invalid = bulkSchema.safeParse({ min: 10, max: 5, tags: undefined });
    expect(invalid.success).toBe(false);
    expect(
      invalid.success ? [] : invalid.error.issues.map((issue) => issue.message),
    ).toContain("min must not exceed max");

    const valid = bulkSchema.safeParse({ min: 5, max: 10, tags: undefined });
    expect(valid.success).toBe(true);
  });

  it("defers normalUpdate refinements when a collection patch is actually supplied", () => {
    const patched = bulkSchema.safeParse({
      min: 10,
      max: 5,
      tags: [{ op: "add", key: "synthetic-tag" }],
    });
    expect(patched.success).toBe(true);
  });
});
