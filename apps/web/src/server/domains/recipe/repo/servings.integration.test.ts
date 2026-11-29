import { rawRecipeList } from "@cubby/schemas/recipe-raw-read";
import { countLabel } from "@cubby/shared/pluralize";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { recipeTotalsLabel } from "~/server/entity-kernel/repo/detail-display-labels";
import { inheritedResetPreview } from "~/server/generic/field-explanation/repo/inherited-reset-preview";
import {
  createRecipeFixture,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readRecipe, recipeScaffold, updateRecipe } from "./crud";

const ctx = withTestDb();

// The detail screen prints these (`display.detailLabelPath`); no client counts
// the sections or words the totals itself.
it("words a recipe's composition and totals for the detail read", async () => {
  const created = await createRecipeFixture(
    ctx.db,
    makeRecipeInput({ name: "Synthetic composition label" }),
    ctx.actor,
  );
  const read = await readRecipe(ctx.db, created.id);
  const sections = read?.sections ?? [];
  const ingredients = sections.flatMap((section) => section.ingredients);
  const steps = sections.flatMap((section) => section.instructions);
  expect(read?.compositionLabel).toBe(
    [
      countLabel(sections.length, "section"),
      countLabel(ingredients.length, "ingredient"),
      countLabel(steps.length, "step"),
    ].join(" · "),
  );
  // Whatever costing has produced, the label words that same total.
  expect(read?.totalsLabel).toBe(recipeTotalsLabel(read?.totals));
});

// Stored servings must stay nullable: resolving a yield is a read, not an edit.
it("reports live recipe serving fallback without materializing it during reads or reset", async () => {
  const created = await createRecipeFixture(
    ctx.db,
    {
      ...makeRecipeInput({ name: "Synthetic serving resolution" }),
      servings: null,
      yield: { value: 4, unit: "servings" },
    },
    ctx.actor,
  );
  const read = () => readRecipe(ctx.db, created.id);
  expect((await read())?.servings).toBeNull();
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    mode: "inherit",
    storedValue: null,
    value: 4,
    fallbackValue: 4,
    canReset: false,
  });
  const listed = await recipeScaffold.read(ctx.db, {
    filters: { nameFilter: "Synthetic serving resolution" },
    sorts: [],
    pagination: { pageIndex: 0, pageSize: 10 },
  });
  expect(
    listed.data
      .map((row) => rawRecipeList.parse(row))
      .find((row) => row.id === created.id)?.fieldResolutions?.servings,
  ).toMatchObject({ mode: "inherit", value: 4 });
  await updateRecipe(ctx.db, created.entityId, { servings: 2 }, ctx.actor);
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    mode: "explicit",
    storedValue: 2,
    value: 2,
    fallbackValue: 4,
    matchesFallback: false,
    canReset: true,
  });
  await updateRecipe(
    ctx.db,
    created.entityId,
    { yield: { value: 2, unit: "servings" } },
    ctx.actor,
  );
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    mode: "explicit",
    storedValue: 2,
    fallbackValue: 2,
    matchesFallback: true,
  });
  await updateRecipe(ctx.db, created.entityId, { servings: null }, ctx.actor);
  expect((await read())?.servings).toBeNull();
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    mode: "inherit",
    value: 2,
  });
  await updateRecipe(ctx.db, created.entityId, { yield: null }, ctx.actor);
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    mode: "inherit",
    storedValue: null,
    value: null,
    fallbackValue: null,
  });
  await updateRecipe(
    ctx.db,
    created.entityId,
    { yield: { value: 300, unit: "g" } },
    ctx.actor,
  );
  expect((await read())?.fieldResolutions?.servings).toMatchObject({
    value: null,
    fallbackValue: null,
  });
});

it("sorts and previews reset by the yield serving fallback", async () => {
  const create = (name: string, servings: number | null) =>
    createRecipeFixture(
      ctx.db,
      {
        ...makeRecipeInput({ name: `Synthetic serving sort ${name}` }),
        servings,
        yield: { value: 4, unit: "servings" },
      },
      ctx.actor,
    );
  const two = await create("two", 2);
  const yielded = await create("yield", null);
  const six = await create("six", 6);
  const listed = await recipeScaffold.read(ctx.db, {
    filters: { nameFilter: "Synthetic serving sort" },
    sorts: [{ orderBy: "servings", direction: "asc" }],
    pagination: { pageIndex: 0, pageSize: 10 },
  });
  expect(listed.data.map((row) => rawRecipeList.parse(row).id)).toEqual([
    two.id,
    yielded.id,
    six.id,
  ]);
  const preview = await inheritedResetPreview(
    ctx.db,
    "recipe",
    "servings",
    two.entityId,
  );
  expect(preview).toMatchObject({
    decision: { outcome: { kind: "value", value: 4 } },
  });
});
