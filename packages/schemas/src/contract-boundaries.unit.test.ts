import { z } from "zod";
import { describe, expect, it } from "vite-plus/test";
import { isOperatorSlot } from "./entity-report-slots";
import { healthBrowse } from "./health";
import { productGroupInput } from "./product-group";

describe("contract boundaries", () => {
  it("recognizes only declared operator slots", () => {
    expect(isOperatorSlot("product.operator")).toBe(true);
    expect(isOperatorSlot("bogus.operator")).toBe(false);
  });
  it("rejects cursor suffixes", () => {
    const cursor =
      "2026-01-01T00:00:00.000Z/123e4567-e89b-42d3-a456-426614174000";
    expect(healthBrowse.shape.cursor.safeParse(cursor).success).toBe(true);
    expect(healthBrowse.shape.cursor.safeParse(`${cursor}/`).success).toBe(
      false,
    );
    expect(
      healthBrowse.shape.cursor.safeParse(`${cursor}//ignored`).success,
    ).toBe(false);
  });
  it("rejects mixed product group selectors", () => {
    expect(() => z.toJSONSchema(productGroupInput)).not.toThrow();
    expect(productGroupInput.safeParse({ id: "PRD-4K7M" }).success).toBe(true);
    expect(productGroupInput.safeParse({ ids: ["PRD-4K7M"] }).success).toBe(
      true,
    );
    expect(
      productGroupInput.safeParse({ id: "PRD-4K7M", ids: ["PRD-4K7M"] })
        .success,
    ).toBe(false);
  });
});
