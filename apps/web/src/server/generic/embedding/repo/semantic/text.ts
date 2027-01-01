import { amount, type Amount } from "@cubby/schemas/codec";
import { z } from "zod";

const nullableText = z.string().nullish();
const nullableTextList = z.array(nullableText).nullish();

const cleanPart = (value: z.infer<typeof nullableText>): string | null => {
  const text = value?.trim();
  return text ? text.replace(/\s+/g, " ") : null;
};

const cleanList = (values: z.infer<typeof nullableTextList>): string[] =>
  (values ?? []).flatMap((value) => {
    const cleaned = cleanPart(value);
    return cleaned ? [cleaned] : [];
  });

const field = (
  label: string,
  value: z.infer<typeof nullableText>,
): string | null => {
  const cleaned = cleanPart(value);
  return cleaned ? `${label}: ${cleaned}` : null;
};

const listField = (
  label: string,
  values: z.infer<typeof nullableTextList>,
): string | null => {
  const cleaned = cleanList(values);
  return cleaned.length > 0 ? `${label}: ${cleaned.join(", ")}` : null;
};

const joinFields = (parts: Array<string | null | undefined>): string =>
  parts.flatMap((part) => (part ? [part] : [])).join("\n");

function embeddingTextBuilder<Schema extends z.ZodType>(
  schema: Schema,
  fields: (row: z.output<Schema>) => Array<string | null>,
): (input: z.input<Schema>) => string {
  return (input) => joinFields(fields(schema.parse(input)));
}

export const buildProductEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    brandName: nullableText,
    category: nullableText,
    model: nullableText,
    /** Preserved in lexical SearchDocument keywords, deliberately not semantic text. */
    gtins: nullableTextList,
    size: nullableText,
    color: nullableText,
    fit: nullableText,
    materialComposition: nullableText,
    careInstructions: nullableText,
    /** Household context can distinguish otherwise-identical products. */
    notes: nullableText,
    aliases: nullableTextList,
  }),
  (product) => [
    field("product", product.name),
    field("brandName", product.brandName),
    field("category", product.category),
    field("model", product.model),
    listField("aliases", product.aliases),
    field("size", product.size),
    field("color", product.color),
    field("fit", product.fit),
    field("material", product.materialComposition),
    field("care", product.careInstructions),
    field("notes", product.notes),
  ],
);

export const buildLocationEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    type: nullableText,
    parentPath: nullableText,
    aiDescription: nullableText,
    aliases: nullableTextList,
  }),
  (location) => [
    field("location", location.name),
    field("type", location.type),
    field("path", location.parentPath),
    listField("aliases", location.aliases),
    field("ai description", location.aiDescription),
  ],
);

export const buildIngredientEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    aliases: nullableTextList,
  }),
  (ingredient) => [
    field("ingredient", ingredient.name),
    listField("aliases", ingredient.aliases),
  ],
);

export const buildRecipeEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    tags: nullableTextList,
    notes: nullableText,
    ingredientNames: nullableTextList,
  }),
  (recipe) => [
    field("recipe", recipe.name),
    listField("tags", recipe.tags),
    listField("ingredients", recipe.ingredientNames),
    field("notes", recipe.notes),
  ],
);

// Deliberately the book's OWN metadata only — no recipe titles. Folding the
// contents in would make every recipe rename/delete a cookbook-embedding
// fan-out, for a book whose identity is already its title + author + subjects.
export const buildCookbookEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    author: nullableTextList,
    subjects: nullableTextList,
    sourceLabel: nullableText,
  }),
  (cookbook) => [
    field("cookbook", cookbook.name),
    listField("authors", cookbook.author),
    listField("subjects", cookbook.subjects),
    field("source", cookbook.sourceLabel),
  ],
);

export const buildMealEmbeddingText = embeddingTextBuilder(
  z.object({
    name: nullableText,
    date: nullableText,
    mealType: nullableText,
    mealKind: nullableText,
    recipeNames: nullableTextList,
  }),
  (meal) => [
    field("meal", meal.name),
    field("date", meal.date),
    field("type", meal.mealType),
    // Only the exceptional kinds. "cooked" is true of nearly every meal, so
    // embedding it adds a constant to every vector and distinguishes nothing.
    field("kind", meal.mealKind === "cooked" ? null : meal.mealKind),
    listField("recipes", meal.recipeNames),
  ],
);

const amountToText = (amount: Amount | null | undefined): string | null => {
  if (!amount) return null;
  return `${amount.value} ${amount.unit}`;
};

export const buildInventoryEmbeddingText = embeddingTextBuilder(
  z.object({
    productText: z.string(),
    locationPath: nullableText,
    amount: amount.nullable().optional(),
  }),
  (entry) => [
    entry.productText,
    field("location", entry.locationPath),
    field("amount", amountToText(entry.amount)),
  ],
);

export const buildProjectEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    status: nullableText,
    kind: nullableText,
    locations: nullableTextList,
    notes: nullableText,
  }),
  (project) => [
    field("project", project.name),
    field("status", project.status),
    field("kind", project.kind),
    listField("locations", project.locations),
    field("notes", project.notes),
  ],
);

export const buildTaskEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    status: nullableText,
    trade: nullableText,
    projectName: nullableText,
    subjectProductName: nullableText,
  }),
  (task) => [
    field("task", task.name),
    field("status", task.status),
    field("trade", task.trade),
    field("project", task.projectName),
    field("product", task.subjectProductName),
  ],
);

export const buildExpenseEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    lineKind: nullableText,
    costType: nullableText,
    trade: nullableText,
    notes: nullableText,
    projectName: nullableText,
    vendorName: nullableText,
    orderId: nullableText,
  }),
  (expense) => [
    field("expense", expense.name),
    field("line kind", expense.lineKind),
    field("cost type", expense.costType),
    field("trade", expense.trade),
    field("project", expense.projectName),
    field("vendor", expense.vendorName),
    field("order", expense.orderId),
    field("notes", expense.notes),
  ],
);

export const buildVendorEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    website: nullableText,
    notes: nullableText,
  }),
  (vendor) => [
    field("vendor", vendor.name),
    field("website", vendor.website),
    field("notes", vendor.notes),
  ],
);

export const buildPurchaseEmbeddingText = embeddingTextBuilder(
  z.object({
    vendorName: z.string(),
    orderId: nullableText,
    displayLabel: nullableText,
    date: nullableText,
    notes: nullableText,
  }),
  (purchase) => [
    field("purchase vendor", purchase.vendorName),
    field("order", purchase.orderId),
    field("display label", purchase.displayLabel),
    field("date", purchase.date),
    field("notes", purchase.notes),
  ],
);

export const buildFinancialAccountEmbeddingText = embeddingTextBuilder(
  z.object({
    name: z.string(),
    identityTerms: nullableTextList,
    sourceAliasTerms: nullableTextList,
    notes: nullableText,
  }),
  (account) => [
    field("financial account", account.name),
    listField("identity", account.identityTerms),
    listField("source aliases", account.sourceAliasTerms),
    field("notes", account.notes),
  ],
);

export const buildFinancialTransactionEmbeddingText = embeddingTextBuilder(
  z.object({
    merchant: nullableText,
    rawDescription: nullableText,
    sourceCategory: nullableText,
    sourceRefTerms: nullableTextList,
    notes: nullableText,
    accountName: z.string(),
    vendorName: nullableText,
    orderId: nullableText,
    kind: z.string(),
    status: z.string(),
    transactionDate: nullableText,
    postedDate: nullableText,
  }),
  (transaction) => [
    field("financial transaction", transaction.merchant),
    field("description", transaction.rawDescription),
    field("category", transaction.sourceCategory),
    listField("source references", transaction.sourceRefTerms),
    field("account", transaction.accountName),
    field("vendor", transaction.vendorName),
    field("order", transaction.orderId),
    field("kind", transaction.kind),
    field("status", transaction.status),
    field("transaction date", transaction.transactionDate),
    field("posted date", transaction.postedDate),
    field("notes", transaction.notes),
  ],
);

export const buildPlantEmbeddingText = embeddingTextBuilder(
  z.object({
    displayName: z.string(),
    latinName: nullableText,
    verdict: nullableText,
    notes: nullableText,
  }),
  (plant) => [
    field("plant", plant.displayName),
    field("latin name", plant.latinName),
    field("verdict", plant.verdict),
    field("notes", plant.notes),
  ],
);

export const buildPlantingEmbeddingText = embeddingTextBuilder(
  z.object({
    plantName: z.string(),
    status: nullableText,
    locationName: nullableText,
    notes: nullableText,
  }),
  (planting) => [
    field("planting", planting.plantName),
    field("status", planting.status),
    field("location", planting.locationName),
    field("notes", planting.notes),
  ],
);

export const buildGardenEntryEmbeddingText = embeddingTextBuilder(
  z.object({
    kindLabel: z.string(),
    observedOn: z.string(),
    locationName: z.string(),
    plantingName: nullableText,
    note: nullableText,
    harvestAmount: nullableText,
  }),
  (entry) => [
    field("garden entry", `${entry.kindLabel} · ${entry.observedOn}`),
    field("location", entry.locationName),
    field("planting", entry.plantingName),
    field("harvest amount", entry.harvestAmount),
    field("notes", entry.note),
  ],
);
