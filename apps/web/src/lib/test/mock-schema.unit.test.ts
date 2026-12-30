import { settledMoney } from "@cubby/schemas/money";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { mock } from "./mock-schema";

it("produces valid settled amounts when cent precision fits the numeric interval", () => {
  expect(mock(z.array(settledMoney).length(4), { seed: 17 })).toHaveLength(4);
});

it("preserves narrow numeric ranges that contain no whole cent", () => {
  const value = mock(z.number().gt(0.001).lt(0.002), { seed: 17 });
  expect(value).toBeGreaterThan(0.001);
  expect(value).toBeLessThan(0.002);
});
