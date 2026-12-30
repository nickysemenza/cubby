import { foodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { onlineManager } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { UsdaAlternateIdRedirect } from "./usda-alternate-id-redirect";

it("offers retry after an error, reports a successful miss, and replaces the URL on a hit", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  onTestFinished(harness.dispose);
  const navigate = vi
    .spyOn(harness.router, "navigate")
    .mockResolvedValue(undefined);
  const responses = [
    {
      ok: false as const,
      error: {
        message: "Synthetic lookup unavailable",
        code: "INTERNAL_SERVER_ERROR" as const,
        reason: "UNKNOWN_ERROR" as const,
      },
    },
    { ok: true as const, data: null },
    {
      ok: true as const,
      data: foodSummaryWithLinkedProducts.parse({
        fdc_id: 123,
        description: "Synthetic USDA food",
        brandedFoodInfo: null,
        foodInfo: {
          data_type: "sr_legacy_food",
          description: "Synthetic USDA food",
        },
        legacyFoodInfo: { ndb_number: 54321 },
        nutritionInfo: { nutrientSummary: [], nutrientsPer100: {} },
        portionInfoRaw: [],
        inferredUnitMappings: [],
        linkedProducts: [],
      }),
    },
  ];
  let calls = 0;
  const restore = overrideOperationDispatch(async (operation) => {
    if (operation === "usda-food.alternateId") {
      const next = responses[calls++];
      if (!next) throw new Error("Unexpected extra usda-food.alternateId call");
      return next;
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  onTestFinished(restore);

  const fixture = (ndbNumber: number) => (
    <UsdaAlternateIdRedirect
      alternateId={{ kind: "ndb", ndb_number: ndbNumber }}
      label="Synthetic food"
      notFoundDescription="No matching fixture."
    />
  );
  const { rerender } = render(fixture(12345), { wrapper: harness.wrapper });
  expect(
    await screen.findByRole("heading", { name: "USDA food lookup failed" }),
  ).toBeTruthy();
  expect(screen.queryByText("Synthetic food not found")).toBeNull();
  expect(navigate).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(
    await screen.findByRole("heading", { name: "USDA food not found" }),
  ).toBeTruthy();
  expect(calls).toBe(2);

  rerender(fixture(54321));
  await waitFor(() =>
    expect(navigate).toHaveBeenCalledWith({
      to: "/usda/$id",
      params: { id: "123" },
      replace: true,
    }),
  );
});

it("keeps an offline lookup with no response in the pending state", ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  onTestFinished(harness.dispose);
  onlineManager.setOnline(false);
  onTestFinished(() => onlineManager.setOnline(true));

  render(
    <UsdaAlternateIdRedirect
      alternateId={{ kind: "upc", gtin_upc: "012345678905" }}
      label="Synthetic UPC"
      notFoundDescription="No matching fixture."
    />,
    { wrapper: harness.wrapper },
  );
  expect(
    screen.getByRole("heading", { name: "Looking up USDA food" }),
  ).toBeTruthy();
  expect(screen.queryByText("Synthetic UPC not found")).toBeNull();
});
