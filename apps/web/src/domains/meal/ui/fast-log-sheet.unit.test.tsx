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
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { entityDetailFor } from "~/entity/entity-detail";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";

import { computeDiaryPersonBudget } from "./diary-model";
import { FastLogSheet } from "./fast-log-sheet";

const api = { log: vi.fn(), lookup: vi.fn(), usual: vi.fn() };
afterEach(() => {
  vi.restoreAllMocks();
});

const ALEX = { id: testShortcode("ledgerParty", "PTY-2AAA"), name: "Alex" };
const SAM = { id: testShortcode("ledgerParty", "PTY-2BBB"), name: "Sam" };
const PRODUCT = testShortcode("product", "PRD-2AAA");
const MEAL = testShortcode("meal", "MEL-2AAA");

function renderLog(mode: "barcode" | "recent", both = false, data: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  if (mode === "barcode")
    client.setQueryData(entityDetailFor("product").queryKey(PRODUCT), data);
  else
    client.setQueryData(
      meal.getByDateRange.queryKey({ from: "2026-05-25", to: "2026-06-15" }),
      data,
    );
  for (const eater of [ALEX, SAM])
    client.setQueryData(
      diary.suggestions.queryKey({
        ledgerPartyId: eater.id,
        mealType: "lunch",
        date: "2026-06-15",
      }),
      { foods: [], recipeSuggestions: [], combinations: [] },
    );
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
  vi.spyOn(product.lookupUpc, "call").mockImplementation(api.lookup);
  vi.spyOn(diary.usualAmounts, "call").mockImplementation(api.usual);
  vi.spyOn(diary.log, "mutationOptions").mockReturnValue({
    mutationFn: (input) => api.log(input),
  });
});

describe("Quick Log food entry", () => {
  it("logs a barcode match with each member's confirmed or edited amount", async () => {
    api.lookup.mockResolvedValue({
      upc: "0012345678905",
      localProduct: { id: PRODUCT, name: "Synthetic cereal" },
    });
    const missing = { result: { kind: "missing" } };
    const record = {
      id: PRODUCT,
      fields: { food: missing, price: missing, brandName: missing },
      unitMappings: [
        { a: { value: 1, unit: "package" }, b: { value: 200, unit: "g" } },
      ],
      labelNutrition: null,
    };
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
    const client = renderLog("barcode", true, record);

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
        { queryKey: ["operation", diary.usualAmounts.id] },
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
    const recent = [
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
    ];
    renderLog("recent", false, recent);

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
