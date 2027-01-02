import { describe, expect, it } from "vite-plus/test";

import { expenseFieldResolutions } from "./expense-field-resolution";

const purchase = {
  entityKind: "purchase" as const,
  entityId: "PUR",
  name: null,
};
const layers = (stored: string | null, value: string | null) => ({
  stored,
  value,
  fallback: value,
});
const resolve = (
  facts: Partial<Parameters<typeof expenseFieldResolutions>[0]>,
) =>
  expenseFieldResolutions({
    line: { lineKind: "principal" },
    purchase,
    project: { ...layers(null, "PRJ"), name: "Project", fromPurchase: true },
    outing: { ...layers(null, null), name: null },
    trade: { ...layers(null, "building"), fromPurchase: false },
    ...facts,
  });

describe("expenseFieldResolutions", () => {
  it("names the record each inherited value came from", () => {
    expect(resolve({})).toMatchObject({
      projectId: { mode: "inherit", sourceEntity: purchase },
      trade: { mode: "inherit", sourceEntity: { entityId: "PRJ" } },
    });
  });

  it("never picks one of several shared values for an adjustment", () => {
    const share = (trade: string) => ({
      basis: "positive",
      trades: [trade],
      costTypes: ["materials"],
    });
    expect(
      resolve({
        line: { lineKind: "tax", costType: "services" },
        shares: {
          projects: ["PRJ"],
          lines: [share("building"), share("plumbing")],
        },
      }),
    ).toMatchObject({
      trade: { mode: "allocated", value: null, emptyReason: "mixed" },
      costType: { value: "materials", storedValue: "services" },
    });
  });

  it("offers no reset that would leave a required trade empty", () => {
    const trade = { stored: "building", value: "building", fallback: null };
    expect(
      resolve({ trade: { ...trade, fromPurchase: false } }).trade,
    ).toMatchObject({ mode: "explicit", canReset: false });
  });

  it("reports mode none for an unset saved principal trade with no source", () => {
    const unset = { ...layers(null, null), fromPurchase: false };
    expect(
      resolve({
        purchase: null,
        project: { ...layers(null, null), name: null, fromPurchase: false },
        trade: unset,
        shares: { projects: [], lines: [] },
      }).trade,
    ).toMatchObject({ mode: "none", value: null, sourceEntity: null });
    expect(
      resolve({
        purchase: null,
        project: { ...layers(null, null), name: null, fromPurchase: false },
        trade: unset,
      }).trade,
    ).toMatchObject({ mode: "inherit", value: null, sourceEntity: null });
  });
});
