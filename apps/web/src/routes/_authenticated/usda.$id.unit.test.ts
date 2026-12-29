import { QueryClient, type QueryKey } from "@tanstack/react-query";
import { isNotFound } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";

import { Route } from "./usda.$id";

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- Exercise the real loader and query cache without rendering route chrome.
vi.mock("#web/route-chrome", () => ({
  DetailPagePending: () => null,
  RouteErrorComponent: () => null,
}));
// oxlint-disable-next-line vitest/no-restricted-vi-methods -- The detail page is outside the loader validation boundary.
vi.mock("#web/route-page/usda-food/ui/pages/usda-food-detail-page", () => ({
  USDAFoodDetailPage: () => null,
  USDAFoodNotFoundPage: () => null,
}));

function loadFood(id: string) {
  const loader = Route.options.loader;
  if (typeof loader !== "function") throw new Error("Expected a route loader");
  const queryClient = new QueryClient();
  const metadataKey: QueryKey =
    entityMetadataQueryOptions("usda-food").queryKey;
  const foodKey: QueryKey = usdaFood.detail.queryOptions({ id: 123 }).queryKey;
  queryClient.setQueryData(metadataKey, { primary: { entity: "usda-food" } });
  queryClient.setQueryData(foodKey, { foodInfo: { description: "Flour" } });
  const ensureQueryData = vi.spyOn(queryClient, "ensureQueryData");
  const dependencies = { params: { id }, context: { queryClient } };
  return {
    result: loader(dependencies as unknown as Parameters<typeof loader>[0]),
    ensureQueryData,
  };
}

it.each(["123junk", "123.5", "-123", "0", "1e3", "123\n", "9007199254740993"])(
  "rejects malformed USDA ID %s without looking up a different food",
  async (id) => {
    const { result, ensureQueryData } = loadFood(id);
    await expect(result).rejects.toSatisfy(isNotFound);
    expect(ensureQueryData).not.toHaveBeenCalled();
  },
);

it("looks up the exact positive integer ID", async () => {
  const { result, ensureQueryData } = loadFood("123");
  await expect(result).resolves.toEqual({ id: 123, description: "Flour" });
  expect(ensureQueryData).toHaveBeenCalledWith(
    expect.objectContaining({
      queryKey: usdaFood.detail.queryOptions({ id: 123 }).queryKey,
    }),
  );
});
