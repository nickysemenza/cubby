import {
  type LedgerPartyFilters,
  ledgerPartyFiltersSchema,
} from "@cubby/schemas/entities/ledgerParty";
import type { FinancialAccountFilters } from "@cubby/schemas/financial-account";
import type { FinancialTransactionFilters } from "@cubby/schemas/financial-transaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ImageListFilters } from "@cubby/schemas/image";
import {
  type IngredientFilters,
  ingredientFiltersSchema,
} from "@cubby/schemas/ingredient";
import type { MealFilters } from "@cubby/schemas/meal";
import type { ProductFilters } from "@cubby/schemas/product";
import type {
  ExpenseFilters,
  ProjectFilters,
  TaskFilters,
} from "@cubby/schemas/project";
import type { PurchaseFilters } from "@cubby/schemas/purchase";
import { describe, expect, it } from "vite-plus/test";

import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import { financialAccountScaffold } from "~/domains/financial-account/server/repo/financial-account";
import { financialTransactionScaffold } from "~/domains/financial-transaction/server/repo/financial-transaction";
import { imageScaffold } from "~/domains/image/server/repo/image";
import { ingredientScaffold } from "~/domains/ingredient/server/repo/search";
import { ledgerPartyScaffold } from "~/domains/ledger-party/server/repo/ledger-party";
import { locationScaffold } from "~/domains/location/server/repo/crud";
import type { LocationFilters } from "~/domains/location/server/repo/internal-types";
import { mealScaffold } from "~/domains/meal/server/repo/crud";
import { productScaffold } from "~/domains/product/server/repo/crud";
import { projectScaffold } from "~/domains/project/server/repo/lookup";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { recipeScaffold } from "~/domains/recipe/server/repo/crud";
import type { RecipeFilters } from "~/domains/recipe/server/repo/internal-types";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
import { mockWhereDatabase, renderWhereSql } from "~/server/testing/mock-db";

/**
 * Table-driven consolidation of the 14 per-entity `build<Entity>Where` test
 * files (B1). The "no filters -> defined base predicate" case that every one
 * of those files repeated is dropped: `declared-filter-predicates.unit.test.ts`
 * already loops every stored entity with `{}` and asserts every predicate is
 * `undefined`, which is exactly what that case guarded.
 */

describe("financialAccountScaffold.where", () => {
  const where = (filters: FinancialAccountFilters) =>
    Promise.resolve(renderWhereSql(financialAccountScaffold.where(filters)));

  it.each([
    {
      name: "identityKind",
      filters: { identityKind: "cash" as const },
      contains: '"identity"->>',
    },
    {
      name: "sourceAliasPresenceFilter",
      filters: { sourceAliasPresenceFilter: "none" as const },
      contains:
        'NOT COALESCE((jsonb_array_length("FinancialAccount"."sourceAliases") > 0), false)',
    },
  ])("compiles $name from its declaration", async ({ filters, contains }) => {
    expect(await where(filters)).toContain(contains);
  });
});

describe("financialTransactionScaffold.where", () => {
  const where = (filters: FinancialTransactionFilters) =>
    Promise.resolve(
      renderWhereSql(financialTransactionScaffold.where(filters)),
    );

  it("filters purchases through live allocations, not the mirror column", async () => {
    const rendered = await where({
      purchaseId: [parseShortcodeFor("purchase", "PUR-2345")],
    });
    expect(rendered).toContain('"FinancialTransactionAllocation"');
    expect(rendered).not.toContain('"FinancialTransaction"."purchaseId"');
    expect(await where({ purchasePresenceFilter: "none" })).toMatch(
      /NOT EXISTS \(SELECT 1 FROM "FinancialTransaction"/,
    );
  });

  it("resolves account codes inside the query", async () => {
    expect(
      await where({
        accountId: [parseShortcodeFor("financialAccount", "FAC-2345")],
      }),
    ).toMatch(/"accountId" in \(select ref\."id" from "FinancialAccount" ref/i);
  });
});

describe("imageScaffold.where", () => {
  const where = async (filters: ImageListFilters) =>
    renderWhereSql(
      imageScaffold.where(filters, {
        context: await imageScaffold.context(mockWhereDatabase(), {
          filters,
          readIntent: "count",
        }),
      }),
    );

  it("narrows by targetState via a PhotoRunImage EXISTS clause", async () => {
    const sqlText = await where({ targetState: "pending" });
    expect(sqlText).toContain("PhotoRunImage");
    expect(sqlText).toContain('"state"');
  });
});

describe("ledgerPartyScaffold.where", () => {
  // Parsed rather than asserted: the related-view filter trios carry branded
  // shortcodes, and every filter field is optional, so the schema accepts
  // the partial set under test.
  const where = (filters: Partial<LedgerPartyFilters>) =>
    Promise.resolve(
      renderWhereSql(
        ledgerPartyScaffold.where(ledgerPartyFiltersSchema.parse(filters)),
      ),
    );

  it("trims a whitespace-only search to no filter", async () => {
    expect(await where({ search: "   " })).toBe(await where({}));
  });
});

describe("purchaseScaffold.where", () => {
  const where = (filters: PurchaseFilters) =>
    Promise.resolve(renderWhereSql(purchaseScaffold.where(filters)));

  it("resolves vendor codes against live vendors inside the query", async () => {
    expect(
      await where({ vendorId: [parseShortcodeFor("vendor", "VEN-2345")] }),
    ).toMatch(/"vendorId" in \(select ref\."id" from "Vendor" ref/i);
  });

  it("bounds the expense total of priced purchases only", async () => {
    const predicate = await where({ expenseTotalMin: 100 });
    expect(predicate).toMatch(
      /CASE WHEN prs\."expenseCount" > prs\."unpricedExpenseCount" THEN .* END/s,
    );
    expect(predicate).toMatch(/CASE WHEN .* > .* THEN .* END.*>= \$\d+/s);
  });

  it.each([
    {
      name: "orderId",
      filters: { orderId: "A-1" },
      contains: '"orderId" = $1',
    },
    {
      name: "expenseStatus",
      filters: { expenseStatus: "empty" as const },
      contains: '"expenseCount" = 0 THEN',
    },
    {
      name: "documentPresenceFilter",
      filters: { documentPresenceFilter: "none" as const },
      contains: "NOT COALESCE(",
    },
    {
      name: "financialReconciliation",
      filters: { financialReconciliation: "mismatch" as const },
      contains: "::text END = ANY(",
    },
  ])("compiles $name from its declaration", async ({ filters, contains }) => {
    expect(await where(filters)).toContain(contains);
  });

  it("searches order id or label (declared stored)", async () => {
    const rendered = await where({ search: "order" });
    expect(rendered).toContain('"orderId" ilike');
    expect(rendered).toContain('"displayLabel" ilike');
  });
});

describe("locationScaffold.where", () => {
  const where = async (filters: Partial<LocationFilters>) =>
    renderWhereSql(
      locationScaffold.where(filters, {
        context: await locationScaffold.context(mockWhereDatabase(), {
          filters,
          readIntent: "count",
        }),
      }),
    );

  it("includes sub-locations under a parent unless the toggle is off", async () => {
    const parent = parseShortcodeFor("location", "LOC-2345");
    expect(await where({ parentId: [parent] })).toContain("WITH RECURSIVE");
    expect(
      await where({ parentId: [parent], includeSubLocations: false }),
    ).not.toContain("WITH RECURSIVE");
  });

  it.each([
    {
      name: "recount age (never recounted counts)",
      filters: {
        lastBulkInventoryTo: "2026-01-01",
        lastBulkInventoryPresenceFilter: "none",
      } as const,
      contains: 'or (("Location"."lastBulkInventory" is null))',
    },
    {
      name: "direct item count",
      filters: { directItemCountMin: 2 },
      contains: '"InventoryEntry" ie',
    },
    {
      name: "inventory presence",
      filters: { inventoryPresenceFilter: "none" } as const,
      contains: 'NOT COALESCE(("Location"."id" in',
    },
    {
      name: "product presence",
      filters: { productPresenceFilter: "has" } as const,
      contains: '"productId" IN (SELECT ref."id" FROM "Product" ref',
    },
  ])("compiles $name from its declaration", async ({ filters, contains }) => {
    expect(await where(filters)).toContain(contains);
  });

  it("matches name and aliases by element (declared stored text filter)", async () => {
    const rendered = await where({ nameFilter: "attic" });
    expect(rendered).toContain('"name"');
    expect(rendered).toContain('unnest("Location"."aliases")');
  });
});

describe("recipeScaffold.where", () => {
  const where = (filters: RecipeFilters) =>
    Promise.resolve(renderWhereSql(recipeScaffold.where(filters)));

  it("resolves cookbook codes against live cookbooks inside the query", async () => {
    const rendered = await where({
      cookbookId: [parseShortcodeFor("cookbook", "CKB-2345")],
    });
    expect(rendered).toMatch(
      /"cookbookId" in \(select ref\."id" from "Cookbook" ref/i,
    );
    expect(rendered).toMatch(/"?ref"?\."deletedAt" is null/i);
    expect(await where({ sourcePresenceFilter: "none" })).toMatch(
      /"cookbookId" is null or not/i,
    );
  });

  it("drops sub-recipes with subRecipe=false", async () => {
    const rendered = await where({ subRecipe: false });
    expect(rendered).toContain(
      'NOT COALESCE((COALESCE(("Recipe"."id" in (select "RecipeSectionIngredient"."subRecipeId"',
    );
  });

  it("matches name or notes (declared stored text filter)", async () => {
    const rendered = await where({ nameFilter: "soup" });
    expect(rendered).toContain('"name"');
    expect(rendered).toContain('"notes"');
  });
});

describe("productScaffold.where", () => {
  const where = (filters: ProductFilters) =>
    Promise.resolve(renderWhereSql(productScaffold.where(filters)));

  it("reads stored scalar presence filters", async () => {
    expect(await where({ modelPresenceFilter: "has" })).toContain(
      '"model" is not null',
    );
    expect(await where({ notesPresenceFilter: "none" })).toContain(
      '"notes" is null',
    );
  });
});

describe("mealScaffold.where", () => {
  const where = (filters: MealFilters) =>
    Promise.resolve(renderWhereSql(mealScaffold.where(filters)));

  it("recipeCostCoverage=true queries live MealRecipe and Recipe cost coverage", async () => {
    const rendered = await where({ recipeCostCoverage: true });
    expect(rendered).toContain('"MealRecipe"');
    expect(rendered).toContain('"Recipe"');
    expect(rendered).not.toContain('"QualitySnapshot"');
  });
});

describe("project prepareWhere", () => {
  const where = (filters: ProjectFilters) =>
    projectScaffold
      .prepareWhere(mockWhereDatabase(), filters)
      .then(renderWhereSql);

  it("matches project-owned name and notes while inherited locations use their dedicated filter", async () => {
    const rendered = await where({ search: "shed" });
    expect(rendered).toContain('"name"');
    expect(rendered).toContain('"notes"');
    expect(rendered).not.toContain('unnest("Project"."locations")');
  });
});

describe("ingredientScaffold.where", () => {
  // Parsed rather than asserted: the related-view filter trios carry branded
  // shortcodes, and every filter field is optional, so the schema accepts
  // the partial set under test.
  const where = (filters: Partial<IngredientFilters>) =>
    Promise.resolve(
      renderWhereSql(
        ingredientScaffold.where(ingredientFiltersSchema.parse(filters)),
      ),
    );

  it("matches the name or any alias", async () => {
    const rendered = await where({ nameFilter: "scallion" });
    expect(rendered).toContain('"Ingredient"."name" ilike');
    expect(rendered).toContain('unnest("Ingredient"."aliases")');
  });

  it.each([
    {
      name: "productPresenceFilter",
      filters: { productPresenceFilter: "none" as const },
    },
    {
      name: "recipePresenceFilter",
      filters: { recipePresenceFilter: "has" as const },
    },
    {
      name: "ownRecipePresenceFilter",
      filters: { ownRecipePresenceFilter: "has" as const },
    },
    { name: "mappingGap", filters: { mappingGap: true } },
  ])("compiles $name from its declared derived value", async ({ filters }) => {
    const rendered = await where(filters);
    expect(rendered).toContain('"IngredientReadSnapshot"');
    expect(rendered).toMatch(/ELSE \(+"Ingredient"\."id" in \(select/);
  });
});

describe("expenseScaffold.prepareWhere", () => {
  const where = (filters: ExpenseFilters) =>
    expenseScaffold
      .prepareWhere(mockWhereDatabase(), filters)
      .then(renderWhereSql);

  it("ORs several name terms", async () => {
    expect(await where({ search: ["vacuum", "dust extractor"] })).toMatch(
      /\("Expense"\."name" ilike \$\d+\) or \("Expense"\."name" ilike \$\d+\)/,
    );
  });

  // The allocation filters match one share together, so the share
  // relation is read once for the group, not once per filter.
  it("reads the allocation shares once across allocation filters", async () => {
    const rendered = await where({
      trade: "electrical",
      costType: "materials",
    });
    expect(rendered?.match(/row_set\."owner"/g)).toHaveLength(1);
  });

  it.each([
    {
      name: "costSign",
      filters: { costSign: "negative" as const },
      contains: '"costMinor" < 0 THEN',
    },
    {
      name: "disposalPurchasePresenceFilter",
      filters: { disposalPurchasePresenceFilter: "none" as const },
      contains: 'NOT COALESCE(("Expense"."purchaseId" in',
    },
    {
      name: "costPresenceFilter",
      filters: { costPresenceFilter: "none" as const },
      contains: '"costMinor"::numeric / 100) is null',
    },
    {
      name: "productQuantityPresenceFilter",
      filters: { productQuantityPresenceFilter: "has" as const },
      contains: '"Expense"."productQuantity" is not null',
    },
  ])("compiles $name from its declaration", async ({ filters, contains }) => {
    expect(await where(filters)).toContain(contains);
  });

  // Zero is a meaningful bound: `costMax: 0` is the credits-only worklist.
  it("preserves zero as a costMax bound", async () => {
    expect(await where({ costMax: 0 })).toContain(
      '"costMinor"::numeric / 100) <=',
    );
  });
});

describe("task prepareWhere", () => {
  const where = (filters: TaskFilters) =>
    taskScaffold
      .prepareWhere(mockWhereDatabase(), filters)
      .then(renderWhereSql);
  const project = parseShortcodeFor("project", "PRJ-2345");

  it("matches the inherited project, with sub-projects unless the toggle is off", async () => {
    const rendered = await where({ projectId: [project] });
    expect(rendered).toContain('"projectMode"');
    expect(rendered).toContain("WITH RECURSIVE descendants");
    expect(
      await where({ projectId: [project], includeSubProjects: false }),
    ).not.toContain("WITH RECURSIVE descendants");
    expect(
      await where({ projectId: [project], projectIdPresenceFilter: "none" }),
    ).toMatch(/ or \(not exists/i);
  });

  it.each([
    {
      name: "completion",
      filters: { completion: "open" as const },
      contains: "::text END = ANY(",
    },
    {
      name: "topLevelOnly",
      filters: { topLevelOnly: true },
      contains: '"Task"."parentTaskId" is null',
    },
    {
      name: "inherited due date",
      filters: { dueFrom: "2026-01-01" },
      contains: '"dueEndDate"',
    },
  ])("compiles $name from its declaration", async ({ filters, contains }) => {
    expect(await where(filters)).toContain(contains);
  });
});
