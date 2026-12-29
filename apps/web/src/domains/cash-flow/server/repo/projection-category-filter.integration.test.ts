import { cashFlowProjectionInput } from "@cubby/schemas/cash-flow";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";

import { cashFlowProjection } from "./projection";

const ctx = withTestDb();

it("uses the same recorded baseline for an empty category filter and no filter", async () => {
  const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
    name: "Synthetic category",
  });
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Synthetic baseline expense",
    cost: nullableWholeCentToMinor(120),
    date: "2026-09-01",
    lineKind: "principal",
    costType: "materials",
    trade: "other",
    future: false,
    spendingCategoryId: category.id,
  });
  const input = cashFlowProjectionInput.parse({ horizonMonths: 6 });
  const noFilter = await cashFlowProjection(ctx.db, input, "2026-10-17");
  const emptyFilter = await cashFlowProjection(
    ctx.db,
    { ...input, categoryIds: [] },
    "2026-10-17",
  );
  expect(noFilter.totals.baselineMonthly).toBe(10);
  expect(emptyFilter).toEqual(noFilter);
});
