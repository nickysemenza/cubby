import { describe, expect, it } from "vite-plus/test";

import {
  PLOT_FORMULA_STARTER_BY_ID,
  decodeStarterUrlState,
  encodeStarterUrlState,
} from "./plot-formula-starters";

describe("starter formula overrides in URLs", () => {
  const starterId = "money-refund-rate";

  it("keeps a deliberate clear on a formula starter", () => {
    const { params } = encodeStarterUrlState({ starterId, formulas: [] });
    expect(params.starter).toBe(starterId);
    expect(params.formula).toBeDefined();
    expect(decodeStarterUrlState({ ...params })).toMatchObject({
      ok: true,
      state: { starterId, formulas: [] },
    });
  });

  it("inherits omitted formulas and keeps redundant overrides implicit", () => {
    const starter = PLOT_FORMULA_STARTER_BY_ID.get(starterId)!;
    expect(starter.formulas.length).toBeGreaterThan(0);

    for (const formulas of [undefined, starter.formulas]) {
      const { params } = encodeStarterUrlState({ starterId, formulas });
      expect(params.formula).toBeUndefined();
      expect(decodeStarterUrlState({ ...params }).state.formulas).toEqual(
        starter.formulas,
      );
    }
    expect(
      encodeStarterUrlState({ formulas: [] }).params.formula,
    ).toBeUndefined();
  });
});
