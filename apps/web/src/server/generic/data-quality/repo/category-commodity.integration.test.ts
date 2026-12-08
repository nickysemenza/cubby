import type { ProductCategoryShortcode } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { setCfEnv } from "~/server/cf-env";
import {
  createProductCategory,
  readProductCategory,
  updateProductCategory,
} from "~/server/domains/product-category/repo/product-category";
import {
  DERIVED_SNAPSHOT_KEY,
  DERIVED_SNAPSHOT_PASS,
} from "~/server/generic/derived/repo/snapshot-state";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { loadDataQualities } from "./hydrate";

// Failure modes: a commodity category leaves its own or a descendant
// category's Products charged brand research; a child's explicit
// opt-out is ignored; a category flag write never wakes the snapshot Pass.
describe("commodity Product Categories", () => {
  const ctx = withTestDb();
  let machinery: HouseholdMachineryFake;
  beforeEach(() => {
    machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
  });
  afterEach(() => {
    setCfEnv(undefined);
  });

  const createCategory = (
    name: string,
    parentId: ProductCategoryShortcode | null,
  ) =>
    createProductCategory(
      ctx.db,
      {
        spendingCategoryId: null,
        spendingCategoryMode: "inherit",
        name,
        aliases: [],
        description: null,
        parentId,
        sortOrder: 0,
        feature: null,
      },
      ctx.actor,
    );

  it("waives catalog research for Products at or below a commodity category", async () => {
    const root = await createCategory("Synthetic loose produce", null);
    const child = await createCategory("Synthetic loose herbs", root.output.id);
    // Stock tracking makes catalog research apply to an unbranded Product.
    const product = (name: string, categoryId: ProductCategoryShortcode) =>
      createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name, categoryId, stockTracked: true }),
        ctx.actor,
      );
    const rootItem = await product("Synthetic loose onions", root.output.id);
    const childItem = await product("Synthetic basil bunch", child.output.id);
    const gaps = async () => {
      const qualities = await loadDataQualities(
        ctx.db,
        "product",
        [rootItem.entityId, childItem.entityId],
        "stored",
      );
      return [rootItem, childItem].map((item) =>
        qualities.get(item.entityId)!.gaps.map((gap) => gap.check),
      );
    };

    await drainStoredDerived(ctx.db);
    for (const checks of await gaps())
      expect(checks).toContain("product_brand");

    // The category write alone schedules the derived snapshot Pass.
    machinery.passes.clear();
    await updateProductCategory(
      ctx.db,
      root.output.id,
      { commodity: true },
      ctx.actor,
    );
    expect(
      machinery.passes.has(
        `${DERIVED_SNAPSHOT_PASS}\u0000${DERIVED_SNAPSHOT_KEY}`,
      ),
    ).toBe(true);
    expect(
      (await readProductCategory(ctx.db, child.output.id))?.fieldResolutions
        ?.commodity,
    ).toMatchObject({
      mode: "inherit",
      value: true,
      sourceEntity: { entityKind: "productCategory", entityId: root.output.id },
    });

    await drainStoredDerived(ctx.db);
    for (const checks of await gaps())
      expect(checks).not.toContain("product_brand");

    // An explicit false keeps a child out of its commodity parent.
    await updateProductCategory(
      ctx.db,
      child.output.id,
      { commodity: false },
      ctx.actor,
    );
    await drainStoredDerived(ctx.db);
    const [rootChecks, childChecks] = await gaps();
    expect(rootChecks).not.toContain("product_brand");
    expect(childChecks).toContain("product_brand");
  });
});
