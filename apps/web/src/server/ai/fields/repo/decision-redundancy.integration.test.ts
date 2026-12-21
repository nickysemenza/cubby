import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "../fields.fixtures";
import { readDecisionRedundancy } from "./decision-redundancy";

describe("decision coverage", () => {
  const ctx = withTestDb();
  it("counts explicit matches only, excluding inheritance and differing overrides", async () => {
    const parent = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic parent",
      defaultTrade: "other",
    });
    await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic child",
      parentProjectId: parent.id,
      defaultTrade: "other",
    });
    const category = (name: string) =>
      insertFieldsFixture(ctx.db, "spendingCategory", {
        name,
        itemizationExpectation: "unknown",
        productExpectation: "unknown",
      });
    const same = await category("Synthetic supplies");
    const other = await category("Synthetic tools");
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic depot",
      orderEvidence: "online_account",
      itemizationExpectation: "required",
    });
    const purchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
      spendingCategoryId: same.id,
      itemizationExpectation: "required",
    });
    for (const spendingCategoryId of [same.id, other.id, null]) {
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic line",
        purchaseId: purchase.id,
        date: "2026-09-01",
        lineKind: "principal",
        trade: "other",
        costType: "materials",
        cost: 200n,
        spendingCategoryId,
      });
    }
    expect(await readDecisionRedundancy(ctx.db)).toMatchObject({
      "project.defaultTrade": 1,
      "expense.spendingCategoryId": 1,
      "purchase.itemizationExpectation": 1,
      "vendor.itemizationExpectation": 1,
      "financialTransaction.itemizationExpectation": 0,
    });
  });
});
