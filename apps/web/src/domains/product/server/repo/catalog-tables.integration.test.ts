import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { catalogTable } from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { loadCatalogInput, writeCatalogEntries } from "./catalog-tables";
import * as productGroups from "./product-groups";

describe("writeCatalogEntries color-name wake", () => {
  const ctx = withTestDb();

  it("wakes color names using the table column display label when the column key is not 'color'", async ({
    onTestFinished,
  }) => {
    const wakeSpy = vi
      .spyOn(productGroups, "wakeColorNames")
      .mockResolvedValue(undefined);
    onTestFinished(() => wakeSpy.mockRestore());

    const category = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Synthetic Frames",
    });
    const tableId = "00000000-0000-4000-8000-000000000771";
    await getDb(ctx.db)
      .insert(catalogTable)
      .values({
        id: tableId,
        categoryId: category.id,
        title: "Synthetic Table",
        columns: [
          { key: "frame_color", label: "Color", kind: "text" },
          { key: "material", label: "Material", kind: "text" },
        ],
        position: 0,
      });

    const item = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Matte Frame",
      categoryId: category.id,
      color: null,
    });
    const input = await loadCatalogInput(ctx.db, item.id);
    expect(input).not.toBeNull();

    // Non-color column change should not wake color names.
    await writeCatalogEntries(ctx.db, null, [
      {
        row: input!,
        tableId,
        cells: { material: { value: "Aluminum", from: "name" } },
        answerHash: "hash-material",
      },
    ]);
    expect(wakeSpy).toHaveBeenLastCalledWith(ctx.db, []);

    // Column labeled 'Color' with internal key 'frame_color' must wake color names
    // even when callers do not pass the table definition explicitly.
    const reloaded = await loadCatalogInput(ctx.db, item.id);
    await writeCatalogEntries(ctx.db, null, [
      {
        row: reloaded!,
        tableId,
        cells: {
          material: { value: "Aluminum", from: "name" },
          frame_color: { value: "Slate Blue", from: "name" },
        },
        answerHash: "hash-color",
      },
    ]);
    expect(wakeSpy).toHaveBeenLastCalledWith(ctx.db, [item.id]);
  });
});
