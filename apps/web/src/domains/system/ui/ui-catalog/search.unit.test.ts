import { expect, test } from "vite-plus/test";

import { uiCatalogSearchSchema } from "./search";

test("catalog search accepts each preview width", () => {
  for (const width of ["full", "inspector", "phone"]) {
    expect(uiCatalogSearchSchema.parse({ width, theme: "split" })).toEqual({
      width,
      theme: "split",
    });
  }
});

test("missing or invalid widths leave the full-width default implicit", () => {
  expect(uiCatalogSearchSchema.parse({}).width).toBeUndefined();
  expect(uiCatalogSearchSchema.parse({ width: "wide" }).width).toBeUndefined();
});
