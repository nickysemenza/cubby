import {
  type RecipeCreateInput,
  type RecipeUpdateInput,
} from "@cubby/schemas/entities/recipe";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  cookbookShortcode,
  ingredientShortcode,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import type { ImportRecipe } from "@cubby/schemas/import-recipe";
import type {
  RecipeIngredientInput,
  RecipeLineOptionInput,
  recipeInstructionInput,
  recipeSectionInput,
} from "@cubby/schemas/recipe";
import { match, P } from "ts-pattern";
import type { z } from "zod";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { normalizeImportRecipe } from "~/lib/import-recipe-normalizer";
import {
  getOptionalIngredientId,
  getOptionalRecipeId,
} from "~/ui/forms/form-fields";
import { buildUpdateObject } from "~/ui/forms/form-utils";

import {
  haveIngredientsChanged,
  haveInstructionsChanged,
  normalizeAmounts,
} from "./recipe-form-utils";
import type { IngItem, IngOptionDraft, RecipeFormValues } from "./types";

type RecipeImageChanges = Pick<RecipeCreateInput, "pendingImageIds"> &
  Pick<RecipeUpdateInput["data"], "removeImageIds">;

const blankAmount = { value: null, unit: "" };

const cookbookIdOf = (recipe: RecipeOut) => {
  const effectiveRecipeSource = fieldValueOf(recipe.fields.source);
  return effectiveRecipeSource?.type === "book"
    ? effectiveRecipeSource.cookbookId
    : null;
};

const ingredientProvenanceFromRecipe = (
  ing: RecipeOut["sections"][number]["ingredients"][number],
) => ({
  options: (ing.options ?? []).map((opt): IngOptionDraft =>
    opt.type === "ingredient"
      ? {
          id: opt.id,
          type: "ingredient",
          ingredientId: opt.ingredient.id,
          name: opt.ingredient.name,
          amounts: opt.amounts,
          quantity: opt.quantity ?? null,
          modifier: opt.modifier ?? null,
        }
      : {
          id: opt.id,
          type: "recipe",
          recipeId: opt.recipe.id,
          name: opt.recipe.name,
          amounts: opt.amounts,
          quantity: opt.quantity ?? null,
          modifier: opt.modifier ?? null,
        },
  ),
  rawLine: ing.rawLine ?? null,
  modifier: ing.modifier ?? null,
  parserVersion: ing.parserVersion ?? null,
  optional: ing.optional ?? false,
  usage: ing.usage ?? null,
  form: ing.form ?? null,
  densityQualifier: ing.densityQualifier ?? null,
  itemsRelation: ing.itemsRelation ?? null,
  quantity: ing.quantity ?? null,
  parseQuality: ing.parseQuality ?? null,
  retainedFraction: ing.retainedFraction ?? null,
});

const mapOptionToApi = (opt: IngOptionDraft): RecipeLineOptionInput => {
  const amounts = opt.amounts ? normalizeAmounts(opt.amounts) : undefined;
  const normalizedModifier =
    opt.modifier === undefined ? undefined : opt.modifier?.trim() || null;
  const shared = {
    ...(opt.id ? { id: opt.id } : {}),
    ...(amounts && amounts.length > 0 ? { amounts } : {}),
    ...(opt.quantity !== undefined ? { quantity: opt.quantity } : {}),
    ...(normalizedModifier !== undefined
      ? { modifier: normalizedModifier }
      : {}),
  };
  return opt.type === "ingredient"
    ? {
        type: "ingredient",
        ingredientId: ingredientShortcode.parse(opt.ingredientId),
        ...shared,
      }
    : {
        type: "recipe",
        recipeId: recipeShortcode.parse(opt.recipeId),
        ...shared,
      };
};

const ingredientProvenanceToApi = (ing: IngItem) => {
  const options =
    ing.options !== undefined ? ing.options.map(mapOptionToApi) : undefined;
  const hasV2Metadata =
    ing.parserVersion != null ||
    ing.quantity != null ||
    ing.parseQuality != null;
  if (hasV2Metadata) {
    return {
      rawLine: ing.rawLine ?? undefined,
      modifier: ing.modifier ?? null,
      parserVersion: ing.parserVersion ?? null,
      optional: ing.optional ?? false,
      usage: ing.usage ?? null,
      form: ing.form ?? null,
      densityQualifier: ing.densityQualifier ?? null,
      itemsRelation: ing.itemsRelation ?? null,
      options: options ?? [],
      quantity: ing.quantity ?? null,
      parseQuality: ing.parseQuality ?? null,
      ...(ing.retainedFraction !== undefined
        ? { retainedFraction: ing.retainedFraction }
        : {}),
    };
  }
  return {
    rawLine: ing.rawLine ?? undefined,
    modifier: ing.modifier ?? undefined,
    ...(ing.optional !== undefined ? { optional: ing.optional } : {}),
    ...(ing.usage != null ? { usage: ing.usage } : {}),
    ...(ing.form != null ? { form: ing.form } : {}),
    ...(ing.densityQualifier != null
      ? { densityQualifier: ing.densityQualifier }
      : {}),
    ...(ing.itemsRelation != null ? { itemsRelation: ing.itemsRelation } : {}),
    ...(ing.retainedFraction !== undefined
      ? { retainedFraction: ing.retainedFraction }
      : {}),
    ...(options !== undefined ? { options } : {}),
  };
};

export const recipeToFormValues = (
  recipe: RecipeOut | undefined,
  initialName?: string,
  initialUrl?: string,
): RecipeFormValues => {
  const servingAssignment = recipe?.fields.servings.current.assignment;
  const effectiveRecipeTags = recipe ? fieldValueOf(recipe.fields.tags) : null;
  return {
    name: recipe ? recipe.name : (initialName ?? ""),
    cookbookId: recipe ? cookbookIdOf(recipe) : null,
    defaultSubstituteIngredient: recipe?.defaultSubstituteIngredientId
      ? {
          id: recipe.defaultSubstituteIngredientId,
          name:
            recipe.defaultSubstituteIngredientName ??
            recipe.defaultSubstituteIngredientId,
        }
      : null,
    meta: recipe ? recipe.meta : initialUrl ? { url: initialUrl } : null,
    yield: recipe?.yield ?? null,
    servings:
      servingAssignment?.kind === "value" ? servingAssignment.value : null,
    tags: effectiveRecipeTags ?? [],
    notes: recipe?.notes ?? null,
    sections: recipe
      ? recipe.sections.map((section) => ({
          id: section.id,
          name: section.name,
          ingredients: section.ingredients.map((ing): IngItem =>
            match(ing)
              .with({ type: "ingredient" }, (ing) => ({
                id: ing.id,
                type: "ingredient" as const,
                ingredient: {
                  id: ing.ingredient.id,
                  name: ing.ingredient.name,
                },
                recipe: null,
                amounts: ing.amounts.length > 0 ? ing.amounts : [blankAmount],
                ...ingredientProvenanceFromRecipe(ing),
                aliases: ing.ingredient.aliases ?? [],
              }))
              .with({ type: "recipe" }, (ing) => ({
                id: ing.id,
                type: "recipe" as const,
                ingredient: null,
                recipe: {
                  id: ing.recipe.id,
                  name: ing.recipe.name,
                },
                amounts: ing.amounts.length > 0 ? ing.amounts : [blankAmount],
                ...ingredientProvenanceFromRecipe(ing),
              }))
              .exhaustive(),
          ),
          instructions: section.instructions,
        }))
      : [
          {
            name: null,
            ingredients: [],
            instructions: [],
          },
        ],
  };
};

const mapIngredientToApiFormat = (ing: IngItem): RecipeIngredientInput =>
  match(ing)
    .with({ type: "ingredient", ingredient: P.nonNullable }, (ing) => ({
      type: "ingredient" as const,
      ingredientId: getOptionalIngredientId(ing.ingredient)!,
      recipeId: null,
      amounts: normalizeAmounts(ing.amounts),
      id: ing.id,
      ...ingredientProvenanceToApi(ing),
    }))
    .with({ type: "recipe", recipe: P.nonNullable }, (ing) => ({
      type: "recipe" as const,
      recipeId: getOptionalRecipeId(ing.recipe)!,
      ingredientId: null,
      amounts: normalizeAmounts(ing.amounts),
      id: ing.id,
      ...ingredientProvenanceToApi(ing),
    }))
    // type says ingredient/recipe but the nested data isn't filled yet.
    .otherwise((ing) => {
      throw new Error(
        `Invalid ingredient type or missing data: ${JSON.stringify(ing)}`,
      );
    });

const mapSectionToApiFormat = (
  section: RecipeFormValues["sections"][number],
): z.infer<typeof recipeSectionInput> => {
  const ingredients = section.ingredients.map(mapIngredientToApiFormat);
  return {
    name: section.name,
    ingredients: ingredients.length > 0 ? ingredients : undefined,
    instructions:
      section.instructions.length > 0 ? section.instructions : undefined,
  };
};

export const importRecipeToFormPatch = (
  result: ImportRecipe,
  current: Pick<RecipeFormValues, "name" | "meta" | "notes">,
) => {
  const normalized = normalizeImportRecipe(result);
  const currentUrl = current.meta?.url?.trim() || null;
  const url = normalized.meta?.url ?? currentUrl;
  const times = normalized.meta?.times ?? null;
  const hasTimes =
    times !== null && Object.values(times).some((value) => value != null);
  const equipment = normalized.meta?.equipment ?? null;
  const page = normalized.meta?.page ?? null;

  return {
    name: current.name ? current.name : normalized.name,
    meta:
      url || hasTimes || equipment || page
        ? {
            url,
            times: hasTimes ? times : null,
            equipment,
            page,
          }
        : null,
    servings: normalized.servings,
    yield: normalized.yield ? { ...normalized.yield } : null,
    notes: !current.notes?.trim() ? normalized.notes : current.notes,
    sections: normalized.sections,
  };
};

/** A filled yield, carrying its parser metadata; an emptied range end is absent, never `null`. */
const normalizeYield = (draft: RecipeFormValues["yield"]) => {
  if (draft?.value == null || !draft.unit) return null;
  const { upperValue, ...rest } = draft;
  return {
    ...rest,
    value: draft.value,
    unit: draft.unit,
    ...(upperValue == null ? {} : { upperValue }),
  };
};

const normalizeRecipeFormBasics = (values: RecipeFormValues) => ({
  yield: normalizeYield(values.yield),
  // Preserve every non-url meta field the form doesn't edit. Reconstructing
  // `{ url }` here dropped times/equipment/page, which then got written back as
  // nulls by the update path — see the comment on `recipeMetaDraft`.
  meta:
    values.meta?.url ||
    values.meta?.times ||
    values.meta?.equipment ||
    values.meta?.page
      ? {
          ...values.meta,
          url: values.meta.url ?? null,
        }
      : null,
  notes: values.notes?.trim() ? values.notes : null,
});

export const recipeFormValuesToCreateInput = (
  values: RecipeFormValues,
  imageChanges: RecipeImageChanges,
): RecipeCreateInput => {
  const normalized = normalizeRecipeFormBasics(values);
  return {
    name: values.name,
    meta: normalized.meta,
    yield: normalized.yield,
    servings: values.servings,
    tags: values.tags,
    notes: normalized.notes,
    ...(values.defaultSubstituteIngredient?.id
      ? {
          defaultSubstituteIngredientId: ingredientShortcode.parse(
            values.defaultSubstituteIngredient.id,
          ),
        }
      : {}),
    sections: values.sections.map(mapSectionToApiFormat),
    ...imageChanges,
  };
};

export const recipeFormValuesToUpdateInput = (
  values: RecipeFormValues,
  recipe: RecipeOut,
  imageChanges: RecipeImageChanges,
  hasImageChanges: boolean,
): RecipeUpdateInput | null => {
  const normalized = normalizeRecipeFormBasics(values);
  const basicUpdates = buildUpdateObject(
    {
      name: recipe.name,
      meta: recipe.meta,
      yield: recipe.yield,
      notes: recipe.notes,
      servings:
        recipe.fields.servings.current.assignment?.kind === "value"
          ? recipe.fields.servings.current.assignment.value
          : null,
      tags: fieldValueOf(recipe.fields.tags) ?? [],
    },
    {
      name: values.name,
      servings: values.servings,
      tags: values.tags ?? [],
      yield: normalized.yield,
      meta: normalized.meta,
      notes: normalized.notes,
    },
    ["name", "meta", "yield", "servings", "tags", "notes"],
  );

  // Provenance reads back as `source`, so the diff is against its cookbook.
  const cookbookUpdate =
    (values.cookbookId ?? null) === cookbookIdOf(recipe)
      ? {}
      : {
          cookbookId: values.cookbookId
            ? cookbookShortcode.parse(values.cookbookId)
            : null,
        };

  const nextDefaultSubstituteId = values.defaultSubstituteIngredient?.id
    ? ingredientShortcode.parse(values.defaultSubstituteIngredient.id)
    : null;
  const defaultSubstituteUpdate =
    nextDefaultSubstituteId === (recipe.defaultSubstituteIngredientId ?? null)
      ? {}
      : { defaultSubstituteIngredientId: nextDefaultSubstituteId };

  const originalsById = new Map(
    recipe.sections.map((section) => [section.id, section]),
  );
  const sectionRosterChanged =
    values.sections.length !== recipe.sections.length ||
    values.sections.some(
      (section, index) => section.id !== recipe.sections[index]?.id,
    );
  const sectionUpdates = values.sections.map((section) => {
    const originalSection = section.id && originalsById.get(section.id);
    if (!originalSection || !section.id) return mapSectionToApiFormat(section);

    const sectionUpdate: z.infer<typeof recipeSectionInput> = {
      id: section.id,
    };
    if (originalSection.name !== section.name)
      sectionUpdate.name = section.name;

    if (
      haveIngredientsChanged(originalSection.ingredients, section.ingredients)
    ) {
      sectionUpdate.ingredients = section.ingredients.map(
        mapIngredientToApiFormat,
      );
    }

    if (
      haveInstructionsChanged(
        originalSection.instructions,
        section.instructions,
      )
    ) {
      sectionUpdate.instructions = section.instructions.map((inst) => {
        const output: z.infer<typeof recipeInstructionInput> = {
          instruction: inst.instruction,
        };
        if (inst.id) output.id = inst.id;
        return output;
      });
    }

    return sectionUpdate;
  });

  const hasSectionChanges =
    sectionRosterChanged ||
    sectionUpdates.some((section) => Object.keys(section).length > 1);
  const hasFieldChanges =
    Object.keys(basicUpdates).length > 0 ||
    Object.keys(cookbookUpdate).length > 0 ||
    Object.keys(defaultSubstituteUpdate).length > 0 ||
    hasSectionChanges;

  if (!hasFieldChanges && !hasImageChanges) return null;

  return {
    id: recipe.id,
    data: {
      ...basicUpdates,
      ...cookbookUpdate,
      ...defaultSubstituteUpdate,
      ...(hasSectionChanges ? { sections: sectionUpdates } : {}),
      ...imageChanges,
    },
  };
};

type RecipeOut = DetailRecordOf<"recipe">;
