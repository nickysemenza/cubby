import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { computeDiaryPersonBudget } from "./diary-model";
import { FastLogSheet } from "./fast-log-sheet";

const api = vi.hoisted(() => ({
  log: vi.fn(),
  lookup: vi.fn(),
  recent: vi.fn(),
  usual: vi.fn(),
  product: vi.fn(),
}));

vi.mock("~/integrations/tanstack-query/generated/domains/diary.gen", () => ({
  diary: {
    log: {
      mutationOptions: () => ({
        mutationFn: (input: unknown) => api.log(input),
      }),
    },
    suggestions: {
      queryOptions: (input: unknown) => ({
        queryKey: ["suggestions", input],
        queryFn: async () => ({
          foods: [],
          recipeSuggestions: [],
          combinations: [],
        }),
      }),
    },
    usualAmounts: {
      id: "diary.usualAmounts",
      queryKey: (input: unknown) => ["usual", input],
      call: api.usual,
    },
  },
}));
vi.mock("~/integrations/tanstack-query/generated/domains/meal.gen", () => ({
  meal: {
    getByDateRange: {
      queryOptions: () => ({ queryKey: ["recent"], queryFn: api.recent }),
    },
    saveFoods: {
      mutationOptions: () => ({
        mutationFn: (input: unknown) => api.log(input),
      }),
    },
  },
}));
vi.mock("~/integrations/tanstack-query/generated/domains/product.gen", () => ({
  product: {
    lookupUpc: { call: api.lookup },
    findOrCreateByUPC: { mutationOptions: () => ({ mutationFn: vi.fn() }) },
  },
}));
vi.mock("~/entity/entity-detail", () => ({
  entityDetailFor: (kind: string) => ({
    queryOptions: (id: string, options: { enabled: boolean }) => ({
      queryKey: ["details", kind, id],
      queryFn: api.product,
      ...options,
    }),
  }),
}));
vi.mock("~/entity/entity-list", () => ({
  entityListFor: (kind: string) => ({
    selectedListQueryPlan: () => ({
      queryKey: ["list", kind],
      execute: async () => ({ items: [] }),
    }),
  }),
}));
vi.mock("~/entity/picker/entity-reference-picker", () => ({
  EntityReferencePicker: () => null,
}));

const ALEX = { id: testShortcode("ledgerParty", "PTY-2AAA"), name: "Alex" };
const SAM = { id: testShortcode("ledgerParty", "PTY-2BBB"), name: "Sam" };
const PRODUCT = testShortcode("product", "PRD-2AAA");
const MEAL = testShortcode("meal", "MEL-2AAA");

function renderLog(mode: "barcode" | "recent", both = false) {
  const client = new QueryClient();
  const routeTree = createRootRoute({
    component: () => (
      <FastLogSheet
        open
        date="2026-06-15"
        initialMode={mode}
        initialMealType="lunch"
        initialWho={both ? "both" : ALEX.id}
        dayMeals={[]}
        budgets={(both ? [ALEX, SAM] : [ALEX]).map((eater) =>
          computeDiaryPersonBudget(null, eater, undefined),
        )}
        onClose={vi.fn()}
        onOpenBalancer={vi.fn()}
      />
    ),
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  vi.resetAllMocks();
  api.log.mockResolvedValue({ mealId: MEAL });
  api.recent.mockResolvedValue([]);
});

describe("Quick Log food entry", () => {
  it("logs a barcode match with each member's confirmed or edited amount", async () => {
    api.lookup.mockResolvedValue({
      upc: "0012345678905",
      localProduct: { id: PRODUCT, name: "Synthetic cereal" },
    });
    const missing = { result: { kind: "missing" } };
    api.product.mockResolvedValue({
      id: PRODUCT,
      fields: { food: missing, price: missing, brandName: missing },
      unitMappings: [
        { a: { value: 1, unit: "package" }, b: { value: 200, unit: "g" } },
      ],
      labelNutrition: null,
    });
    api.usual.mockResolvedValue({
      amounts: [
        {
          ledgerPartyId: ALEX.id,
          lastConfirmedAmount: { value: 40, unit: "g" },
        },
        {
          ledgerPartyId: SAM.id,
          lastConfirmedAmount: { value: 70, unit: "g" },
        },
      ],
    });
    const client = renderLog("barcode", true);

    fireEvent.change(await screen.findByLabelText("UPC / EAN barcode"), {
      target: { value: "0012345678905" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Look up" }));
    const [alex, sam] = await screen.findAllByRole("textbox", {
      name: "Amount",
    });
    expect(alex).toHaveValue("40");
    expect(sam).toHaveValue("70");

    fireEvent.change(alex!, { target: { value: "52" } });
    await act(() =>
      client.setQueriesData(
        { queryKey: ["usual"] },
        {
          amounts: [
            {
              ledgerPartyId: ALEX.id,
              lastConfirmedAmount: { value: 55, unit: "g" },
            },
            {
              ledgerPartyId: SAM.id,
              lastConfirmedAmount: { value: 75, unit: "g" },
            },
          ],
        },
      ),
    );
    await waitFor(() => expect(sam).toHaveValue("75"));
    expect(alex).toHaveValue("52");
    fireEvent.click(
      screen.getByRole("button", { name: "Log scanned food for both" }),
    );
    await waitFor(() =>
      expect(api.log).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            expect.objectContaining({
              ledgerPartyId: ALEX.id,
              productId: PRODUCT,
              amount: { value: 52, unit: "g" },
            }),
            expect.objectContaining({
              ledgerPartyId: SAM.id,
              productId: PRODUCT,
              amount: { value: 75, unit: "g" },
            }),
          ],
        }),
      ),
    );
  });

  it("repeats edited USDA nutrients at the entered amount without carrying over intake evidence", async () => {
    api.recent.mockResolvedValue([
      {
        id: MEAL,
        date: "2026-06-14",
        recipes: [],
        foodEntries: [
          {
            sourceKind: "manual",
            ledgerPartyId: ALEX.id,
            name: "Synthetic fruit",
            amount: { value: 80, unit: "g" },
            nutrients: { kcal: 112, protein: 3.25 },
            usda: { fdcId: 123456 },
            isEstimate: true,
            evidence: {
              name: "Synthetic fruit",
              localTime: "12:30",
              grams: 80,
            },
            intakeIntent: "logged",
          },
        ],
      },
    ]);
    renderLog("recent");

    fireEvent.click(await screen.findByRole("button", { name: "Repeat" }));
    fireEvent.change(screen.getByLabelText(/Amount/), {
      target: { value: "120" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Log repeat" }));
    await waitFor(() =>
      expect(api.log).toHaveBeenCalledWith(
        expect.objectContaining({
          entries: [
            {
              sourceKind: "manual",
              ledgerPartyId: ALEX.id,
              name: "Synthetic fruit",
              fdcId: 123456,
              amount: { value: 120, unit: "g" },
              nutrients: { kcal: 168, protein: 4.875 },
              isEstimate: true,
              evidence: { name: "Synthetic fruit" },
            },
          ],
        }),
      ),
    );
  });
});
