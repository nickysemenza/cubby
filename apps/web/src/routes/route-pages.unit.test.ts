import { expect, it } from "vite-plus/test";

import { LabelsPage as LabelsPageFromRoute } from "#web/route-page/labels/ui/pages/labels-page";
import {
  RecipeDetailPage as RecipeDetailPageFromRoute,
  RecipeNotFoundPage as RecipeNotFoundPageFromRoute,
} from "#web/route-page/recipe/ui/pages/recipe-detail-page";
import { LabelsPage as LabelsPageDirect } from "~/domains/labels/ui/pages/labels-page";
import {
  RecipeDetailPage as RecipeDetailPageDirect,
  RecipeNotFoundPage as RecipeNotFoundPageDirect,
} from "~/domains/recipe/ui/pages/recipe-detail-page";

it("resolves #web/route-page/* imports to the real page modules at runtime", () => {
  expect(LabelsPageFromRoute).toBe(LabelsPageDirect);
  expect(RecipeDetailPageFromRoute).toBe(RecipeDetailPageDirect);
  expect(RecipeNotFoundPageFromRoute).toBe(RecipeNotFoundPageDirect);
});
