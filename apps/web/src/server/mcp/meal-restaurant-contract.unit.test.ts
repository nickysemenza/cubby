import { describe, expect, it } from "vite-plus/test";

import { mealContract } from "~/domains/meal/meal.contract";
import { mealSchemaBindings } from "~/entity/generated/entity-schema-bindings.meal.gen";
import { MCP_TOOL_DATA } from "~/server/generated/mcp-tool-data.gen";

describe("meal and restaurant contracts", () => {
  it("preserves the payload from an older photo job and distinguishes an omitted update from unlink", () => {
    expect(
      mealSchemaBindings.createInput.parse({
        date: "2026-05-04",
        mealType: "dinner",
      }),
    ).not.toHaveProperty("placeId");
    expect(
      mealSchemaBindings.updateInput.parse({ name: "Synthetic dinner" }),
    ).not.toHaveProperty("sourceTransactionRecordId");
    expect(
      mealSchemaBindings.updateInput.parse({
        placeId: null,
        sourceTransactionRecordId: null,
      }),
    ).toMatchObject({
      placeId: null,
      sourceTransactionRecordId: null,
    });
  });

  it("keeps the member shelf operations out of the MCP tool catalog", () => {
    expect(mealContract.ops.photoShelfContext.exposure).toBe("view");
    expect(mealContract.ops.linkRestaurant.exposure).toBe("view");
    const catalog = JSON.stringify(MCP_TOOL_DATA);
    expect(catalog).not.toContain('"meal.photoShelfContext"');
    expect(catalog).not.toContain('"meal.linkRestaurant"');
  });
});
