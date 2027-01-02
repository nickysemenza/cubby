import { testShortcode } from "@cubby/schemas/testing";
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
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { computeDiaryPersonBudget } from "./diary-model";
import { FastLogSheet } from "./fast-log-sheet";

const api = { log: vi.fn(), lookup: vi.fn(), usual: vi.fn() };
const harnesses: { dispose: () => void }[] = [];
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.dispose();
  vi.restoreAllMocks();
});

const ALEX = { id: testShortcode("ledgerParty", "PTY-2AAA"), name: "Alex" };
const SAM = { id: testShortcode("ledgerParty", "PTY-2BBB"), name: "Sam" };
const PRODUCT = testShortcode("product", "PRD-2AAA");
const MEAL = testShortcode("meal", "MEL-2AAA");

function renderLog(
  mode: "barcode" | "recent" | "quick" | "photo",
  both = false,
  data?: unknown,
) {
  const harness = createBrowserTestHarness();
  harnesses.push(harness);
  const client = harness.queryClient;
  client.setDefaultOptions({
    queries: { retry: false, staleTime: Infinity },
    mutations: { retry: false },
  });
  if (mode === "barcode")
    client.setQueryData(entityDetailFor("product").queryKey(PRODUCT), data);
  else
    client.setQueryData(
      diary.recentFoods.queryKey({
        ledgerPartyId: ALEX.id,
        date: "2026-06-15",
      }),
      data ?? { recent: [], frequent: [] },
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
  render(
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
    />,
    { wrapper: harness.wrapper },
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
    const item = {
      key: "usda:123456",
      name: "Synthetic fruit",
      source: {
        sourceKind: "manual",
        name: "Synthetic fruit",
        fdcId: 123456,
        portionDescription: "1 cup",
        nutrients: { kcal: 112, protein: 3.25 },
      },
      amount: { value: 80, unit: "g" },
      amountLoggedBy: ALEX.id,
      isEstimate: true,
      evidence: { name: "Synthetic fruit", localTime: "12:30", grams: 80 },
      timesLogged: 1,
      lastLoggedOn: "2026-06-14",
    };
    const recent = { recent: [item], frequent: [item] };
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

  /** Types into a number field and commits it the way leaving the field does. */
  const typeNumber = (label: string, text: string) => {
    const input = screen.getByLabelText(label);
    fireEvent.change(input, { target: { value: text } });
    fireEvent.blur(input);
  };

  it("sends only the quick macros that were typed, scaled for each member", async () => {
    renderLog("quick", true);
    const save = await screen.findByRole("button", {
      name: "Log quick macros",
    });
    expect(save).toBeDisabled();
    typeNumber("Protein (g)", "12.5");
    typeNumber("Fat (g)", "0");
    typeNumber("Fiber (g)", "3");
    fireEvent.click(screen.getByRole("button", { name: "0.5×" }));
    fireEvent.click(screen.getByRole("button", { name: "Use 50 kcal" }));
    fireEvent.click(save);
    const entry = {
      sourceKind: "manual",
      name: "Quick macros · New lunch",
      amount: null,
      isEstimate: true,
    };
    await waitFor(() => expect(api.log).toHaveBeenCalledOnce());
    expect(api.log.mock.calls[0]?.[0]).toMatchObject({
      date: "2026-06-15",
      mealType: "lunch",
      targetMealId: undefined,
    });
    expect(api.log.mock.calls[0]?.[0].entries).toEqual([
      {
        ...entry,
        ledgerPartyId: ALEX.id,
        nutrients: { kcal: 50, protein: 12.5, fat: 0, fiber: 3 },
      },
      {
        ...entry,
        ledgerPartyId: SAM.id,
        nutrients: { kcal: 25, protein: 6.3, fat: 0, fiber: 1.5 },
      },
    ]);
  });

  it("saves a typed photo item with its scaled macros, name and estimate flag", async () => {
    renderLog("photo");
    fireEvent.change(await screen.findByLabelText("Item 1 name"), {
      target: { value: "Synthetic bowl" },
    });
    typeNumber("kcal", "400");
    typeNumber("Carbs (g)", "30");
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Rough estimate (~)" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add another item" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove item 2" }));
    fireEvent.click(screen.getByRole("button", { name: "0.5×" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Save photo estimate" }),
    );
    await waitFor(() => expect(api.log).toHaveBeenCalledOnce());
    expect(api.log.mock.calls[0]?.[0].entries).toMatchInlineSnapshot(`
      [
        {
          "amount": {
            "unit": "serving",
            "value": 0.5,
          },
          "isEstimate": false,
          "ledgerPartyId": "LPY-3NYG",
          "name": "Synthetic bowl",
          "nutrients": {
            "carbs": 15,
            "kcal": 200,
          },
          "sourceKind": "manual",
        },
      ]
    `);
  });
});
