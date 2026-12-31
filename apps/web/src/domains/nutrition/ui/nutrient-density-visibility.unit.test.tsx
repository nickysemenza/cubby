import { buildNutrients } from "@cubby/schemas/usda-food";
import { render, screen, waitFor } from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { NutrientDensityStats } from "./nutrient-density-stats";

it("renders no empty stats row and requests a product image only for a visible mapping nudge", async ({
  onTestFinished,
}) => {
  const harness = createBrowserTestHarness();
  onTestFinished(harness.dispose);
  const requested: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entityMedia.displayImages") {
      requested.push(input);
      return { ok: true, data: {} };
    }
    throw new Error(`Unexpected operation ${operation}`);
  });
  onTestFinished(restore);

  const product = { id: "PRD-AAA2", name: "Sample product" };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
  const { container, rerender } = render(
    <NutrientDensityStats
      nutrients={buildNutrients({ kcal: 100 })}
      price={4}
      costPer100Basis={null}
      mappingProduct={product}
    />,
    { wrapper: harness.wrapper },
  );
  expect(container).toBeEmptyDOMElement();
  await flush();
  expect(requested).toEqual([]);

  rerender(
    <NutrientDensityStats
      nutrients={buildNutrients({ protein: 4 })}
      price={4}
      costPer100Basis={null}
      mappingProduct={product}
      canSeeStoredMappings={false}
    />,
  );
  expect(container).toBeEmptyDOMElement();
  await flush();
  expect(requested).toEqual([]);

  rerender(
    <NutrientDensityStats
      nutrients={buildNutrients({ protein: 4 })}
      price={0}
      costPer100Basis={null}
      mappingProduct={product}
      basis="ml"
    />,
  );
  expect(screen.getByText(/Confirm millilitres per package/u)).toBeVisible();
  await waitFor(() =>
    expect(requested).toEqual([
      { refs: [{ entityKind: "product", entityId: product.id }] },
    ]),
  );

  rerender(
    <NutrientDensityStats
      nutrients={buildNutrients({ protein: 0 })}
      price={4}
      costPer100Basis={null}
      mappingProduct={{ id: "PRD-AAA3", name: "Zero-protein product" }}
    />,
  );
  expect(screen.getByText(/Zero protein/u)).toBeVisible();
  await flush();
  expect(requested).toHaveLength(1);
});
